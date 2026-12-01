import type { Logger } from 'pino'

import type { Job, JobStatusResult } from './adapters/adapter.js'
import type { JobResult } from './client.js'
import type { Lifecycle } from './lifecycle.js'
import { WaitReadBudget, WaitReadExpired, WaitReadStopped, executeWaitRead } from './wait-read.js'

/**
 * Why a wait settled. `read-expired`/`read-failed`: the waiter's initial read gave up
 * (waitReadTimeout) or failed; the job may exist. `missing`: no readable job detail.
 */
export type WaitOutcome =
  | { reason: 'result'; result: JobResult }
  | { reason: 'missing' | 'timeout' | 'abort' | 'stop' | 'read-expired'; result: null }
  | { reason: 'read-failed'; result: null; error: unknown }

type Waiter = {
  initial: boolean
  resolve: (outcome: WaitOutcome) => void
  timer?: ReturnType<typeof setTimeout>
  signal?: AbortSignal
  abort?: () => void
}
type Cohort = { id: string; waiters: Set<Waiter>; cooldown: number }
type Request = { hint: boolean }
type Observation = { kind: 'status' } | { kind: 'detail'; job: Job | null }

function terminal(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

/** Client-owned demand only. Worker fetch/recovery never depends on this scheduler. */
export class WaitManager {
  readonly #cohorts = new Map<string, Cohort>()
  readonly #queue = new Map<Cohort, Request>()
  readonly #active = new Set<string>()
  #rotation: MapIterator<Cohort> | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  #pumping = false
  readonly #interval: number

  constructor(
    readonly adapter: object,
    readonly lifecycle: Lifecycle,
    readonly logger: Logger,
    interval: number,
    readonly timeout: number,
    readonly readStatus: (id: string) => Promise<JobStatusResult | null>,
    readonly readDetail: (id: string) => Promise<Job | null>,
    readonly builtInClientReads: () => boolean,
  ) {
    this.#interval =
      Number.isFinite(interval) && interval > 0
        ? Math.min(2_147_483_647, Math.max(1, Math.floor(interval)))
        : 5_000
  }

  wait(
    id: string,
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<JobResult | null> {
    return this.waitOutcome(id, options).then((outcome) => outcome.result)
  }

  /** Like `wait`, with the reason it settled. */
  waitOutcome(
    id: string,
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<WaitOutcome> {
    if (!this.lifecycle.accepting) return Promise.resolve({ reason: 'stop', result: null })
    if (options?.signal?.aborted) return Promise.resolve({ reason: 'abort', result: null })
    let cohort = this.#cohorts.get(id)
    if (!cohort) {
      cohort = { id, waiters: new Set(), cooldown: 0 }
      this.#cohorts.set(id, cohort)
    }
    const captured = cohort
    return new Promise((resolve) => {
      const waiter: Waiter = { initial: true, resolve, signal: options?.signal }
      captured.waiters.add(waiter)
      if (options?.timeout) {
        waiter.timer = setTimeout(
          () => this.#settle(captured, waiter, { reason: 'timeout', result: null }),
          options.timeout,
        )
      }
      if (options?.signal) {
        waiter.abort = () => this.#settle(captured, waiter, { reason: 'abort', result: null })
        options.signal.addEventListener('abort', waiter.abort)
      }
      this.#request(captured, false)
      this.#schedule()
    })
  }

  hint(id: string): void {
    const cohort = this.#cohorts.get(id)
    if (cohort && this.lifecycle.accepting) this.#request(cohort, true)
  }

  stop(): void {
    for (const cohort of this.#cohorts.values()) {
      for (const waiter of cohort.waiters) {
        this.#settle(cohort, waiter, { reason: 'stop', result: null })
      }
    }
    this.#idle()
  }

  #current(cohort: Cohort): boolean {
    return this.#cohorts.get(cohort.id) === cohort && cohort.waiters.size > 0
  }

  #settle(cohort: Cohort, waiter: Waiter, outcome: WaitOutcome): void {
    if (!this.#current(cohort) || !cohort.waiters.delete(waiter)) return
    if (waiter.timer !== undefined) clearTimeout(waiter.timer)
    if (waiter.signal && waiter.abort) waiter.signal.removeEventListener('abort', waiter.abort)
    waiter.resolve(outcome)
    if (!cohort.waiters.size) {
      this.#cohorts.delete(cohort.id)
      this.#queue.delete(cohort)
    }
    if (!this.#cohorts.size) this.#idle()
  }

  #idle(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer)
    this.#timer = undefined
    this.#queue.clear()
    this.#rotation = undefined
    // Actual chains are deliberately not removed here.
  }

  #schedule(): void {
    if (this.#timer !== undefined || !this.#cohorts.size || !this.lifecycle.accepting) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      if (!this.lifecycle.accepting) return
      const count = Math.min(10, this.#cohorts.size)
      for (let index = 0; index < count; index++) {
        this.#rotation ??= this.#cohorts.values()
        let next = this.#rotation.next()
        if (next.done) {
          this.#rotation = this.#cohorts.values()
          next = this.#rotation.next()
        }
        if (next.done) break
        const cohort = next.value
        // Advance rotation even when this ID is busy or cooling down.
        if (!this.#active.has(cohort.id) && cohort.cooldown <= performance.now()) {
          this.#request(cohort, false)
        }
      }
      this.#schedule()
    }, this.#interval)
  }

  #request(cohort: Cohort, hint: boolean): void {
    if (!this.lifecycle.accepting || !this.#current(cohort)) return
    const queued = this.#queue.get(cohort)
    if (queued) queued.hint ||= hint
    else this.#queue.set(cohort, { hint })
    if (this.#pumping) return
    this.#pumping = true
    queueMicrotask(() => {
      this.#pumping = false
      this.#pump()
    })
  }

  #pump(): void {
    if (!this.lifecycle.accepting) return
    for (const [cohort, request] of this.#queue) {
      if (this.#active.size >= 4) break
      if (this.#active.has(cohort.id) || cohort.cooldown > performance.now()) continue
      this.#queue.delete(cohort)
      if (!this.#current(cohort)) continue
      this.#admit(cohort, request)
    }
  }

  #admit(cohort: Cohort, request: Request): void {
    this.#active.add(cohort.id)
    const eligible = [...cohort.waiters]
    const initial = eligible.filter((waiter) => waiter.initial)
    const statusFirst = initial.length > 0 || !request.hint
    const trigger = initial.length ? 'initial' : request.hint ? 'hint' : 'periodic'
    const currentMembers = () => eligible.filter((waiter) => cohort.waiters.has(waiter))
    const hasDemand = () =>
      this.lifecycle.accepting && this.#current(cohort) && currentMembers().length > 0
    const counts = () => ({
      initial: currentMembers().filter((waiter) => initial.includes(waiter)).length,
      established: currentMembers().filter((waiter) => !initial.includes(waiter)).length,
    })
    const budget = new WaitReadBudget(this.timeout, hasDemand, () => {
      this.#log(
        {
          jobId: cohort.id,
          trigger,
          stage: budget.stage,
          budget: budget.timeout,
          elapsed: budget.elapsed,
          affected: counts(),
          unresolved: !budget.settled,
        },
        '[Duron] Wait read expired',
      )
      for (const waiter of initial) {
        this.#settle(cohort, waiter, { reason: 'read-expired', result: null })
      }
    })
    let failed = false
    const read = async (): Promise<Observation> => {
      if (statusFirst) {
        budget.remaining('status')
        const status = await this.readStatus(cohort.id)
        budget.remaining('status result')
        if (!status || !terminal(status.status)) return { kind: 'status' }
      }
      budget.remaining('detail')
      const job = await this.readDetail(cohort.id)
      budget.remaining('detail result')
      return { kind: 'detail', job }
    }
    const work = this.lifecycle.run(() =>
      this.builtInClientReads() ? executeWaitRead(this.adapter, budget, read) : read(),
    )
    // Track/observe the raw chain, not the expiry or caller-wait promise.
    void work
      .then(
        (observation) => {
          budget.finish()
          if (budget.expired || !hasDemand()) return
          // Eligibility scanning/result processing can itself consume elapsed time.
          budget.finish()
          if (budget.expired) return
          for (const waiter of initial) waiter.initial = false
          if (observation.kind === 'status') {
            if (request.hint) this.#request(cohort, true)
            return
          }
          const job = observation.job
          if (job && !terminal(job.status)) return
          const result: JobResult | null = job
            ? {
                id: job.id,
                actionName: job.actionName,
                status: job.status,
                groupKey: job.groupKey,
                description: job.description,
                input: job.input,
                output: job.output,
                error: job.error,
              }
            : null
          const outcome: WaitOutcome = result
            ? { reason: 'result', result }
            : { reason: 'missing', result: null }
          for (const waiter of eligible) this.#settle(cohort, waiter, outcome)
        },
        (error: unknown) => {
          budget.finish()
          if (error instanceof WaitReadStopped || error instanceof WaitReadExpired) return
          failed = true
          this.#log(
            {
              error,
              jobId: cohort.id,
              trigger,
              stage: budget.stage,
              affected: counts(),
              late: budget.expired,
            },
            '[Duron] Wait read failed',
          )
          if (!budget.expired) {
            for (const waiter of initial) {
              this.#settle(cohort, waiter, { reason: 'read-failed', result: null, error })
            }
          }
        },
      )
      .finally(() => {
        budget.finish()
        this.#active.delete(cohort.id)
        if ((failed || budget.expired) && this.#current(cohort)) {
          cohort.cooldown = performance.now() + this.#interval
        }
        this.#pump()
      })
      .catch((error: unknown) => {
        this.#log({ error, jobId: cohort.id }, '[Duron] Wait settlement failed')
      })
  }

  #log(fields: object, message: string): void {
    // A custom logger must not leave an event callback rejection unobserved.
    try {
      this.logger.error(fields, message)
    } catch {
      /* no second logger is available */
    }
  }
}

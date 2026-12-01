import type { Logger } from 'pino'

import type { Job } from './adapters/adapter.js'
import { type Lifecycle, isStopFailure } from './lifecycle.js'

export type DiscoveryTrigger = 'startup' | 'periodic' | 'hint'

interface AutomaticRequest {
  kind: 'automatic'
  /**
   * Jobs this request is for: one per hint, Infinity when startup or a periodic check
   * asks for a backlog of unknown size, or what a full claim left uncovered. It claims
   * min(B, demand, room).
   */
  demand: number
  triggers: Set<DiscoveryTrigger>
}

interface ManualRequest {
  kind: 'manual'
  batch: number
  resolve: (jobs: Job[]) => void
  reject: (error: unknown) => void
}

type DiscoveryRequest = AutomaticRequest | ManualRequest

/** One actual Adapter.fetch result, bound to that call by the claim function. */
export interface ClaimedBatch {
  jobs: Job[]
  /** Queue a claimed job locally; resolves (never rejects) at its actual local settlement. */
  dispatch: (job: Job) => Promise<void>
  /** Called once every returned job was dispatched or dropped after the gate. */
  release: () => void
}

export interface WorkerDiscoveryOptions {
  lifecycle: Lifecycle
  logger: Logger
  /** False for syncPattern:false; explicit fetch remains available. */
  automatic: boolean
  pullInterval: number
  batchSize: number
  recoverJobsInterval: number
  recover: () => Promise<unknown>
  /** Issue one Adapter.fetch; a rejection releases its own call-bound state. */
  claim: (batch: number) => Promise<ClaimedBatch>
}

/** Worker cadence: floor/clamp positive finite values to 1–2,147,483,647 ms; otherwise 5000. */
export function workerInterval(value: number): number {
  return Number.isFinite(value) && value > 0
    ? Math.min(2_147_483_647, Math.max(1, Math.floor(value)))
    : 5_000
}

/** Automatic batch B: floor/clamp positive finite values to 1–MAX_SAFE_INTEGER; otherwise 10. */
export function automaticBatch(value: number): number {
  return Number.isFinite(value) && value > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(value)))
    : 10
}

// Process-local whole-millisecond monotonic sample. Never persisted or compared with job dates.
function monotonicMs(): number {
  return Math.floor(performance.now())
}

const notAccepting = () => new Error('Lifecycle is not accepting work')

/**
 * Client-local worker discovery coordinator (internal; not a public API).
 *
 * - One actual discovery chain at a time across startup, periodic safety, hints and manual
 *   fetch calls. A chain is: optional due recovery, then at most one Adapter.fetch claim.
 * - At most one coalesced automatic request. Requests are served FIFO among eligible ones;
 *   cooldown and automatic claim room decide eligibility. Each hint adds one job to its
 *   demand and startup/periodic requests make it unbounded; a claim asks for at most B.
 *   An automatic claim that returns its full batch while its demand was larger queues
 *   another automatic request for the rest of that demand, so a backlog keeps draining
 *   without waiting for the periodic tick. A claim that covered all of its hints (for
 *   example one job for one hint) is not followed up: later hints add their own demand.
 * - Automatic claims use only the room left under a Client-wide ceiling of B outstanding
 *   local claims (claimed, queued, running and finalizing work, plus reservations). Manual
 *   calls keep their own batch and returned jobs and may exceed B.
 * - Due recovery runs in the next chain even while local jobs are running, then that chain
 *   claims as usual. Recovery skips every job the Client holds locally (the `recover`
 *   callback passes them) and rescues the Client's other own active jobs; no claim of this
 *   coordinator is in flight during it. Its interval is measured monotonically from startup
 *   recovery success or any attempt's settlement; without one, the first chain recovers. A
 *   failed recovery costs that chain's claim and one cooldown, but does not block later
 *   claims until the next recovery is due.
 * - Any chain failure applies one effective pullInterval cooldown to all triggers.
 * - Direct Adapter calls (including via client.database) are outside this coordinator.
 */
export class WorkerDiscovery {
  readonly #options: WorkerDiscoveryOptions
  readonly #interval: number
  readonly #batch: number
  #queue: DiscoveryRequest[] = []
  #automatic: AutomaticRequest | null = null
  #chain = false
  #started = false
  #stopped = false
  #cooldownUntil = -Infinity
  #recoveredAt = -Infinity
  #reserved = 0
  #local = new Set<Promise<void>>()
  #tick: ReturnType<typeof setTimeout> | null = null
  #wake: ReturnType<typeof setTimeout> | null = null

  constructor(options: WorkerDiscoveryOptions) {
    this.#options = options
    this.#interval = workerInterval(options.pullInterval)
    this.#batch = automaticBatch(options.batchSize)
  }

  /** Successful startup recovery anchors the next periodic recovery interval. */
  anchorRecovery(): void {
    this.#recoveredAt = monotonicMs()
  }

  /** Admit discovery after the Client is running: one immediate pass, then periodic safety. */
  start(): void {
    if (this.#started || this.#stopped || !this.#options.lifecycle.accepting) return
    this.#started = true
    if (this.#options.automatic) {
      this.#scheduleTick()
      this.request('startup')
    }
    this.#pump()
  }

  /** Merge automatic demand. Each hint adds one job; startup/periodic make it unbounded. */
  request(trigger: DiscoveryTrigger): void {
    if (!this.#options.automatic || this.#stopped || !this.#options.lifecycle.accepting) return
    this.#mergeAutomatic(trigger === 'hint' ? 1 : Infinity, [trigger])
    this.#pump()
  }

  /** A distinct manual call: its own batch and actual claimed jobs, never merged. */
  fetch(batch: number): Promise<Job[]> {
    if (this.#stopped || !this.#options.lifecycle.accepting) return Promise.reject(notAccepting())
    return new Promise<Job[]>((resolve, reject) => {
      this.#queue.push({ kind: 'manual', batch, resolve, reject })
      this.#pump()
    })
  }

  /** Close admission immediately; admitted chains and local work keep their own tracking. */
  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    if (this.#tick) clearTimeout(this.#tick)
    if (this.#wake) clearTimeout(this.#wake)
    this.#tick = null
    this.#wake = null
    const queued = this.#queue
    this.#queue = []
    this.#automatic = null
    for (const request of queued) {
      if (request.kind === 'manual') request.reject(notAccepting())
    }
  }

  get #open(): boolean {
    return this.#started && !this.#stopped && this.#options.lifecycle.accepting
  }

  get #room(): number {
    return this.#batch - this.#local.size - this.#reserved
  }

  // Demand adds up: one job per hint, a re-queued request's own demand.
  #mergeAutomatic(demand: number, triggers: Iterable<DiscoveryTrigger>): void {
    if (this.#automatic) {
      this.#automatic.demand += demand
      for (const trigger of triggers) this.#automatic.triggers.add(trigger)
      return
    }
    this.#automatic = { kind: 'automatic', demand, triggers: new Set(triggers) }
    this.#queue.push(this.#automatic)
  }

  #scheduleTick(): void {
    // Independent of hints/manual calls and of chain settlement; no catch-up of missed ticks.
    this.#tick = setTimeout(() => {
      this.#tick = null
      if (this.#stopped || !this.#options.lifecycle.accepting) return
      this.#scheduleTick()
      this.request('periodic')
    }, this.#interval)
  }

  #recoveryDue(now: number): boolean {
    const interval = this.#options.recoverJobsInterval
    return interval > 0 && now - this.#recoveredAt > interval
  }

  #pump(): void {
    if (this.#chain || !this.#open || this.#queue.length === 0) return
    const now = monotonicMs()
    if (now < this.#cooldownUntil) {
      this.#wake ??= setTimeout(() => {
        this.#wake = null
        this.#pump()
      }, this.#cooldownUntil - now)
      return
    }
    const recover = this.#recoveryDue(now)
    // A due recovery does not wait for claim room: without room the chain only recovers.
    const request =
      this.#queue.find((item) => item.kind === 'manual' || this.#room > 0) ??
      (recover ? this.#queue[0] : undefined)
    if (request) this.#serve(request, recover)
  }

  #serve(request: DiscoveryRequest, recover: boolean): void {
    this.#queue.splice(this.#queue.indexOf(request), 1)
    if (request === this.#automatic) this.#automatic = null
    this.#chain = true
    let chain: Promise<void>
    try {
      // A root context: the chain does not inherit the job or claim that triggered it.
      chain = this.#options.lifecycle.run(() => this.#chainWork(request, recover), { root: true })
    } catch (error) {
      chain = Promise.reject(error)
    }
    void chain
      .catch((error: unknown) => {
        // Admission itself was refused; nothing was issued.
        if (request.kind === 'manual') request.reject(error)
      })
      .finally(() => {
        this.#chain = false
        this.#pump()
      })
  }

  async #chainWork(request: DiscoveryRequest, recover: boolean): Promise<void> {
    let stage: 'recovery' | 'claim' = 'recovery'
    let reserved = 0
    try {
      if (recover) {
        try {
          await this.#options.recover()
        } finally {
          this.#recoveredAt = monotonicMs()
        }
      }
      stage = 'claim'
      // No new claim after the stop gate; an admitted manual call rejects.
      if (this.#stopped || !this.#options.lifecycle.accepting) {
        if (request.kind === 'manual') request.reject(notAccepting())
        return
      }
      let batch: number
      if (request.kind === 'automatic') {
        batch = Math.min(this.#batch, request.demand, this.#room)
        if (batch <= 0) {
          this.#mergeAutomatic(request.demand, request.triggers)
          return
        }
        reserved = batch
        this.#reserved += reserved
      } else {
        batch = request.batch
      }
      this.#options.lifecycle.assertContinuation()
      const claimed = await this.#options.claim(batch)
      // Transfer the reservation into local accounting without a gap or double count.
      this.#reserved -= reserved
      reserved = 0
      try {
        if (!this.#stopped && this.#options.lifecycle.accepting) {
          for (const job of claimed.jobs) this.#track(claimed.dispatch(job))
        }
      } finally {
        claimed.release()
      }
      if (request.kind === 'manual') {
        request.resolve(claimed.jobs)
      } else if (claimed.jobs.length >= batch && request.demand > batch && this.#open) {
        // A full claim that did not cover the demand (B or room limited it, or the
        // backlog size is unknown) suggests more claimable work. The follow-up waits for
        // room, cooldown and due recovery like any automatic request. A claim that
        // covered all of its hints (one job for one hint) is not followed up. The
        // follow-up keeps the uncovered demand (unbounded stays unbounded).
        this.#mergeAutomatic(request.demand - batch, request.triggers)
      }
    } catch (error) {
      this.#cooldownUntil = monotonicMs() + this.#interval
      if (request.kind === 'manual') {
        request.reject(error)
      } else {
        // After stop began, a chain that stopping made fail is part of a normal shutdown:
        // debug, not error. Other failures stay errors.
        const stopping = this.#stopped || !this.#options.lifecycle.accepting
        this.#options.logger[stopping && isStopFailure(error) ? 'debug' : 'error'](
          { error, stage, triggers: [...request.triggers] },
          `[Duron] [WorkerDiscovery] Background ${stage} failed`,
        )
        // A fresh claim after cooldown, never a replay of the uncertain one.
        if (this.#options.automatic && !this.#stopped && this.#options.lifecycle.accepting) {
          this.#mergeAutomatic(request.demand, request.triggers)
        }
      }
    } finally {
      this.#reserved -= reserved
    }
  }

  #track(settlement: Promise<void>): void {
    this.#local.add(settlement)
    void settlement.finally(() => {
      this.#local.delete(settlement)
      this.#pump()
    })
  }
}

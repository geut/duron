import type { Logger } from 'pino'

import type { Job } from './adapters/adapter.js'
import { type Lifecycle, StopGateError, isStopFailure } from './lifecycle.js'

export type DiscoveryTrigger = 'startup' | 'periodic' | 'hint' | 'settled'

interface AutomaticRequest {
  kind: 'automatic'
  /**
   * Jobs this request is for: one per hint, Infinity when startup, a periodic check or a
   * settled job asks for a backlog of unknown size, or what a claim left uncovered. It
   * claims min(B, demand, room).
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
  /**
   * Queue a claimed job locally; resolves (never rejects) at its actual local settlement.
   * After the stop gate it starts no handler and returns the job to the queue instead.
   */
  dispatch: (job: Job) => Promise<void>
  /** Called once every returned job was dispatched. */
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

const notAccepting = () => new StopGateError('not accepting')

/** Empty claims in a row that are followed up (see `WorkerDiscovery`). */
const EMPTY_CLAIM_RETRIES = 2

/**
 * Delay of a follow-up after an empty claim, random so peers do not align: 10–50 ms, and
 * five times as long for each empty claim already followed up in a row (50–250 ms).
 */
function emptyClaimDelay(emptyRetries: number): number {
  return (10 + Math.floor(Math.random() * 41)) * 5 ** emptyRetries
}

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
 * - The claims of all workers run one at a time (the adapters' claim lock), so a claim sees
 *   the jobs that earlier claims took. A short claim (fewer jobs than its batch) that
 *   returned jobs is not followed up: while hinted demand remains, its jobs' settlement
 *   wakes look again (see below), and the peers that took the rest received the same hints.
 *   An empty claim (for example after a claim lock timeout, which returns no jobs) is
 *   followed up after a random 10–50 ms delay only for more than one uncovered hint (a lone
 *   hint that a peer won is not retried) and at most twice in a row, the second time after
 *   50–250 ms; a third empty claim in a row ends it, so an empty queue is never polled. A
 *   claim that returns jobs, or a new hint, resets the count.
 * - Demand becomes unbounded once a settlement or a periodic check merges into it; from then
 *   on only settlement wakes, not empty-claim follow-ups, look for the rest.
 * - A local job requests discovery again when it settles (unbounded demand, coalesced;
 *   trigger `settled`) if its own claim did not cover its demand, or while the last
 *   automatic claim left demand uncovered (`#uncovered`): its settlement can free a slot of
 *   its SQL group (or local room), so a backlog behind a group that this Client's jobs fill
 *   drains at handler speed instead of at L jobs per pullInterval. A covered claim, or an
 *   unbounded claim that found nothing, clears `#uncovered`, so sparse traffic costs at most
 *   one extra claim (after a hint that a peer won).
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
  /**
   * Empty claims in a row already followed up; at EMPTY_CLAIM_RETRIES the next empty claim
   * ends the follow-ups. A claim that returns jobs, or a new hint (a new created job), resets
   * it.
   */
  #emptyRetries = 0
  /**
   * The last automatic claim that decided it left demand uncovered (fewer jobs than its
   * demand). Cleared by a claim that covered its demand or an unbounded claim that returned
   * nothing. While set, every local settlement wakes discovery (see `#track`).
   */
  #uncovered = false
  /** The pending follow-up of empty claims (see `#followEmptyClaim`). */
  #emptyFollowUp: {
    timer: ReturnType<typeof setTimeout>
    demand: number
    triggers: Set<DiscoveryTrigger>
  } | null = null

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
    // A hint is a new created job: its empty claim may be followed up again.
    if (trigger === 'hint') this.#emptyRetries = 0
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
    if (this.#emptyFollowUp) clearTimeout(this.#emptyFollowUp.timer)
    this.#tick = null
    this.#wake = null
    this.#emptyFollowUp = null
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
      const got = claimed.jobs.length
      // A claim that did not cover its demand (a manual call: its batch) suggests more
      // claimable work behind SQL group limits or local room: its jobs wake discovery when
      // they settle.
      const wake = got < (request.kind === 'manual' ? request.batch : request.demand)
      if (request.kind === 'automatic') {
        // Hinted jobs this claim did not get may wait behind a full SQL group, even when the
        // claim that got the local jobs covered its own hints: then every local settlement
        // must look again. A covered claim, or an unbounded claim that found nothing, clears
        // it (a backlog of unknown size is gone).
        this.#uncovered = got < request.demand && (got > 0 || Number.isFinite(request.demand))
      }
      try {
        const open = !this.#stopped && this.#options.lifecycle.accepting
        for (const job of claimed.jobs) {
          // After the stop gate, dispatch starts no handler: it returns the job to the queue.
          const settlement = claimed.dispatch(job)
          if (open) this.#track(settlement, wake)
        }
      } finally {
        claimed.release()
      }
      if (request.kind === 'manual') {
        request.resolve(claimed.jobs)
      } else if (got >= batch && request.demand > batch && this.#open) {
        // A full claim that did not cover the demand (B or room limited it, or the
        // backlog size is unknown) suggests more claimable work. The follow-up waits for
        // room, cooldown and due recovery like any automatic request. A claim that
        // covered all of its hints (one job for one hint) is not followed up. The
        // follow-up keeps the uncovered demand (unbounded stays unbounded).
        this.#mergeAutomatic(request.demand - batch, request.triggers)
      } else if (got > 0) {
        // A short claim that returned jobs is not followed up: while it left demand
        // uncovered, each settlement of its jobs looks again (`#uncovered`).
        this.#emptyRetries = 0
      } else if (
        Number.isFinite(request.demand) &&
        request.demand > 1 &&
        this.#emptyRetries < EMPTY_CLAIM_RETRIES
      ) {
        this.#followEmptyClaim(request.demand, request.triggers)
        this.#emptyRetries++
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

  /**
   * An empty claim left more than one hinted job uncovered: the claim lock was not
   * available in time, or the hinted jobs were not claimable yet when it ran. Ask again
   * after a short random delay. Only finite (hinted) demand is followed: unbounded demand
   * has no evidence of more jobs. Concurrent follow-ups merge.
   */
  #followEmptyClaim(demand: number, triggers: Iterable<DiscoveryTrigger>): void {
    if (!this.#open) return
    if (this.#emptyFollowUp) {
      this.#emptyFollowUp.demand += demand
      for (const trigger of triggers) this.#emptyFollowUp.triggers.add(trigger)
      return
    }
    const followUp = {
      demand,
      triggers: new Set(triggers),
      timer: setTimeout(() => {
        this.#emptyFollowUp = null
        if (!this.#open) return
        this.#mergeAutomatic(followUp.demand, followUp.triggers)
        this.#pump()
      }, emptyClaimDelay(this.#emptyRetries)),
    }
    this.#emptyFollowUp = followUp
  }

  #track(settlement: Promise<void>, wake: boolean): void {
    this.#local.add(settlement)
    void settlement.finally(() => {
      this.#local.delete(settlement)
      // The settlement can free a slot of the job's SQL group: look for more work.
      if ((wake || this.#uncovered) && this.#options.automatic && this.#open) {
        this.#mergeAutomatic(Infinity, ['settled'])
      }
      this.#pump()
    })
  }
}

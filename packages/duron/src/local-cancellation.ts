/** One actual Client-originated Adapter.fetch call. Never persisted. */
export type FetchToken = symbol

interface Intent {
  /** Admitted explicit cancelJob calls whose own Adapter call has not settled yet. */
  pendingWrites: number
  /** Issued fetches that may return this job: suppress its claim if one of them does. */
  overlapping: Set<FetchToken>
  /** A queued entry for this job must not start its handler when dequeued. */
  queuedItemPending: boolean
  /** Resolves when pendingWrites next reaches zero. */
  idle: Deferred | null
}

interface Deferred {
  promise: Promise<void>
  resolve: () => void
}

// Local deferred instead of Promise.withResolvers, which needs Node.js 22.
function deferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

export interface LocalCancellationSnapshot {
  issuedFetches: number
  queued: string[]
  intents: Array<{
    jobId: string
    pendingWrites: number
    overlapping: number
    queuedItemPending: boolean
  }>
}

const registries = new WeakMap<object, LocalCancellation>()

/**
 * Test-only read of a Client's local cancellation state. Internal: not exported by the
 * package and not part of any public type.
 */
export function inspectLocalCancellation(client: object): LocalCancellationSnapshot | undefined {
  return registries.get(client)?.snapshot()
}

/**
 * Client-local cancellation of claimed jobs whose handler has not started (internal).
 *
 * Covers two local windows of this Client only:
 * - claim-reply pending: an issued Adapter.fetch whose returned jobs are not yet dispatched;
 * - queued/deferred: a job pushed to an ActionManager queue that has not created its ActionJob.
 *
 * Every admitted non-running cancelJob call registers an intent synchronously, before its own
 * Adapter call, and reseeds the intent with every currently issued fetch. Calls share only the
 * resulting suppression; each keeps its own Adapter call and result. Dispatch suppresses: it never
 * writes a cancellation itself. Intents add no ledger units; a suppressed claim keeps its existing
 * unit until the cancellation writes it overlaps have settled. No coordinator is involved, so
 * cancellation never waits for worker discovery or recovery.
 *
 * State is keyed by job ID and assumes at most one local queued entry per job, as the
 * ActionManager's active-job map already does.
 */
export class LocalCancellation {
  #issued = new Set<FetchToken>()
  #queued = new Set<string>()
  #intents = new Map<string, Intent>()

  constructor(owner: object) {
    registries.set(owner, this)
  }

  /** Call synchronously immediately before each Client-originated Adapter.fetch. */
  issueFetch(): FetchToken {
    const token = Symbol('fetch')
    this.#issued.add(token)
    // A fetch issued while a cancellation write is pending may return that job.
    for (const intent of this.#intents.values()) {
      if (intent.pendingWrites > 0) intent.overlapping.add(token)
    }
    return token
  }

  /** True while an issued Client fetch has not been released (its reply is pending). */
  get claimPending(): boolean {
    return this.#issued.size > 0
  }

  /** Call once the fetch rejected, or after every returned job was dispatched or dropped. */
  releaseFetch(token: FetchToken): void {
    this.#issued.delete(token)
    for (const [jobId, intent] of this.#intents) {
      if (intent.overlapping.delete(token)) this.#release(jobId, intent)
    }
  }

  /**
   * Register one admitted explicit cancellation of a non-running job. Call synchronously before
   * its Adapter call; call the returned function once that call settles.
   */
  beginCancel(jobId: string): () => void {
    let intent = this.#intents.get(jobId)
    if (!intent) {
      intent = { pendingWrites: 0, overlapping: new Set(), queuedItemPending: false, idle: null }
      this.#intents.set(jobId, intent)
    }
    intent.pendingWrites++
    for (const token of this.#issued) intent.overlapping.add(token)
    if (this.#queued.has(jobId)) intent.queuedItemPending = true
    const registered = intent
    let settled = false
    return () => {
      if (settled) return
      settled = true
      registered.pendingWrites--
      if (registered.pendingWrites === 0) {
        registered.idle?.resolve()
        registered.idle = null
      }
      this.#release(jobId, registered)
    }
  }

  /**
   * Claim dispatch: null when the job may be queued. Otherwise the claim is suppressed and the
   * result is its local settlement (the overlapping cancellation writes settling).
   */
  suppressClaim(jobId: string, token: FetchToken): Promise<void> | null {
    const intent = this.#intents.get(jobId)
    if (!intent?.overlapping.has(token)) return null
    return this.#writesIdle(intent)
  }

  /** Call immediately before pushing the job to its ActionManager queue. */
  markQueued(jobId: string): void {
    this.#queued.add(jobId)
  }

  /**
   * Dequeued entry about to create its ActionJob (same synchronous segment). Null when it may
   * run; otherwise it is suppressed and the result is its local settlement.
   */
  startQueued(jobId: string): Promise<void> | null {
    this.#queued.delete(jobId)
    const intent = this.#intents.get(jobId)
    if (!intent?.queuedItemPending) return null
    return this.#consume(jobId, intent)
  }

  /** True while an explicit cancellation of `jobId` has an Adapter call that has not settled. */
  cancelling(jobId: string): boolean {
    return (this.#intents.get(jobId)?.pendingWrites ?? 0) > 0
  }

  /** A queued entry left without starting (early return, rejected admission or kill). */
  consumeQueued(jobId: string): Promise<void> {
    if (!this.#queued.delete(jobId)) return Promise.resolve()
    const intent = this.#intents.get(jobId)
    return intent ? this.#consume(jobId, intent) : Promise.resolve()
  }

  snapshot(): LocalCancellationSnapshot {
    return {
      issuedFetches: this.#issued.size,
      queued: [...this.#queued],
      intents: [...this.#intents].map(([jobId, intent]) => ({
        jobId,
        pendingWrites: intent.pendingWrites,
        overlapping: intent.overlapping.size,
        queuedItemPending: intent.queuedItemPending,
      })),
    }
  }

  #consume(jobId: string, intent: Intent): Promise<void> {
    intent.queuedItemPending = false
    const idle = this.#writesIdle(intent)
    this.#release(jobId, intent)
    return idle
  }

  #writesIdle(intent: Intent): Promise<void> {
    if (intent.pendingWrites === 0) return Promise.resolve()
    intent.idle ??= deferred()
    return intent.idle.promise
  }

  #release(jobId: string, intent: Intent): void {
    if (
      intent.pendingWrites === 0 &&
      intent.overlapping.size === 0 &&
      !intent.queuedItemPending &&
      this.#intents.get(jobId) === intent
    ) {
      this.#intents.delete(jobId)
    }
  }
}

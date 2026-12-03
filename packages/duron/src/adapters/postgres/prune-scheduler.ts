import { AsyncLocalStorage } from 'node:async_hooks'

import type { Logger } from 'pino'

import { type Lifecycle, throwLifecycleErrors } from '../../lifecycle.js'
import type { PruneArchiveOptions } from '../adapter.js'

export interface PruneSchedulerConfig {
  olderThan: string | Date | number
  intervalMs: number
  batchSize?: number
  maxBatches?: number
}

/**
 * How a retired isolated prune lock may be replaced:
 * - `none`: scheduling stays retired until the adapter restarts;
 * - `lost`: its established session was lost; the next tick replaces it;
 * - `unreachable`: a replacement lock could not connect; a later tick retries after a backoff;
 * - `failed`: a replacement lock failed with another fault that is not a single-owner risk
 *   (rejected credentials, configuration); a later tick retries after a backoff.
 */
export type PruneLockReplacement = 'none' | 'lost' | 'unreachable' | 'failed'

/** What the scheduler needs from its adapter: its lifecycle, logger and prune lock hooks. */
export interface PruneSchedulerHost {
  lifecycle: Lifecycle
  logger: () => Logger | null
  acquire: () => Promise<boolean>
  release: () => Promise<void>
  prune: (options: PruneArchiveOptions) => Promise<number>
  /** Close the isolated lock resource (PGLite: nothing to close). */
  close: () => Promise<void>
  replacement: () => PruneLockReplacement
  /**
   * Retire after an acquisition or release fault. The adapter routes it through its protected
   * `_retirePruning` hook, which overrides can observe; that hook calls `retire`.
   */
  retire: (error: unknown) => void
  /** Drop the closed isolated lock so the next acquisition builds a new one. */
  reset: () => void
}

/**
 * The scheduled archive prune of one adapter (internal). Each tick acquires the prune lock,
 * runs the prune hook, and releases the lock. A coordination fault retires the scheduler and
 * starts the isolated lock's close; a later tick re-establishes coordination when the lock can
 * be replaced (see `PruneLockReplacement`).
 */
export class PruneScheduler {
  timer: ReturnType<typeof setInterval> | null = null
  running = false
  retired = false
  coordinationErrors: unknown[] = []
  faultClose: Promise<void> | undefined
  /** Set once the isolated lock client of a retirement closed successfully. */
  faultClosed = false
  /** Consecutive replacement locks that failed to start, and the next attempt time. */
  replaceFailures = 0
  replaceAt = 0
  /** When the current retirement started: a replacement backoff counts from the failure. */
  retiredAt = 0
  /** Monotonic clock of the scheduler. */
  clock = () => performance.now()
  /** Set while a scheduled prune hook runs (its SQL is refused once retired). */
  readonly scheduled = new AsyncLocalStorage<boolean>()
  lastPrunedAt: Date | null = null

  constructor(
    readonly config: PruneSchedulerConfig | null,
    readonly host: PruneSchedulerHost,
  ) {}

  /** True for SQL of a scheduled prune hook after coordination retired. */
  get scheduledSqlRetired(): boolean {
    return Boolean(this.scheduled.getStore()) && this.retired
  }

  get #logger(): Logger | null {
    return this.host.logger()
  }

  retire(error: unknown): void {
    this.coordinationErrors.push(error)
    if (!this.retired) this.retiredAt = this.clock()
    this.retired = true
    // The timer keeps ticking: a later tick re-establishes coordination once the isolated
    // lock client is confirmed closed (see `#reestablish`), or reports the retired state.
    if (!this.host.lifecycle.accepting) return
    // The hook uses the other query pool and may remain pending indefinitely.
    // Start isolated cleanup now; retain this observer's outcome for the pass's
    // ordered error report instead of replacing it with a later cached success.
    const closing = (this.faultClose ??= this.#observeClose())
    if (this.running) {
      void closing.catch(() => undefined)
    } else {
      void closing
        .catch((closeError) => {
          throw new AggregateError(
            [error, closeError],
            'Prune coordination and isolated close failed',
          )
        })
        .then(
          () => {
            if (!this.#logReplaceableRetirement(error)) {
              this.#logger?.error(error, 'Scheduled prune coordination retired')
            }
          },
          (failure) => this.#logger?.error(failure, 'Scheduled prune coordination retired'),
        )
    }
  }

  /**
   * Logs a retirement whose lock a later tick replaces, and returns true. Returns false for a
   * retirement that is final. A lost established session and a replacement that could not
   * connect are benign and self-healing (idle timeouts, failovers): warn. A replacement that
   * failed with another fault (rejected credentials) is retried too, but each attempt is an
   * error.
   */
  #logReplaceableRetirement(err: unknown): boolean {
    // During a stop no later tick runs. The fault can also be the stop's own close of the lock
    // client (postgres.js CONNECTION_DESTROYED): the caller reports it as an error.
    if (!this.host.lifecycle.accepting) return false
    switch (this.host.replacement()) {
      case 'lost':
        this.#logger?.warn(
          { err },
          'Scheduled prune coordination session lost; a later tick re-establishes it',
        )
        return true
      case 'unreachable':
        this.#logger?.warn(
          { err },
          'Scheduled prune replacement lock could not connect; a later tick retries it',
        )
        return true
      case 'failed':
        this.#logger?.error(err, 'Scheduled prune replacement lock failed; a later tick retries it')
        return true
      case 'none':
        return false
    }
  }

  /** The retirement's isolated close; records its success for re-establishment. */
  #observeClose(): Promise<void> {
    return this.host.close().then(() => {
      this.faultClosed = true
    })
  }

  /**
   * Called by a tick while retired and no pass runs. Re-establishes coordination when the
   * old lock client is confirmed closed; otherwise reports that the tick is skipped.
   */
  #reestablish(interval: number): boolean {
    const replacement = this.faultClosed ? this.host.replacement() : 'none'
    if (replacement !== 'none') {
      if (replacement !== 'lost') {
        // A replacement could not start: retry with a bounded backoff of the interval doubled
        // per consecutive failure, at most five minutes, counted from the failure.
        const now = this.clock()
        if (this.replaceAt === 0) {
          this.replaceFailures++
          const delay = Math.max(
            interval,
            Math.min(interval * 2 ** (this.replaceFailures - 1), 300_000),
          )
          this.replaceAt = this.retiredAt + delay
          const details = { failures: this.replaceFailures, delay }
          const message =
            'Scheduled prune replacement lock failed to start; retrying after a backoff'
          if (replacement === 'failed') this.#logger?.error(details, message)
          else this.#logger?.warn(details, message)
        }
        // Ticks are one interval apart and can fire slightly early. The tick nearest to the due
        // time retries: waiting for the tick after it would add a whole interval.
        if (now + interval / 2 < this.replaceAt) return false
      }
      this.replaceAt = 0
      this.host.reset()
      this.retired = false
      this.faultClose = undefined
      this.faultClosed = false
      // The old retirement's errors were already reported (logged); keep the list bounded.
      this.coordinationErrors = []
      this.#logger?.info('Scheduled prune coordination re-established on a new lock session')
      return true
    }
    this.#logger?.warn('Scheduled prune skipped: coordination is retired')
    return false
  }

  /** Start the scheduler: one pass now, then one per interval. */
  start(): void {
    const config = this.config
    if (!config || !this.host.lifecycle.accepting) return
    this.tick(config).catch((err) => this.#logger?.error(err, 'Initial prune run failed'))
    this.timer = setInterval(() => this.tick(config), config.intervalMs)
  }

  /** One scheduler tick: re-establish a retired coordination if possible, then run a pass. */
  tick(config: PruneSchedulerConfig): Promise<void> {
    const lifecycle = this.host.lifecycle
    if (!lifecycle.accepting || this.running) return Promise.resolve()
    if (this.retired && !this.#reestablish(config.intervalMs)) {
      return Promise.resolve()
    }
    this.running = true
    const coordinationStart = this.coordinationErrors.length
    return lifecycle
      .run(async () => {
        const pruneErrors: unknown[] = []
        let acquired = false
        try {
          acquired = await this.host.acquire()
          // The lock session works again: a later failed replacement starts a new backoff. An
          // acquisition that resolves false after its lock retired (its bootstrap session
          // closed while reserve() was pending) is a failed replacement.
          if (acquired || !this.retired) this.replaceFailures = 0
        } catch (error) {
          this.host.retire(error)
        }
        if (acquired) {
          try {
            // A late acquisition must not start a hook after stop or loss.
            if (lifecycle.accepting && !this.retired) {
              const deleted = await this.scheduled.run(true, () =>
                this.host.prune({
                  olderThan: config.olderThan,
                  batchSize: config.batchSize,
                  maxBatches: config.maxBatches,
                } as PruneArchiveOptions),
              )
              this.lastPrunedAt = new Date()
              this.#logger?.info({ deletedJobs: deleted }, 'Archive prune completed')
            }
          } catch (error) {
            pruneErrors.push(error)
          } finally {
            try {
              await this.host.release()
            } catch (error) {
              this.host.retire(error)
            }
          }
        }
        const closeErrors: unknown[] = []
        // Observe a started fault close even if stop has since quiesced the
        // adapter. Positive resource release does not erase its earlier error.
        if (this.faultClose || (this.retired && lifecycle.accepting)) {
          try {
            await (this.faultClose ??= this.#observeClose())
          } catch (error) {
            closeErrors.push(error)
          }
        }
        const coordinationErrors = this.coordinationErrors.slice(coordinationStart)
        // Only a retirement whose lock a later tick replaces is logged here; see
        // `#logReplaceableRetirement` for its level.
        if (
          !pruneErrors.length &&
          !closeErrors.length &&
          coordinationErrors.length &&
          this.retired &&
          this.#logReplaceableRetirement(
            coordinationErrors.length === 1
              ? coordinationErrors[0]
              : new AggregateError(coordinationErrors, 'Scheduled prune coordination failed'),
          )
        ) {
          return
        }
        throwLifecycleErrors(
          [...pruneErrors, ...coordinationErrors, ...closeErrors],
          'Scheduled prune failed: prune first, then coordination/release/close failures',
        )
      })
      .catch((error) => this.#logger?.error(error, 'Error in prune scheduler'))
      .finally(() => {
        // This pass reported its coordination errors; do not retain them.
        this.coordinationErrors.splice(coordinationStart)
        this.running = false
      })
  }

  /** Stop the scheduler's timer. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}

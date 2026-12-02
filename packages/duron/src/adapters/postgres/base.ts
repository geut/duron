import { AsyncLocalStorage } from 'node:async_hooks'

import {
  type SQL,
  and,
  between,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNull,
  ne,
  or,
  sql,
} from 'drizzle-orm'
import type { PgAsyncDatabase, PgColumn } from 'drizzle-orm/pg-core'
import type { AnyRelations } from 'drizzle-orm/relations'

import {
  JOB_STATUS_ACTIVE,
  JOB_STATUS_CANCELLED,
  JOB_STATUS_COMPLETED,
  JOB_STATUS_CREATED,
  JOB_STATUS_FAILED,
  STEP_STATUS_ACTIVE,
  STEP_STATUS_CANCELLED,
  STEP_STATUS_COMPLETED,
  STEP_STATUS_FAILED,
} from '../../constants.js'
import { lifecycleFor, throwLifecycleErrors } from '../../lifecycle.js'
import { type WaitReadBudget, registerWaitReadExecutor } from '../../wait-read.js'
import {
  Adapter,
  type ArchiveStats,
  type CancelJobOptions,
  type CancelJobStepOptions,
  type CompleteJobOptions,
  type CompleteJobStepOptions,
  type CreateJobOptions,
  type CreateOrRecoverJobStepOptions,
  type CreateOrRecoverJobStepResult,
  type DelayJobStepOptions,
  type DeleteJobOptions,
  type DeleteJobsOptions,
  type FailJobOptions,
  type FailJobStepOptions,
  type FetchOptions,
  type GetActionsResult,
  type GetJobStepsOptions,
  type GetJobStepsResult,
  type GetJobsOptions,
  type GetJobsResult,
  type Job,
  type JobSort,
  type JobStatusResult,
  type JobStep,
  type JobStepStatusResult,
  type PruneArchiveOptions,
  type RecoverJobsOptions,
  type ReleaseJobOptions,
  type RetryJobOptions,
  type TimeTravelJobOptions,
} from '../adapter.js'

import { pruneLockKeyText } from './prune-key.js'
import createSchema from './schema.js'

export type Schema = ReturnType<typeof createSchema>

// Only the table entries from Schema (exclude the `schema` PgSchema object)
export type DrizzleSchema = Omit<Schema, 'schema'>

// Re-export types for backward compatibility
export type { Job, JobStep } from '../adapter.js'

type DrizzleDatabase = PgAsyncDatabase<any, AnyRelations>

/**
 * A jsonb SQL value bound with `column`, so the driver's JSON encoding applies as
 * in an insert of that column. `null` and `undefined` give SQL NULL.
 */
function jsonParam(value: unknown, column: PgColumn): SQL {
  return value === null || value === undefined
    ? sql`NULL::jsonb`
    : sql`${sql.param(value, column)}::jsonb`
}

/**
 * How long a claim waits for the claim lock (SQLSTATE 55P03 after it). A claim holds the lock
 * for one claim statement and its COMMIT: a few ms, about 60 ms at a 50,000-job backlog. So
 * 1 s covers a queue of more than 15 such claims ahead of it, while a holder that does not
 * finish costs each waiting claim at most 1 s, well within the default 5 s stop budgets. The holder
 * itself is ended by {@link CLAIM_IDLE_TIMEOUT}.
 */
const CLAIM_LOCK_TIMEOUT = '1s'
const CLAIM_LOCK_TIMEOUT_MS = 1_000

/**
 * How long the claim transaction may stay idle between its statements before the server ends
 * its session (`idle_in_transaction_session_timeout`, SQLSTATE 25P03). The claim rolls back,
 * so nothing is claimed, and the claim lock is free again. Without it, a worker that stops
 * between LOCK and COMMIT (process paused, VM suspended, network lost) keeps the lock until
 * TCP keepalive ends its session (about 2 h by default), and every claim on the schema returns
 * no jobs until then. The timer runs only while the server waits for the client's next
 * statement, not while a statement runs or waits for a lock. A normal claim is idle only
 * between its statements (after the idle SET, after LOCK and after the claim statement, plus
 * any extra driver round trip), each well under 100 ms, so 5 s is
 * never reached unless the client stalls for seconds (for example an event loop blocked by
 * synchronous work in the same process). Such a claim fails with a connection error instead
 * of claiming late. 5 s bounds a fleet-wide stall to the order of the default stop budgets.
 */
const CLAIM_IDLE_TIMEOUT = '5s'
const CLAIM_IDLE_TIMEOUT_MS = 5_000
// A lower session setting (an operator's) is kept for both timeouts: see _claimTimeouts.

/**
 * The scheduled-prune advisory key of `schema`, as SQL: `hashtextextended('duron:prune:' ||
 * schema, 0)`, a bigint. One key per schema, so Duron schemas in one database, and application
 * locks on other keys (such as the former constant 42), do not contend.
 */
export function pruneLockKey(schema: string): SQL {
  return sql`hashtextextended(${pruneLockKeyText(schema)}, 0)`
}

/** The claim transaction's timeouts (`SET LOCAL` values). */
interface ClaimTimeouts {
  lock: string
  /** `undefined`: the idle timeout is not set (PGlite). */
  idle: string | undefined
}

/** The lower of a session setting in ms (`0` disables it) and Duron's bound. */
function lowerTimeout(setting: unknown, boundMs: number, bound: string): string {
  const ms = Number(setting)
  return Number.isFinite(ms) && ms > 0 && ms < boundMs ? `${Math.floor(ms)}ms` : bound
}

/** Retries of a claim after a serialization failure (SQLSTATE 40001). */
const CLAIM_CONFLICT_RETRIES = 5
/** Backoff before retry n (1-based): a random 1..min(cap, base * 2^n) ms ("full jitter"). */
const CLAIM_RETRY_BASE_MS = 5
const CLAIM_RETRY_CAP_MS = 160

function claimRetryDelay(retry: number): number {
  const ceiling = Math.min(CLAIM_RETRY_CAP_MS, CLAIM_RETRY_BASE_MS * 2 ** retry)
  return 1 + Math.floor(Math.random() * ceiling)
}

/** `error` or its first cause with SQLSTATE 40001 (serialization_failure), if any. */
function serializationFailure(error: unknown): Error | undefined {
  return sqlStateError(error, '40001')
}

/** The driver error with `code` in a (possibly wrapped) error chain. */
function sqlStateError(error: unknown, code: string): Error | undefined {
  const seen = new Set<unknown>()
  let cause = error
  while (cause instanceof Error && !seen.has(cause)) {
    seen.add(cause)
    if ('code' in cause && cause.code === code) return cause
    cause = cause.cause
  }
  return undefined
}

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

export interface AdapterOptions<Connection> {
  connection: Connection
  schema?: string
  migrateOnStart?: boolean
  migrationsFolder?: string
  pruneArchive?: PruneSchedulerConfig
}

export abstract class PostgresBaseAdapter<
  Database extends DrizzleDatabase,
  Connection,
> extends Adapter {
  protected connection: Connection
  protected db!: Database
  protected tables: Schema
  protected schema: string = 'duron'
  protected migrateOnStart: boolean = true

  // Scheduler state
  private pruneTimer: ReturnType<typeof setInterval> | null = null
  private pruneRunning = false
  private pruneRetired = false
  private pruneCoordinationErrors: unknown[] = []
  private pruneFaultClose: Promise<void> | undefined
  /** Set once the isolated lock client of a retirement closed successfully. */
  private pruneFaultClosed = false
  /** Consecutive replacement locks that failed to start, and the next attempt time. */
  private pruneReplaceFailures = 0
  private pruneReplaceAt = 0
  /** When the current retirement started: a replacement backoff counts from the failure. */
  private pruneRetiredAt = 0
  /** Monotonic clock of the prune scheduler. */
  private pruneClock = () => performance.now()
  private readonly scheduledPrune = new AsyncLocalStorage<boolean>()
  private pruneConfig: PruneSchedulerConfig | null = null
  private lastPrunedAt: Date | null = null
  private initialized = false
  protected ownedClosed = false
  private readonly claimRetryWakers = new Set<() => void>()
  /** The claim transaction's timeouts, read once from the session settings (see _claim). */
  private claimTimeouts: Promise<ClaimTimeouts> | null = null
  private listenerObligations: Array<{ done: boolean }> = []
  private readonly waitReadContext = new AsyncLocalStorage<{
    db: DrizzleDatabase
    budget: WaitReadBudget
    prepare: (remaining: number) => Promise<void>
    active: boolean
  }>()

  // ============================================================================
  // Constructor
  // ============================================================================

  /**
   * Create a new PostgresAdapter instance.
   *
   * @param options - Configuration options for the PostgreSQL adapter
   */
  constructor(options: AdapterOptions<Connection>) {
    super()

    this.connection = options.connection
    this.schema = options.schema ?? 'duron'
    this.migrateOnStart = options.migrateOnStart ?? true
    this.pruneConfig = options.pruneArchive ?? null

    this.tables = createSchema(this.schema)

    this._initDb()
    this._guardTransactions()
    registerWaitReadExecutor(this, (budget, work) => this._executeWaitRead(budget, work))
    lifecycleFor(this).onQuiesce(() => {
      this._stopScheduler()
      // Stop ends pending claim-retry delays at once; their claims then surface the conflict.
      // Each waker deletes itself; deleting the current entry is safe during Set iteration.
      for (const wake of this.claimRetryWakers) wake()
    })
  }

  /**
   * Initialize the database connection and Drizzle instance.
   */
  protected abstract _initDb(): void

  protected _assertSql(): void {
    const waitRead = this.waitReadContext.getStore()
    if (waitRead?.active) waitRead.budget.remaining(waitRead.budget.stage)
    if (this.scheduledPrune.getStore() && this.pruneRetired) {
      throw new Error('Scheduled prune coordination is retired')
    }
    lifecycleFor(this).assertContinuation()
    if (!this._canCleanup()) throw new Error('Lifecycle SQL resources are unavailable')
  }

  private _guardTransactions(): void {
    const transaction = this.db.transaction.bind(this.db)
    this.db.transaction = (work, config) => {
      this._assertSql()
      return transaction(async (tx) => {
        this._assertSql()
        const result = await work(tx)
        // The driver owns COMMIT/ROLLBACK outside Drizzle's statement logger.
        // Reject here so it can roll back instead of committing a late callback.
        this._assertSql()
        return result
      }, config)
    }
  }

  // Wait-only context; public reads and protected overrides remain real calls.
  // PGLite/custom fallback gets continuation gates, not execution cancellation.
  protected _executeWaitRead<T>(budget: WaitReadBudget, work: () => Promise<T>): Promise<T> {
    return this._withWaitRead(this.db, budget, async () => undefined, work)
  }

  protected _waitReadsAreBuiltIn(): boolean {
    return (
      this.getJobStatus === Adapter.prototype.getJobStatus &&
      this.getJobById === Adapter.prototype.getJobById &&
      this._getJobStatus === PostgresBaseAdapter.prototype._getJobStatus &&
      this._getJobById === PostgresBaseAdapter.prototype._getJobById
    )
  }

  protected async _withWaitRead<T>(
    db: DrizzleDatabase,
    budget: WaitReadBudget,
    prepare: (remaining: number) => Promise<void>,
    work: () => Promise<T>,
  ): Promise<T> {
    const context = { db, budget, prepare, active: true }
    try {
      return await this.waitReadContext.run(context, work)
    } finally {
      // Never reuse a transaction from an inherited, already-settled async scope.
      context.active = false
    }
  }

  private async _waitLookupDb(stage: string): Promise<DrizzleDatabase> {
    const context = this.waitReadContext.getStore()
    if (!context?.active) return this.db
    const remaining = context.budget.remaining(`${stage} setup`)
    await context.prepare(remaining)
    context.budget.remaining(stage)
    this._assertSql()
    return context.db
  }

  // ============================================================================
  // Lifecycle Methods
  // ============================================================================

  /**
   * Run Duron's migrations (`migrate` gets a transaction to run them on) inside one
   * transaction that first takes a transaction-level advisory lock keyed by the migrations
   * schema (`hashtextextended('duron:migrate:<schema>', 0)`). Concurrent cold starts then
   * migrate one at a time: each later one waits, then sees the migrations the first one
   * applied (READ COMMITTED: every statement after the lock sees them) and applies nothing.
   * The transaction sets READ COMMITTED explicitly: with a default isolation of REPEATABLE READ
   * or SERIALIZABLE, its snapshot would be taken at the lock statement, before the wait, and a
   * later migrator would apply every migration again. Without the lock, their
   * `CREATE SCHEMA/TABLE IF NOT EXISTS` and migration DDL race and fail with duplicate-object
   * errors. The lock is released at COMMIT or ROLLBACK.
   */
  protected async _migrateLocked(
    migrationsSchema: string,
    migrate: (tx: Parameters<Parameters<Database['transaction']>[0]>[0]) => Promise<unknown>,
  ): Promise<void> {
    await this.db.transaction(
      async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`duron:migrate:${migrationsSchema}`}, 0))`,
        )
        await migrate(tx)
      },
      { isolationLevel: 'read committed' },
    )
  }

  /**
   * Start the adapter.
   * Runs migrations if enabled and sets up database listeners.
   *
   * @returns Promise resolving to `true` if started successfully, `false` otherwise
   */
  protected async _start() {
    if (!lifecycleFor(this).accepting) return
    // Prune ancient client liveness rows (garbage collection for instances
    // that died long ago without a graceful release). The threshold is
    // deliberately generous — recovery uses its own much smaller threshold,
    // so this can never mark a live-but-slow instance as dead.
    try {
      await this.db.execute(sql`
        DELETE FROM ${this.tables.clientsTable}
        WHERE last_seen_at < now() - interval '24 hours'
      `)
    } catch (error) {
      if (!(await this._isUninitializedLivenessAbsence(error))) throw error
    }

    if (!lifecycleFor(this).accepting) return
    // Read the claim timeouts now, so the first claim does not wait for this read.
    await this._claimTimeouts()

    if (!lifecycleFor(this).accepting) return
    await this._listenForEvents(`job-status-changed`, (payload: string) => {
      if (lifecycleFor(this).accepting && this.listenerCount('job-status-changed') > 0) {
        const { jobId, status, clientId } = JSON.parse(payload)
        this.emit('job-status-changed', { jobId, status, clientId })
      }
    })

    if (!lifecycleFor(this).accepting) return
    await this._listenForEvents(`job-available`, (payload: string) => {
      if (lifecycleFor(this).accepting && this.listenerCount('job-available') > 0) {
        const { jobId } = JSON.parse(payload)
        this.emit('job-available', { jobId })
      }
    })

    // Start archive prune scheduler if configured
    if (!lifecycleFor(this).accepting) return
    this._startScheduler()
    this.initialized = true
  }

  protected _allowNotification(event: string, data: unknown): boolean {
    if (lifecycleFor(this).ordinaryOpen) return true
    this._reportNotificationFailure(
      event,
      data,
      'lifecycle cutoff',
      new Error('Notification omitted after lifecycle drain'),
    )
    return false
  }

  protected _reportNotificationFailure(
    event: string,
    data: unknown,
    stage: 'preparation' | 'submission' | 'lifecycle cutoff',
    err: unknown,
  ): void {
    const ids =
      data !== null && typeof data === 'object'
        ? (data as { jobId?: unknown; clientId?: unknown })
        : undefined
    this.logger?.error(
      {
        err,
        backend: this.constructor.name,
        event,
        channel: `${this.schema}.${event}`,
        stage,
        jobId: typeof ids?.jobId === 'string' ? ids.jobId : undefined,
        clientId: typeof ids?.clientId === 'string' ? ids.clientId : this.id,
        mutationResult: 'unchanged',
        delivery: 'unconfirmed',
      },
      stage === 'lifecycle cutoff'
        ? 'Notification omitted: mutation result unchanged; delivery unconfirmed'
        : 'Notification attempt failed: mutation result unchanged; delivery unconfirmed',
    )
  }

  private async _listenForEvents(
    event: string,
    callback: (payload: string) => void,
  ): Promise<void> {
    const handle = await this._listen(event, callback)
    this._registerListenerCleanup(event, async () => {
      await handle.unlisten()
    })
  }

  protected _registerListenerCleanup(event: string, cleanup: () => Promise<void>): void {
    const obligation = lifecycleFor(this).obligation(
      `listener ${event}`,
      'database cleanup',
      cleanup,
      () => this._canCleanup(),
    )
    // A handle returned late after confirmed owned closure has no live SQL resource.
    obligation.done = this.ownedClosed
    this.listenerObligations.push(obligation)
  }

  protected override _canCleanup(): boolean {
    return !this.ownedClosed && super._canCleanup()
  }

  protected override async _close(): Promise<void> {
    this.ownedClosed = true
    for (const obligation of this.listenerObligations) obligation.done = true
  }

  protected async _stop() {
    this._stopScheduler()
    // A constructed adapter without an identity could never register liveness.
    if (this.id === undefined) return
    if (!lifecycleFor(this).drained) {
      throw new Error('Liveness release withheld because admitted work did not drain')
    }

    // Release liveness record so other instances can recover this
    // instance's jobs immediately instead of waiting for staleness.
    try {
      await this.db
        .delete(this.tables.clientsTable)
        .where(eq(this.tables.clientsTable.client_id, this.id))
    } catch (error) {
      if (!(await this._isUninitializedLivenessAbsence(error))) throw error
    }
  }

  // Before migration, a liveness statement fails with SQLSTATE 42P01 (undefined_table).
  // The SQLSTATE plus a to_regclass probe of the clients table identify that case, not the
  // message text, which follows the server's lc_messages locale. Any other missing relation
  // (the probe finds the clients table) is rethrown.
  private async _isUninitializedLivenessAbsence(error: unknown): Promise<boolean> {
    if (this.initialized) return false
    let cause = error
    const seen = new Set<unknown>()
    let undefinedTable: Error | undefined
    while (cause instanceof Error && !seen.has(cause)) {
      seen.add(cause)
      if ('code' in cause && cause.code === '42P01') undefinedTable ??= cause
      cause = cause.cause
    }
    if (!undefinedTable) return false
    try {
      const [row] = this._map(
        await this.db.execute<{ missing: boolean }>(
          sql`SELECT to_regclass(format('%I.%I', ${this.schema}::text, 'clients')) IS NULL AS missing`,
        ),
      )
      return row?.missing === true
    } catch (probeError) {
      // The caller rethrows the original 42P01; the probe's own failure is only logged.
      // Plain fields: pino serializes only `err` as an Error.
      this.logger?.error(
        { err: probeError, originalCode: '42P01', originalMessage: undefinedTable.message },
        'Liveness table probe failed; rethrowing the original error',
      )
      return false
    }
  }

  /**
   * Renew this instance's liveness record (upsert).
   */
  protected async _heartbeat(): Promise<void> {
    await this.db
      .insert(this.tables.clientsTable)
      .values({ client_id: this.id, last_seen_at: sql`now()` })
      .onConflictDoUpdate({
        target: this.tables.clientsTable.client_id,
        set: { last_seen_at: sql`now()` },
      })
  }

  // ============================================================================
  // Scheduler Methods
  // ============================================================================

  /**
   * Scheduled pruning coordinates the adapters of one schema: its advisory key is derived
   * from the schema name (see {@link pruneLockKey}).
   */
  protected async _acquirePruneLock(): Promise<boolean> {
    const result = await this.db.execute(
      sql`SELECT pg_try_advisory_lock(${pruneLockKey(this.schema)}) AS acquired`,
    )
    const rows = this._map(result)
    if (rows.length !== 1 || typeof rows[0]?.acquired !== 'boolean') {
      throw new Error('Malformed scheduled prune acquisition result')
    }
    return rows[0].acquired
  }

  protected async _releasePruneLock(): Promise<void> {
    const result = await this.db.execute(
      sql`SELECT pg_advisory_unlock(${pruneLockKey(this.schema)}) AS released`,
    )
    const rows = this._map(result)
    if (rows.length !== 1 || rows[0]?.released !== true) {
      throw new Error('False or malformed scheduled prune unlock result')
    }
  }

  protected _retirePruning(error: unknown): void {
    this.pruneCoordinationErrors.push(error)
    if (!this.pruneRetired) this.pruneRetiredAt = this.pruneClock()
    this.pruneRetired = true
    // The timer keeps ticking: a later tick re-establishes coordination once the isolated
    // lock client is confirmed closed (see `_reestablishPruning`), or reports the retired state.
    if (!lifecycleFor(this).accepting) return
    // The hook uses the other query pool and may remain pending indefinitely.
    // Start isolated cleanup now; retain this observer's outcome for the pass's
    // ordered error report instead of replacing it with a later cached success.
    const closing = (this.pruneFaultClose ??= this._observePruneLockClose())
    if (this.pruneRunning) {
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
            if (!this._logReplaceableRetirement(error)) {
              this.logger?.error(error, 'Scheduled prune coordination retired')
            }
          },
          (failure) => this.logger?.error(failure, 'Scheduled prune coordination retired'),
        )
    }
  }

  protected async _closePruneLock(): Promise<void> {
    // PGLite has no isolated resource: its engine stays available until normal stop.
  }

  /**
   * Logs a retirement whose lock a later tick replaces, and returns true. Returns false for a
   * retirement that is final. A lost established session and a replacement that could not
   * connect are benign and self-healing (idle timeouts, failovers): warn. A replacement that
   * failed with another fault (rejected credentials) is retried too, but each attempt is an
   * error.
   */
  private _logReplaceableRetirement(err: unknown): boolean {
    // During a stop no later tick runs. The fault can also be the stop's own close of the lock
    // client (postgres.js CONNECTION_DESTROYED): the caller reports it as an error.
    if (!lifecycleFor(this).accepting) return false
    switch (this._pruneLockReplacement()) {
      case 'lost':
        this.logger?.warn(
          { err },
          'Scheduled prune coordination session lost; a later tick re-establishes it',
        )
        return true
      case 'unreachable':
        this.logger?.warn(
          { err },
          'Scheduled prune replacement lock could not connect; a later tick retries it',
        )
        return true
      case 'failed':
        this.logger?.error(err, 'Scheduled prune replacement lock failed; a later tick retries it')
        return true
      case 'none':
        return false
    }
  }

  /** The retirement's isolated close; records its success for re-establishment. */
  private _observePruneLockClose(): Promise<void> {
    return this._closePruneLock().then(() => {
      this.pruneFaultClosed = true
    })
  }

  /**
   * Whether coordination can start again with a new isolated lock after a retirement whose
   * lock client closed successfully (see `PruneLockReplacement`). The loss of an established
   * isolated lock session qualifies: the server released that session's advisory lock when it
   * ended. A replacement lock that failed its bootstrap never requested the lock: it is
   * retried after a backoff, except when its backend identity was not proven. A bootstrap
   * failure of the first lock and uncertain or malformed coordination results keep the
   * scheduler retired, and so does PGLite, which coordinates on its shared engine.
   */
  protected _pruneLockReplacement(): PruneLockReplacement {
    return 'none'
  }

  /** Drop the closed isolated lock so the next acquisition builds a new one. */
  protected _resetPruneLock(): void {}

  /**
   * Called by a tick while retired and no pass runs. Re-establishes coordination when the
   * old lock client is confirmed closed; otherwise reports that the tick is skipped.
   */
  private _reestablishPruning(interval: number): boolean {
    const replacement = this.pruneFaultClosed ? this._pruneLockReplacement() : 'none'
    if (replacement !== 'none') {
      if (replacement !== 'lost') {
        // A replacement could not start: retry with a bounded backoff of the interval doubled
        // per consecutive failure, at most five minutes, counted from the failure.
        const now = this.pruneClock()
        if (this.pruneReplaceAt === 0) {
          this.pruneReplaceFailures++
          const delay = Math.max(
            interval,
            Math.min(interval * 2 ** (this.pruneReplaceFailures - 1), 300_000),
          )
          this.pruneReplaceAt = this.pruneRetiredAt + delay
          const details = { failures: this.pruneReplaceFailures, delay }
          const message =
            'Scheduled prune replacement lock failed to start; retrying after a backoff'
          if (replacement === 'failed') this.logger?.error(details, message)
          else this.logger?.warn(details, message)
        }
        // Ticks are one interval apart and can fire slightly early. The tick nearest to the due
        // time retries: waiting for the tick after it would add a whole interval.
        if (now + interval / 2 < this.pruneReplaceAt) return false
      }
      this.pruneReplaceAt = 0
      this._resetPruneLock()
      this.pruneRetired = false
      this.pruneFaultClose = undefined
      this.pruneFaultClosed = false
      // The old retirement's errors were already reported (logged); keep the list bounded.
      this.pruneCoordinationErrors = []
      this.logger?.info('Scheduled prune coordination re-established on a new lock session')
      return true
    }
    this.logger?.warn('Scheduled prune skipped: coordination is retired')
    return false
  }

  /**
   * Start the archive prune scheduler.
   */
  private _startScheduler(): void {
    const config = this.pruneConfig
    const lifecycle = lifecycleFor(this)
    if (!config || !lifecycle.accepting) return

    // Run immediately on start, then on interval
    this._pruneTick(config).catch((err) => this.logger?.error(err, 'Initial prune run failed'))
    this.pruneTimer = setInterval(() => this._pruneTick(config), config.intervalMs)
  }

  /** One scheduler tick: re-establish a retired coordination if possible, then run a pass. */
  private _pruneTick(config: PruneSchedulerConfig): Promise<void> {
    const lifecycle = lifecycleFor(this)
    if (!lifecycle.accepting || this.pruneRunning) return Promise.resolve()
    if (this.pruneRetired && !this._reestablishPruning(config.intervalMs)) {
      return Promise.resolve()
    }
    this.pruneRunning = true
    const coordinationStart = this.pruneCoordinationErrors.length
    return lifecycle
      .run(async () => {
        const pruneErrors: unknown[] = []
        let acquired = false
        try {
          acquired = await this._acquirePruneLock()
          // The lock session works again: a later failed replacement starts a new backoff. An
          // acquisition that resolves false after its lock retired (its bootstrap session
          // closed while reserve() was pending) is a failed replacement.
          if (acquired || !this.pruneRetired) this.pruneReplaceFailures = 0
        } catch (error) {
          this._retirePruning(error)
        }
        if (acquired) {
          try {
            // A late acquisition must not start a hook after stop or loss.
            if (lifecycle.accepting && !this.pruneRetired) {
              const deleted = await this.scheduledPrune.run(true, () =>
                this._pruneArchive({
                  olderThan: config.olderThan,
                  batchSize: config.batchSize,
                  maxBatches: config.maxBatches,
                }),
              )
              this.lastPrunedAt = new Date()
              this.logger?.info({ deletedJobs: deleted }, 'Archive prune completed')
            }
          } catch (error) {
            pruneErrors.push(error)
          } finally {
            try {
              await this._releasePruneLock()
            } catch (error) {
              this._retirePruning(error)
            }
          }
        }
        const closeErrors: unknown[] = []
        // Observe a started fault close even if stop has since quiesced the
        // adapter. Positive resource release does not erase its earlier error.
        if (this.pruneFaultClose || (this.pruneRetired && lifecycle.accepting)) {
          try {
            await (this.pruneFaultClose ??= this._observePruneLockClose())
          } catch (error) {
            closeErrors.push(error)
          }
        }
        const coordinationErrors = this.pruneCoordinationErrors.slice(coordinationStart)
        // Only a retirement whose lock a later tick replaces is logged here; see
        // `_logReplaceableRetirement` for its level.
        if (
          !pruneErrors.length &&
          !closeErrors.length &&
          coordinationErrors.length &&
          this.pruneRetired &&
          this._logReplaceableRetirement(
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
      .catch((error) => this.logger?.error(error, 'Error in prune scheduler'))
      .finally(() => {
        // This pass reported its coordination errors; do not retain them.
        this.pruneCoordinationErrors.splice(coordinationStart)
        this.pruneRunning = false
      })
  }

  /**
   * Stop the archive prune scheduler.
   */
  private _stopScheduler(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer)
      this.pruneTimer = null
    }
  }

  // ============================================================================
  // Job Methods
  // ============================================================================

  /**
   * Internal method to create a new job in the database.
   *
   * @returns Promise resolving to the job ID, or `null` if creation failed
   */
  protected async _createJob({
    queue,
    groupKey,
    input,
    timeoutMs,
    checksum,
    concurrencyLimit,
    concurrencyStepLimit,
    description,
  }: CreateJobOptions) {
    const [result] = await this.db
      .insert(this.tables.jobsActiveTable)
      .values({
        action_name: queue,
        group_key: groupKey,
        description: description ?? null,
        checksum,
        input,
        status: JOB_STATUS_CREATED,
        timeout_ms: timeoutMs,
        concurrency_limit: concurrencyLimit,
        concurrency_step_limit: concurrencyStepLimit,
      })
      .returning({ id: this.tables.jobsActiveTable.id })

    if (!result) {
      return null
    }

    return result.id
  }

  /**
   * Build the statement that copies an active job row into the archive with its
   * terminal status. The copy is SQL-native so stored values stay exact: a round
   * trip through JavaScript would cut timestamps to milliseconds and round jsonb
   * numbers. `finished_at` and `updated_at` become the database time (`now()`, the
   * transaction's start time, like the other timestamps); `output` and
   * `error` are replaced only when given (`null` or `undefined` stores SQL NULL).
   * Replacement values keep the driver's JSON encoding (see jsonParam).
   * Callers must already hold the job row lock (see _cancelJob).
   */
  #archiveJobRow(
    jobId: string,
    status: typeof JOB_STATUS_COMPLETED | typeof JOB_STATUS_FAILED | typeof JOB_STATUS_CANCELLED,
    replace: { output?: unknown; error?: unknown } = {},
  ): SQL {
    const archive = this.tables.jobsArchiveTable
    return sql`
      INSERT INTO ${archive} (
        id, action_name, group_key, description, status, checksum, input, output, error,
        timeout_ms, expires_at, started_at, finished_at, client_id, concurrency_limit,
        concurrency_step_limit, created_at, updated_at
      )
      SELECT
        id, action_name, group_key, description, ${status}, checksum, input,
        ${'output' in replace ? jsonParam(replace.output, archive.output) : sql`output`},
        ${'error' in replace ? jsonParam(replace.error, archive.error) : sql`error`},
        timeout_ms, expires_at, started_at, now(), client_id, concurrency_limit,
        concurrency_step_limit, created_at, now()
      FROM ${this.tables.jobsActiveTable}
      WHERE id = ${jobId}
    `
  }

  /**
   * Internal method to mark a job as completed.
   *
   * @returns Promise resolving to `true` if completed, `false` otherwise
   */
  protected async _completeJob({ jobId, output }: CompleteJobOptions) {
    return this.db.transaction(async (tx) => {
      // 1. Lock the job row first (see _cancelJob), with the unchanged guard
      const [job] = await tx
        .select({ id: this.tables.jobsActiveTable.id })
        .from(this.tables.jobsActiveTable)
        .where(
          and(
            eq(this.tables.jobsActiveTable.id, jobId),
            eq(this.tables.jobsActiveTable.status, JOB_STATUS_ACTIVE),
            eq(this.tables.jobsActiveTable.client_id, this.id),
            gt(this.tables.jobsActiveTable.expires_at, sql`now()`),
          ),
        )
        .for('update')

      if (!job) {
        return false
      }

      // 2. Insert job into archive FIRST (required for FK constraints)
      await tx.execute(this.#archiveJobRow(jobId, JOB_STATUS_COMPLETED, { output }))

      // 3. Archive steps using INSERT ... SELECT (SQL-native, no JS round-trip)
      await tx.execute(sql`
        INSERT INTO ${this.tables.jobStepsArchiveTable} (
          id, job_id, parent_step_id, parallel, name, status, output, error,
          started_at, finished_at, timeout_ms, expires_at, retries_limit,
          retries_count, delayed_ms, history_failed_attempts, created_at,
          updated_at, job_finished_at
        )
        SELECT
          id, job_id, parent_step_id, parallel, name, status, output, error,
          started_at, finished_at, timeout_ms, expires_at, retries_limit,
          retries_count, delayed_ms, history_failed_attempts, created_at,
          updated_at, now()
        FROM ${this.tables.jobStepsActiveTable}
        WHERE job_id = ${jobId}
      `)

      // 4. Delete job from active (cascade deletes steps)
      await tx.delete(this.tables.jobsActiveTable).where(eq(this.tables.jobsActiveTable.id, jobId))

      return true
    })
  }

  /**
   * Internal method to mark a job as failed.
   *
   * @returns Promise resolving to `true` if failed, `false` otherwise
   */
  protected async _failJob({ jobId, error }: FailJobOptions) {
    return this.db.transaction(async (tx) => {
      // 1. Lock the job row first (see _cancelJob), with the unchanged guard
      const [job] = await tx
        .select({ id: this.tables.jobsActiveTable.id })
        .from(this.tables.jobsActiveTable)
        .where(
          and(
            eq(this.tables.jobsActiveTable.id, jobId),
            eq(this.tables.jobsActiveTable.status, JOB_STATUS_ACTIVE),
            eq(this.tables.jobsActiveTable.client_id, this.id),
          ),
        )
        .for('update')

      if (!job) {
        return false
      }

      // 2. Insert job into archive FIRST (required for FK constraints)
      await tx.execute(this.#archiveJobRow(jobId, JOB_STATUS_FAILED, { error }))

      // 3. Archive steps using INSERT ... SELECT
      await tx.execute(sql`
        INSERT INTO ${this.tables.jobStepsArchiveTable} (
          id, job_id, parent_step_id, parallel, name, status, output, error,
          started_at, finished_at, timeout_ms, expires_at, retries_limit,
          retries_count, delayed_ms, history_failed_attempts, created_at,
          updated_at, job_finished_at
        )
        SELECT
          id, job_id, parent_step_id, parallel, name, status, output, error,
          started_at, finished_at, timeout_ms, expires_at, retries_limit,
          retries_count, delayed_ms, history_failed_attempts, created_at,
          updated_at, now()
        FROM ${this.tables.jobStepsActiveTable}
        WHERE job_id = ${jobId}
      `)

      // 4. Delete job from active (cascade deletes steps)
      await tx.delete(this.tables.jobsActiveTable).where(eq(this.tables.jobsActiveTable.id, jobId))

      return true
    })
  }

  /**
   * Internal method to cancel a job.
   *
   * Cancel, complete and fail lock the job row in a standalone first statement
   * with their unchanged guards; step creation takes FOR KEY SHARE on the same
   * row. Under READ COMMITTED the later statements then see every step committed
   * before the lock. A creator that reaches the row after the lock waits; once the
   * cancellation commits it gets `null` instead of a foreign key error (until a
   * later restoration, such as time travel, re-inserts the job). A creator already
   * holding the row makes the cancellation wait and its step is archived. A call
   * that waited rechecks its guard on the latest row version using its frozen
   * transaction `now()`.
   *
   * @returns Promise resolving to `true` if cancelled, `false` otherwise
   */
  protected async _cancelJob({ jobId }: CancelJobOptions) {
    return this.db.transaction(async (tx) => {
      // 1. Lock the job row first, with the unchanged guard
      const [job] = await tx
        .select({ id: this.tables.jobsActiveTable.id })
        .from(this.tables.jobsActiveTable)
        .where(
          and(
            eq(this.tables.jobsActiveTable.id, jobId),
            or(
              eq(this.tables.jobsActiveTable.status, JOB_STATUS_ACTIVE),
              eq(this.tables.jobsActiveTable.status, JOB_STATUS_CREATED),
            ),
          ),
        )
        .for('update')

      if (!job) {
        return false
      }

      // 2. Update all steps to cancelled status
      await tx
        .update(this.tables.jobStepsActiveTable)
        .set({
          status: STEP_STATUS_CANCELLED,
          finished_at: sql`now()`,
          updated_at: sql`now()`,
        })
        .where(eq(this.tables.jobStepsActiveTable.job_id, jobId))

      // 3. Insert job into archive FIRST (required for FK constraints)
      await tx.execute(this.#archiveJobRow(jobId, JOB_STATUS_CANCELLED))

      // 4. Archive steps using INSERT ... SELECT
      await tx.execute(sql`
        INSERT INTO ${this.tables.jobStepsArchiveTable} (
          id, job_id, parent_step_id, parallel, name, status, output, error,
          started_at, finished_at, timeout_ms, expires_at, retries_limit,
          retries_count, delayed_ms, history_failed_attempts, created_at,
          updated_at, job_finished_at
        )
        SELECT
          id, job_id, parent_step_id, parallel, name, status, output, error,
          started_at, finished_at, timeout_ms, expires_at, retries_limit,
          retries_count, delayed_ms, history_failed_attempts, created_at,
          updated_at, now()
        FROM ${this.tables.jobStepsActiveTable}
        WHERE job_id = ${jobId}
      `)

      // 5. Delete job from active (cascade deletes steps)
      await tx.delete(this.tables.jobsActiveTable).where(eq(this.tables.jobsActiveTable.id, jobId))

      return true
    })
  }

  /**
   * Internal method to return an active job of this client id to the queue: the requeue of
   * recovery (status `created`; start, expiry, finish, output and error cleared), with the
   * owner cleared too. Its steps are kept, so a new run reuses completed steps and runs
   * active ones again, as after recovery. An expired job is left for recovery, which archives
   * it as failed. One statement: the row lock orders it with cancel, complete and fail.
   *
   * @returns Promise resolving to `true` if released, `false` otherwise
   */
  protected override async _releaseJob({ jobId }: ReleaseJobOptions): Promise<boolean> {
    const rows = this._map(
      await this.db.execute<{ id: string }>(sql`
        UPDATE ${this.tables.jobsActiveTable} j
        SET status = ${JOB_STATUS_CREATED},
            started_at = NULL,
            expires_at = NULL,
            finished_at = NULL,
            output = NULL,
            error = NULL,
            client_id = NULL,
            updated_at = now()
        WHERE j.id = ${jobId}
          AND j.status = ${JOB_STATUS_ACTIVE}
          AND j.client_id = ${this.id}
          AND (j.expires_at IS NULL OR j.expires_at > now())
        RETURNING j.id
      `),
    )
    return rows.length > 0
  }

  /**
   * Internal method to retry a completed, cancelled, or failed job by creating a copy of it with status 'created' and cleared output/error.
   * Uses SELECT FOR UPDATE to prevent concurrent retries from creating duplicate jobs.
   *
   * @returns Promise resolving to the job ID, or `null` if creation failed
   */
  protected async _retryJob({ jobId }: RetryJobOptions): Promise<string | null> {
    // Use a single atomic query with FOR UPDATE lock to prevent race conditions
    const result = this._map(
      await this.db.execute<{ id: string }>(sql`
      WITH locked_source AS (
        -- Lock the source job row to prevent concurrent retries
        SELECT
          j.action_name,
          j.group_key,
          j.description,
          j.checksum,
          j.input,
          j.timeout_ms,
          j.created_at,
          j.concurrency_limit,
          j.concurrency_step_limit
        FROM ${this.tables.jobsArchiveTable} j
        WHERE j.id = ${jobId}
          AND j.status IN (${JOB_STATUS_COMPLETED}, ${JOB_STATUS_CANCELLED}, ${JOB_STATUS_FAILED})
        FOR UPDATE
      ),
      existing_retry AS (
        -- Check if a retry already exists (a newer job with same checksum, group_key, and input)
        SELECT j.id
        FROM ${this.tables.jobsActiveTable} j
        INNER JOIN locked_source ls
          ON j.action_name = ls.action_name
          AND j.group_key = ls.group_key
          AND j.checksum = ls.checksum
          AND j.input = ls.input
          AND j.created_at > ls.created_at
        WHERE j.status IN (${JOB_STATUS_CREATED}, ${JOB_STATUS_ACTIVE})
        LIMIT 1
      ),
      inserted_retry AS (
        -- Insert the retry only if no existing retry was found
        -- Get concurrency_limit from the latest job at insertion time to avoid stale values
        INSERT INTO ${this.tables.jobsActiveTable} (
          action_name,
          group_key,
          description,
          checksum,
          input,
          status,
          timeout_ms,
          concurrency_limit,
          concurrency_step_limit
        )
        SELECT
          ls.action_name,
          ls.group_key,
          ls.description,
          ls.checksum,
          ls.input,
          ${JOB_STATUS_CREATED},
          ls.timeout_ms,
          COALESCE(
            (
              SELECT j.concurrency_limit
              FROM ${this.tables.jobsActiveTable} j
              WHERE j.action_name = ls.action_name
                AND j.group_key = ls.group_key
                AND (j.expires_at IS NULL OR j.expires_at > now())
              ORDER BY j.created_at DESC, j.id DESC
              LIMIT 1
            ),
            ls.concurrency_limit
          ),
          ls.concurrency_step_limit
        FROM locked_source ls
        WHERE NOT EXISTS (SELECT 1 FROM existing_retry)
        RETURNING id
      )
      -- Return only the newly inserted retry ID (not existing retries)
      SELECT id FROM inserted_retry
      LIMIT 1
    `),
    )

    if (result.length === 0) {
      return null
    }

    return result[0]!.id
  }

  /**
   * Internal method to time travel a job to restart from a specific step.
   * The job must be in completed, failed, or cancelled status.
   * Resets the job and ancestor steps to active status, deletes subsequent steps,
   * and preserves completed parallel siblings.
   *
   * Algorithm:
   * 1. Validate job is in terminal state (completed/failed/cancelled)
   * 2. Find the target step and all its ancestors (using parent_step_id)
   * 3. Determine which steps to keep:
   *    - Steps completed BEFORE the target step (strictly earlier created_at; a step created
   *      at the same timestamp as the target is not before it)
   *    - Branch siblings that are completed (independent)
   * 4. Delete steps that should not be kept
   * 5. Reset ancestor steps to active status (they need to re-run)
   * 6. Reset the target step to active status
   * 7. Reset job to created status
   *
   * @returns Promise resolving to `true` if time travel succeeded, `false` otherwise
   */
  protected async _timeTravelJob({ jobId, stepId }: TimeTravelJobOptions): Promise<boolean> {
    // A failed validation rolls the whole transaction back, including the restore from the
    // archive, so a `false` result never leaves a terminal job stranded in active storage.
    const rejected = Symbol('time travel rejected')
    try {
      return await this._timeTravelJobInTransaction(jobId, stepId, rejected)
    } catch (error) {
      if (error === rejected) return false
      throw error
    }
  }

  private _timeTravelJobInTransaction(
    jobId: string,
    stepId: string,
    rejected: symbol,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // Lock the archived job first (a no-op when it is not archived): a concurrent prune
      // cannot delete it between the job copy and the step copy below.
      await tx.execute(sql`
        SELECT 1 FROM ${this.tables.jobsArchiveTable} WHERE id = ${jobId} FOR UPDATE
      `)
      // If the job is archived, restore it and its steps to the active tables. The copy is
      // SQL-native so timestamps keep their microseconds: the "created before the target" rule
      // below compares created_at, and a millisecond round trip through Date would tie steps
      // created in the same millisecond. Each statement is a no-op for a job that is not
      // archived. ON CONFLICT DO NOTHING handles concurrent time travel of the same job.
      await tx.execute(sql`
        INSERT INTO ${this.tables.jobsActiveTable} (
          id, action_name, group_key, description, status, checksum, input, output, error,
          timeout_ms, expires_at, started_at, finished_at, client_id, concurrency_limit,
          concurrency_step_limit, created_at, updated_at
        )
        SELECT
          id, action_name, group_key, description, status, checksum, input, output, error,
          timeout_ms, expires_at, started_at, finished_at, client_id, concurrency_limit,
          concurrency_step_limit, created_at, updated_at
        FROM ${this.tables.jobsArchiveTable}
        WHERE id = ${jobId}
        ON CONFLICT DO NOTHING
      `)
      await tx.execute(sql`
        INSERT INTO ${this.tables.jobStepsActiveTable} (
          id, job_id, parent_step_id, parallel, name, status, output, error,
          started_at, finished_at, timeout_ms, expires_at, retries_limit,
          retries_count, delayed_ms, history_failed_attempts, created_at, updated_at
        )
        SELECT
          id, job_id, parent_step_id, parallel, name, status, output, error,
          started_at, finished_at, timeout_ms, expires_at, retries_limit,
          retries_count, delayed_ms, history_failed_attempts, created_at, updated_at
        FROM ${this.tables.jobStepsArchiveTable}
        WHERE job_id = ${jobId}
        ON CONFLICT DO NOTHING
      `)
      // Delete the archived job and its steps (cascade via FK on steps)
      await tx
        .delete(this.tables.jobsArchiveTable)
        .where(eq(this.tables.jobsArchiveTable.id, jobId))

      const result = this._map(
        await tx.execute<{ success: boolean }>(sql`
        WITH RECURSIVE
        -- Lock and validate the job
        locked_job AS (
          SELECT j.id
          FROM ${this.tables.jobsActiveTable} j
          WHERE j.id = ${jobId}
            AND j.status IN (${JOB_STATUS_COMPLETED}, ${JOB_STATUS_FAILED}, ${JOB_STATUS_CANCELLED})
          FOR UPDATE OF j
        ),
        -- Validate target step exists and belongs to job
        target_step AS (
          SELECT s.id, s.parent_step_id, s.created_at
          FROM ${this.tables.jobStepsActiveTable} s
          WHERE s.id = ${stepId}
            AND s.job_id = ${jobId}
            AND EXISTS (SELECT 1 FROM locked_job)
        ),
      -- Find ancestors within this job only; stop at any foreign parent
      ancestors AS (
        SELECT s.id, s.parent_step_id, 0 AS depth
        FROM ${this.tables.jobStepsActiveTable} s
        WHERE s.id = (SELECT parent_step_id FROM target_step)
          AND s.job_id = ${jobId}
          AND EXISTS (SELECT 1 FROM target_step)
        UNION ALL
        SELECT s.id, s.parent_step_id, a.depth + 1
        FROM ${this.tables.jobStepsActiveTable} s
        INNER JOIN ancestors a ON s.id = a.parent_step_id
        WHERE s.job_id = ${jobId}
      ),
      -- Steps to keep: completed steps created before target + completed parallel siblings of target and ancestors + their descendants
      parallel_siblings AS (
        -- Completed parallel siblings of target step
        SELECT s.id
        FROM ${this.tables.jobStepsActiveTable} s
        CROSS JOIN target_step ts
        WHERE s.job_id = ${jobId}
          AND s.id != ts.id
          AND s.parallel = true
          AND s.status = ${STEP_STATUS_COMPLETED}
          AND (
            (s.parent_step_id IS NULL AND ts.parent_step_id IS NULL)
            OR s.parent_step_id = ts.parent_step_id
          )
        UNION
        -- Completed parallel siblings of each ancestor
        SELECT s.id
        FROM ${this.tables.jobStepsActiveTable} s
        INNER JOIN ancestors a ON (
          (s.parent_step_id IS NULL AND a.parent_step_id IS NULL)
          OR s.parent_step_id = a.parent_step_id
        )
        WHERE s.job_id = ${jobId}
          AND s.id NOT IN (SELECT id FROM ancestors)
          AND s.parallel = true
          AND s.status = ${STEP_STATUS_COMPLETED}
      ),
      -- Find all descendants of parallel siblings (to keep their children too)
      parallel_descendants AS (
        SELECT s.id
        FROM ${this.tables.jobStepsActiveTable} s
        WHERE s.id IN (SELECT id FROM parallel_siblings)
        UNION ALL
        SELECT s.id
        FROM ${this.tables.jobStepsActiveTable} s
        INNER JOIN parallel_descendants pd ON s.parent_step_id = pd.id
        WHERE s.job_id = ${jobId}
      ),
      steps_to_keep AS (
        -- Steps created before target that are completed (non-ancestor, non-target)
        SELECT s.id
        FROM ${this.tables.jobStepsActiveTable} s
        CROSS JOIN target_step ts
        WHERE s.job_id = ${jobId}
          AND s.created_at < ts.created_at
          AND s.status = ${STEP_STATUS_COMPLETED}
          AND s.id NOT IN (SELECT id FROM ancestors)
          AND s.id != ts.id
        UNION
        -- All parallel siblings and their descendants
        SELECT id FROM parallel_descendants
      ),
      -- One elapsed delta from the transaction-frozen SQL time and earliest retained start.
      -- UTC intermediates avoid calendar-day/DST shifts.
      time_offset AS (
        SELECT
          (now() AT TIME ZONE 'UTC') - (MIN(s.started_at) AT TIME ZONE 'UTC') AS offset_interval
        FROM ${this.tables.jobStepsActiveTable} s
        WHERE s.id IN (SELECT id FROM steps_to_keep)
      ),
      -- Shift times of preserved steps to align with current time (only started_at/finished_at, NOT created_at to preserve ordering)
      shift_preserved_times AS (
        UPDATE ${this.tables.jobStepsActiveTable}
        SET
          started_at = ((started_at AT TIME ZONE 'UTC') + (SELECT offset_interval FROM time_offset)) AT TIME ZONE 'UTC',
          finished_at = CASE
            WHEN finished_at IS NOT NULL
            THEN ((finished_at AT TIME ZONE 'UTC') + (SELECT offset_interval FROM time_offset)) AT TIME ZONE 'UTC'
            ELSE NULL
          END,
          updated_at = now()
        WHERE id IN (SELECT id FROM steps_to_keep)
          AND (SELECT offset_interval FROM time_offset) IS NOT NULL
        RETURNING id
      ),
      -- Delete steps that are not in the keep list and are not ancestors/target
      deleted_steps AS (
        DELETE FROM ${this.tables.jobStepsActiveTable}
        WHERE job_id = ${jobId}
          AND id NOT IN (SELECT id FROM steps_to_keep)
          AND id NOT IN (SELECT id FROM ancestors)
          AND id != (SELECT id FROM target_step)
        RETURNING id
      ),
      -- Reset ancestor steps to active, confined to the requested job
      reset_ancestors AS (
        UPDATE ${this.tables.jobStepsActiveTable}
        SET
          status = ${STEP_STATUS_ACTIVE},
          output = NULL,
          error = NULL,
          finished_at = NULL,
          started_at = now(),
          expires_at = now() + (timeout_ms || ' milliseconds')::interval,
          retries_count = 0,
          delayed_ms = NULL,
          history_failed_attempts = '{}'::jsonb,
          updated_at = now()
        WHERE id IN (SELECT id FROM ancestors)
          AND job_id = ${jobId}
        RETURNING id
      ),
      -- Reset target step to active
      reset_target AS (
        UPDATE ${this.tables.jobStepsActiveTable}
        SET
          status = ${STEP_STATUS_ACTIVE},
          output = NULL,
          error = NULL,
          finished_at = NULL,
          started_at = now(),
          expires_at = now() + (timeout_ms || ' milliseconds')::interval,
          retries_count = 0,
          delayed_ms = NULL,
          history_failed_attempts = '{}'::jsonb,
          updated_at = now()
        WHERE id = (SELECT id FROM target_step)
        RETURNING id
      ),
      -- Reset job to created status
      reset_job AS (
        UPDATE ${this.tables.jobsActiveTable}
        SET
          status = ${JOB_STATUS_CREATED},
          output = NULL,
          error = NULL,
          started_at = NULL,
          finished_at = NULL,
          client_id = NULL,
          expires_at = NULL,
          updated_at = now()
        WHERE id = ${jobId}
          AND EXISTS (SELECT 1 FROM target_step)
        RETURNING id
      )
      SELECT EXISTS(SELECT 1 FROM reset_job) AS success
    `),
      )

      if (result.length > 0 && result[0]!.success === true) return true
      // Roll back: the restore above must not outlive a rejected time travel.
      throw rejected
    })
  }

  /**
   * Internal method to delete a job by its ID.
   * Active jobs cannot be deleted.
   *
   * @returns Promise resolving to `true` if deleted, `false` otherwise
   */
  protected async _deleteJob({ jobId }: DeleteJobOptions): Promise<boolean> {
    const result = await this.db
      .delete(this.tables.jobsActiveTable)
      .where(
        and(
          eq(this.tables.jobsActiveTable.id, jobId),
          ne(this.tables.jobsActiveTable.status, JOB_STATUS_ACTIVE),
        ),
      )
      .returning({ id: this.tables.jobsActiveTable.id })

    // Also delete associated steps
    if (result.length > 0) {
      await this.db
        .delete(this.tables.jobStepsActiveTable)
        .where(eq(this.tables.jobStepsActiveTable.job_id, jobId))
    }

    return result.length > 0
  }

  /**
   * Internal method to delete multiple jobs using the same filters as getJobs.
   * Active jobs cannot be deleted and will be excluded from deletion.
   *
   * @returns Promise resolving to the number of jobs deleted
   */
  /**
   * Internal method to delete multiple jobs using the same filters as getJobs.
   * Only operates on active (non-running) jobs. Archive jobs are not affected.
   * Active jobs (status='active') are always excluded to prevent data loss.
   *
   * @returns Promise resolving to the number of jobs deleted
   */
  protected async _deleteJobs(options?: DeleteJobsOptions): Promise<number> {
    const jobsTable = this.tables.jobsActiveTable
    const filters = options?.filters ?? {}
    // Always exclude active jobs from bulk deletion to prevent data loss
    // Note: This only deletes from jobs_active, not jobs_archive
    const where = and(this._buildJobsWhereClause(filters), ne(jobsTable.status, JOB_STATUS_ACTIVE))

    const result = await this.db.delete(jobsTable).where(where).returning({ id: jobsTable.id })
    return result.length
  }

  /**
   * Internal method to fetch jobs from the database respecting concurrency limits per group.
   * Uses the concurrency limit from the latest job created for each action name and group key.
   *
   * Each claim runs the row-locking claim query (see `_claimQuery`) in its own SERIALIZABLE
   * transaction, so concurrent claimants cannot both commit admissions from a stale
   * group count. Claimed jobs are returned only after COMMIT succeeds. SQL `now()` is
   * the transaction's BEGIN time (before any wait for the claim lock).
   *
   * Before its claim statement, the transaction locks the schema's empty `claim_lock` table
   * (EXCLUSIVE mode), so the claims of all workers on this schema run one at a time.
   * LOCK TABLE takes no snapshot: the claim statement's snapshot starts after the previous
   * claim committed and sees its jobs, so built-in claims do not conflict with each other
   * (concurrent claims used to abort each other with 40001). A claim waits at most
   * {@link CLAIM_LOCK_TIMEOUT} for any lock in its transaction (`SET LOCAL lock_timeout`);
   * after it (SQLSTATE 55P03, for example while another claim's connection is stuck, or while
   * DDL locks a job table) the transaction rolls back and the fetch returns no jobs, logged at
   * debug level, without a retry: an ordinary empty claim for the caller, not a failure. The
   * claim transaction also sets `idle_in_transaction_session_timeout`
   * ({@link CLAIM_IDLE_TIMEOUT}), so the server ends a claim session that stalls with the
   * claim lock held, and the other claims continue.
   *
   * A serialization failure (SQLSTATE 40001, from the claim statement or COMMIT) always
   * rolls the whole transaction back, so the claim is retried up to
   * {@link CLAIM_CONFLICT_RETRIES} (5) times, each in a new transaction after an
   * exponential full-jitter delay: a random 1..min(160, 5 * 2^n) ms before retry n, so at
   * most 10, 20, 40, 80 and 160 ms (310 ms in total). Retried conflicts are logged at
   * debug level. After the last retry, the
   * original 40001 error propagates. It also propagates without a retry once the stop
   * gate has closed (the lifecycle no longer accepts work), checked before and after the
   * delay, so stop never sees a new claim transaction begin. Other statement and COMMIT
   * errors propagate without retry.
   *
   * @returns Promise resolving to an array of fetched jobs
   */
  protected async _fetch({ batch }: FetchOptions) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this._claim(batch)
      } catch (error) {
        const lockTimeout = sqlStateError(error, '55P03')
        if (lockTimeout) {
          this.logger?.debug(
            { err: lockTimeout, timeout: CLAIM_LOCK_TIMEOUT },
            'A lock of the claim transaction was not available in time (SQLSTATE 55P03): no jobs claimed',
          )
          return []
        }
        const conflict = serializationFailure(error)
        const lifecycle = lifecycleFor(this)
        if (attempt > CLAIM_CONFLICT_RETRIES || !conflict || !lifecycle.accepting) throw error
        const delay = claimRetryDelay(attempt)
        // Log the driver's 40001 error, not a wrapper that repeats the claim SQL.
        this.logger?.debug(
          { err: conflict, attempt, retries: CLAIM_CONFLICT_RETRIES, delay },
          'Retrying claim conflict (SQLSTATE 40001)',
        )
        await this._claimRetryDelay(delay)
        // Stop began during the delay (which it ends early): surface the conflict instead
        // of claiming again.
        if (!lifecycle.accepting) throw error
      }
    }
  }

  /** Wait `delay` ms, or less when stop begins (quiesce wakes the waiter). */
  private _claimRetryDelay(delay: number): Promise<void> {
    return new Promise<void>((resolve) => {
      // Stop may have begun since the pre-delay check (for example from the retry log).
      if (!lifecycleFor(this).accepting) return resolve()
      const wake = () => {
        clearTimeout(timer)
        this.claimRetryWakers.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, delay)
      this.claimRetryWakers.add(wake)
    })
  }

  /**
   * The claim transaction's `idle_in_transaction_session_timeout` ({@link CLAIM_IDLE_TIMEOUT}),
   * or `undefined` to not set it (PGlite: one in-process session, so no other claim can wait
   * for a stalled one, and the timeout would end its only session).
   */
  protected _claimIdleTimeout(): string | undefined {
    return CLAIM_IDLE_TIMEOUT
  }

  /**
   * The claim transaction's `lock_timeout` and `idle_in_transaction_session_timeout`: Duron's
   * bounds ({@link CLAIM_LOCK_TIMEOUT}, {@link CLAIM_IDLE_TIMEOUT}), or the session's own
   * setting when it is lower (and not 0, which disables it), so a claim never raises an
   * operator's limit. `SET LOCAL` takes constants and the claim transaction cannot read the
   * setting before LOCK TABLE without taking its snapshot, so the session settings (server,
   * database, role and connection options, the same on every pooled connection) are read once,
   * at startup (or before the first claim, if that read failed). A failed read is not cached.
   */
  private _claimTimeouts(): Promise<ClaimTimeouts> {
    this.claimTimeouts ??= this.db
      .execute<{ name: string; setting: string }>(sql`
        SELECT name, setting FROM pg_settings
        WHERE name IN ('lock_timeout', 'idle_in_transaction_session_timeout')`)
      .then(
        (result) => {
          const rows: { name: string; setting: string }[] = this._map(result)
          const setting = (name: string) => rows.find((row) => row.name === name)?.setting
          const idle = this._claimIdleTimeout()
          return {
            lock: lowerTimeout(setting('lock_timeout'), CLAIM_LOCK_TIMEOUT_MS, CLAIM_LOCK_TIMEOUT),
            idle:
              idle === undefined
                ? undefined
                : lowerTimeout(
                    setting('idle_in_transaction_session_timeout'),
                    CLAIM_IDLE_TIMEOUT_MS,
                    idle,
                  ),
          }
        },
        (error: unknown) => {
          this.claimTimeouts = null
          throw error
        },
      )
    return this.claimTimeouts
  }

  /** One claim attempt in its own SERIALIZABLE transaction, after the claim lock. */
  private async _claim(batch: number): Promise<Job[]> {
    const timeouts = await this._claimTimeouts()
    let claim: Promise<Job[]> | undefined
    try {
      return await this.db.transaction(
        (tx) => {
          // No statement before the claim statement takes a snapshot: its snapshot begins
          // after the lock is granted. Both settings are LOCAL to this transaction.
          const idleTimeout = timeouts.idle
          claim = tx
            .execute(sql.raw(`SET LOCAL lock_timeout = '${timeouts.lock}'`))
            .then(() =>
              idleTimeout
                ? tx.execute(
                    sql.raw(`SET LOCAL idle_in_transaction_session_timeout = '${idleTimeout}'`),
                  )
                : undefined,
            )
            .then(() => tx.execute(sql`LOCK TABLE ${this.tables.claimLockTable} IN EXCLUSIVE MODE`))
            .then(() => tx.execute<Job>(this._claimQuery(batch)))
            .then((rows) => this._map(rows))
          return claim
        },
        { isolationLevel: 'serializable' },
      )
    } finally {
      // A driver can reject the transaction on connection close (postgres.js does)
      // before this callback settles. That does not discharge the claim's own work.
      await claim?.catch(() => undefined)
    }
  }

  /**
   * The claim statement. It selects first and locks last, so a claim locks only the jobs it
   * takes, not the eligible backlog:
   *
   * - `group_stats` and `group_concurrency` find, for each action name and group key, the
   *   active count and the concurrency limit of the latest unexpired job (ties: the highest
   *   id), with a hash aggregation instead of a sort of the whole table.
   * - `candidate_jobs` reads, without locks, each group below its limit and keeps its oldest
   *   `limit - active` created jobs (its free slots). A full group, or the jobs of a group
   *   beyond its free slots, therefore never take batch room from a younger job of another
   *   group (no head-of-line blocking).
   * - `next_job` locks those candidates in global creation order with FOR UPDATE SKIP
   *   LOCKED and stops at `batch` locked rows (PostgreSQL applies the LIMIT after the row
   *   locks). A candidate that another transaction holds (built-in claims run one at a
   *   time, see `_fetch`, so for example a cancel, a time travel or a claimant without the
   *   claim lock) is skipped and the next candidate is tried. A skipped candidate still uses
   *   its group slot: no job beyond the group's free slots replaces it in this claim.
   *
   * The reads still scan the active table; the row locks (and their WAL) are proportional to
   * the batch. Group limits rely on the claim lock and the SERIALIZABLE transaction (see
   * `_fetch`).
   */
  private _claimQuery(batch: number): SQL {
    return sql`
      WITH group_stats AS (
        -- One pass over the unexpired jobs of each group: its active count and the
        -- creation time of its latest job (hash aggregation, no sort of the table)
        SELECT
          j.group_key,
          j.action_name,
          max(j.created_at) as latest_created_at,
          COUNT(*) FILTER (WHERE j.status = ${JOB_STATUS_ACTIVE}) as active_count
        FROM ${this.tables.jobsActiveTable} j
        WHERE j.expires_at IS NULL OR j.expires_at > now()
        GROUP BY j.group_key, j.action_name
      ),
      group_concurrency AS (
        -- The concurrency limit of the latest unexpired job of each group (ties: highest id)
        SELECT DISTINCT ON (gs.group_key, gs.action_name)
          gs.group_key,
          gs.action_name,
          j.concurrency_limit,
          gs.active_count
        FROM group_stats gs
        INNER JOIN ${this.tables.jobsActiveTable} j
          ON j.group_key = gs.group_key
          AND j.action_name = gs.action_name
          AND j.created_at = gs.latest_created_at
          AND (j.expires_at IS NULL OR j.expires_at > now())
        ORDER BY gs.group_key, gs.action_name, j.id DESC
      ),
      eligible_groups AS (
        -- The groups below their concurrency limit
        SELECT gc.group_key, gc.action_name, gc.concurrency_limit, gc.active_count
        FROM group_concurrency gc
        WHERE gc.active_count < gc.concurrency_limit
      ),
      candidate_jobs AS (
        -- The oldest created jobs of each eligible group that fit in its free slots
        SELECT c.id, c.created_at
        FROM eligible_groups eg
        CROSS JOIN LATERAL (
          SELECT j.id, j.created_at
          FROM ${this.tables.jobsActiveTable} j
          WHERE j.group_key = eg.group_key
            AND j.action_name = eg.action_name
            AND j.status = ${JOB_STATUS_CREATED}
          ORDER BY j.created_at ASC, j.id ASC
          LIMIT eg.concurrency_limit - eg.active_count
        ) c
      ),
      next_job AS (
        -- Lock candidates in global creation order, skipping rows other transactions
        -- hold, until the batch is full: only the claimed rows are locked
        SELECT j.id
        FROM ${this.tables.jobsActiveTable} j
        INNER JOIN candidate_jobs cj ON cj.id = j.id
        WHERE j.status = ${JOB_STATUS_CREATED}
        ORDER BY cj.created_at ASC, cj.id ASC
        LIMIT ${batch}
        FOR UPDATE OF j SKIP LOCKED
      )
      UPDATE ${this.tables.jobsActiveTable} j
      SET status = ${JOB_STATUS_ACTIVE},
          started_at = now(),
          expires_at = now() + (timeout_ms || ' milliseconds')::interval,
          client_id = ${this.id},
          updated_at = now()
      FROM next_job nj
      WHERE j.id = nj.id
      RETURNING
        j.id,
        j.action_name as "actionName",
        j.group_key as "groupKey",
        j.description,
        j.input,
        j.output,
        j.error,
        j.status,
        j.timeout_ms as "timeoutMs",
        j.expires_at as "expiresAt",
        j.started_at as "startedAt",
        j.finished_at as "finishedAt",
        j.created_at as "createdAt",
        j.updated_at as "updatedAt",
        j.concurrency_limit as "concurrencyLimit",
        j.concurrency_step_limit as "concurrencyStepLimit"
    `
  }

  /**
   * Internal method to recover stuck jobs (jobs that were active but the process that owned them is no longer running).
   * Uses the clients liveness table to detect dead owners: a client whose heartbeat is older than staleTimeoutMs (or missing) is considered dead.
   * In a recovery of this adapter's Client, its own id is included too, except for the jobs
   * the Client holds locally, so own jobs a previous process left, or that a rejected write
   * left active, are rescued while held jobs are never touched. A direct call skips the own id
   * when a Client uses this adapter, and includes it entirely otherwise (see
   * `recovery-scope.ts`). Expired archival and then requeue each run in their own transaction (see
   * `_recoverLockedJobs`).
   *
   * @returns Promise resolving to the number of jobs recovered
   */
  protected async _recoverJobs(options: RecoverJobsOptions): Promise<number> {
    const { checksums, staleTimeoutMs = 15_000 } = options
    const heldJobIds = this._heldJobIds(options)

    // Find owners of active jobs that are dead: no liveness row or stale heartbeat.
    // This instance's own id is added below, apart from its held jobs (null: skipped).
    const includeOwn = heldJobIds !== null
    // Applied to the lock statements; the re-checks keep only locked ids.
    const notHeld =
      heldJobIds && heldJobIds.length > 0
        ? sql`AND NOT (j.client_id = ${this.id} AND j.id::text = ANY(${sql.param(heldJobIds)}::text[]))`
        : sql``
    const deadOwners: { client_id: string }[] = this._map(
      await this.db.execute<{ client_id: string }>(sql`
        SELECT DISTINCT j.client_id
        FROM ${this.tables.jobsActiveTable} j
        WHERE j.status = ${JOB_STATUS_ACTIVE}
          AND j.client_id IS NOT NULL
          AND j.client_id != ${this.id}
          AND NOT EXISTS (
            SELECT 1 FROM ${this.tables.clientsTable} c
            WHERE c.client_id = j.client_id
              AND c.last_seen_at > now() - (${staleTimeoutMs} * interval '1 millisecond')
          )
      `),
    )

    const unresponsiveClientIds: string[] = [
      ...(includeOwn ? [this.id] : []),
      ...deadOwners.map((row) => row.client_id),
    ]
    if (unresponsiveClientIds.length === 0) return 0

    let recoveredCount = 0

    // Archive expired active jobs from unresponsive clients
    recoveredCount += await this._recoverLockedJobs(
      sql`
        SELECT j.id
        FROM ${this.tables.jobsActiveTable} j
        WHERE j.status = ${JOB_STATUS_ACTIVE}
          AND j.expires_at IS NOT NULL
          AND j.expires_at <= now()
          AND j.client_id IN ${unresponsiveClientIds}
          ${notHeld}
        FOR UPDATE OF j SKIP LOCKED
      `,
      (lockedIds) => sql`
        WITH locked_expired_jobs AS (
          SELECT j.*
          FROM ${this.tables.jobsActiveTable} j
          WHERE j.status = ${JOB_STATUS_ACTIVE}
            AND j.expires_at IS NOT NULL
            AND j.expires_at <= now()
            AND j.client_id IN ${unresponsiveClientIds}
            AND j.id = ANY(${lockedIds})
          FOR UPDATE OF j SKIP LOCKED
        ),
        archived_jobs AS (
          INSERT INTO ${this.tables.jobsArchiveTable} (
            id, action_name, group_key, description, checksum, input, output, error,
            status, timeout_ms, expires_at, started_at, finished_at, client_id,
            concurrency_limit, concurrency_step_limit, created_at, updated_at
          )
          SELECT
            id, action_name, group_key, description, checksum, input, output,
            jsonb_build_object('message', 'Job expired after exceeding timeout'),
            ${JOB_STATUS_FAILED},
            timeout_ms, expires_at, started_at, now(), client_id,
            concurrency_limit, concurrency_step_limit, created_at, now()
          FROM locked_expired_jobs
          RETURNING id, checksum
        ),
        archived_steps AS (
          INSERT INTO ${this.tables.jobStepsArchiveTable} (
            id, job_id, parent_step_id, parallel, name, status, output, error,
            started_at, finished_at, timeout_ms, expires_at, retries_limit,
            retries_count, delayed_ms, history_failed_attempts, created_at,
            updated_at, job_finished_at
          )
          SELECT
            id, job_id, parent_step_id, parallel, name, status, output, error,
            started_at, finished_at, timeout_ms, expires_at, retries_limit,
            retries_count, delayed_ms, history_failed_attempts, created_at,
            updated_at, now()
          FROM ${this.tables.jobStepsActiveTable}
          WHERE job_id IN (SELECT id FROM archived_jobs)
        ),
        deleted_jobs AS (
          DELETE FROM ${this.tables.jobsActiveTable} j
          WHERE j.id IN (SELECT id FROM archived_jobs)
          RETURNING id
        )
        SELECT id FROM deleted_jobs
      `,
    )

    // Requeue unexpired active jobs from unresponsive clients
    recoveredCount += await this._recoverLockedJobs(
      sql`
        SELECT j.id
        FROM ${this.tables.jobsActiveTable} j
        WHERE j.status = ${JOB_STATUS_ACTIVE}
          AND j.client_id IN ${unresponsiveClientIds}
          AND (j.expires_at IS NULL OR j.expires_at > now())
          ${notHeld}
        FOR UPDATE OF j SKIP LOCKED
      `,
      (lockedIds) => sql`
      WITH locked_jobs AS (
        SELECT j.id
        FROM ${this.tables.jobsActiveTable} j
        WHERE j.status = ${JOB_STATUS_ACTIVE}
          AND j.client_id IN ${unresponsiveClientIds}
          AND (j.expires_at IS NULL OR j.expires_at > now())
          AND j.id = ANY(${lockedIds})
        FOR UPDATE OF j SKIP LOCKED
      ),
      updated_jobs AS (
        UPDATE ${this.tables.jobsActiveTable} j
        SET status = ${JOB_STATUS_CREATED},
            started_at = NULL,
            expires_at = NULL,
            finished_at = NULL,
            output = NULL,
            error = NULL,
            updated_at = now()
        WHERE EXISTS (SELECT 1 FROM locked_jobs lj WHERE lj.id = j.id)
        RETURNING id, checksum
      ),
      deleted_steps AS (
        DELETE FROM ${this.tables.jobStepsActiveTable} s
        WHERE EXISTS (
          SELECT 1 FROM updated_jobs uj
          WHERE uj.id = s.job_id
          AND uj.checksum NOT IN ${checksums}
        )
      )
      SELECT id FROM updated_jobs
    `,
    )

    return recoveredCount
  }

  /**
   * Run one recovery phase in its own transaction. The first statement locks the
   * phase's jobs; the second runs the phase's modifying statement on those IDs only.
   * Under READ COMMITTED the second statement takes a new snapshot after the job
   * locks, so it sees every step committed before them. Both statements use the
   * transaction's BEGIN-time now().
   *
   * @returns Promise resolving to the number of rows the modifying statement returned
   */
  private async _recoverLockedJobs(
    lockJobs: SQL,
    modifyLockedJobs: (lockedIds: SQL) => SQL,
  ): Promise<number> {
    let phase: Promise<number> | undefined
    try {
      return await this.db.transaction((tx) => {
        phase = (async () => {
          const locked: { id: string }[] = this._map(await tx.execute<{ id: string }>(lockJobs))
          if (locked.length === 0) return 0
          // One uuid[] parameter, issued immediately after the lock statement:
          // no other await between the two statements.
          const lockedIds = sql`${sql.param(locked.map((row) => row.id))}::uuid[]`
          return this._map(await tx.execute<{ id: string }>(modifyLockedJobs(lockedIds))).length
        })()
        return phase
      })
    } finally {
      // A driver can reject the transaction on connection close before this
      // callback settles. That does not discharge the phase's own work.
      await phase?.catch(() => undefined)
    }
  }

  // ============================================================================
  // Step Methods
  // ============================================================================

  /**
   * Internal method to create or recover a job step by creating or resetting a step record in the database.
   *
   * @returns Promise resolving to the step, or `null` if creation failed
   */
  protected async _createOrRecoverJobStep({
    jobId,
    name,
    timeoutMs,
    retriesLimit,
    parentStepId,
    parallel = false,
  }: CreateOrRecoverJobStepOptions): Promise<CreateOrRecoverJobStepResult | null> {
    type StepResult = CreateOrRecoverJobStepResult

    const [result] = this._map(
      await this.db.execute<StepResult>(sql`
      WITH job_check AS (
        SELECT j.id
        FROM ${this.tables.jobsActiveTable} j
        WHERE j.id = ${jobId}
          AND j.status = ${JOB_STATUS_ACTIVE}
          AND (j.expires_at IS NULL OR j.expires_at > now())
        FOR KEY SHARE OF j
      ),
      step_existed AS (
        SELECT EXISTS(
          SELECT 1 FROM ${this.tables.jobStepsActiveTable} s
          WHERE s.job_id = ${jobId}
            AND s.name = ${name}
            AND s.parent_step_id IS NOT DISTINCT FROM ${parentStepId}
        ) AS existed
      ),
      upserted_step AS (
        INSERT INTO ${this.tables.jobStepsActiveTable} (
          job_id,
          parent_step_id,
          parallel,
          name,
          timeout_ms,
          retries_limit,
          status,
          started_at,
          expires_at,
          retries_count,
          delayed_ms
        )
        SELECT
          ${jobId},
          ${parentStepId},
          ${parallel},
          ${name},
          ${timeoutMs},
          ${retriesLimit},
          ${STEP_STATUS_ACTIVE},
          now(),
          now() + (${timeoutMs} * interval '1 millisecond'),
          0,
          NULL
        WHERE EXISTS (SELECT 1 FROM job_check)
        ON CONFLICT (job_id, name, parent_step_id) DO UPDATE
        SET
          timeout_ms = ${timeoutMs},
          expires_at = now() + (${timeoutMs} * interval '1 millisecond'),
          retries_count = 0,
          retries_limit = ${retriesLimit},
          delayed_ms = NULL,
          started_at = now(),
          history_failed_attempts = '{}'::jsonb
        WHERE ${this.tables.jobStepsActiveTable}.status = ${STEP_STATUS_ACTIVE}
        RETURNING
          id,
          status,
          retries_limit AS "retriesLimit",
          retries_count AS "retriesCount",
          timeout_ms AS "timeoutMs",
          error,
          output
      ),
      final_upserted AS (
        SELECT
          us.*,
          CASE WHEN se.existed THEN false ELSE true END AS "isNew"
        FROM upserted_step us
        CROSS JOIN step_existed se
      ),
      existing_step AS (
        SELECT
          s.id,
          s.status,
          s.retries_limit AS "retriesLimit",
          s.retries_count AS "retriesCount",
          s.timeout_ms AS "timeoutMs",
          s.error,
          s.output,
          false AS "isNew"
        FROM ${this.tables.jobStepsActiveTable} s
        INNER JOIN job_check jc ON s.job_id = jc.id
        WHERE s.job_id = ${jobId}
          AND s.name = ${name}
          AND s.parent_step_id IS NOT DISTINCT FROM ${parentStepId}
          AND NOT EXISTS (SELECT 1 FROM final_upserted)
      )
      SELECT * FROM final_upserted
      UNION ALL
      SELECT * FROM existing_step
    `),
    )

    if (!result) {
      this.logger?.error({ jobId }, `[PostgresAdapter] Job ${jobId} is not active or has expired`)
      return null
    }

    return result
  }

  /**
   * Internal method to mark a job step as completed.
   *
   * @returns Promise resolving to `true` if completed, `false` otherwise
   */
  protected async _completeJobStep({ stepId, output }: CompleteJobStepOptions) {
    const result = await this.db
      .update(this.tables.jobStepsActiveTable)
      .set({
        status: STEP_STATUS_COMPLETED,
        output,
        finished_at: sql`now()`,
        updated_at: sql`now()`,
      })
      .from(this.tables.jobsActiveTable)
      .where(
        and(
          eq(this.tables.jobStepsActiveTable.job_id, this.tables.jobsActiveTable.id),
          eq(this.tables.jobStepsActiveTable.id, stepId),
          eq(this.tables.jobStepsActiveTable.status, STEP_STATUS_ACTIVE),
          eq(this.tables.jobsActiveTable.status, JOB_STATUS_ACTIVE),
          or(
            isNull(this.tables.jobsActiveTable.expires_at),
            gt(this.tables.jobsActiveTable.expires_at, sql`now()`),
          ),
        ),
      )
      .returning({ id: this.tables.jobStepsActiveTable.id })

    return result.length > 0
  }

  /**
   * Internal method to mark a job step as failed.
   *
   * @returns Promise resolving to `true` if failed, `false` otherwise
   */
  protected async _failJobStep({ stepId, error }: FailJobStepOptions) {
    const result = await this.db
      .update(this.tables.jobStepsActiveTable)
      .set({
        status: STEP_STATUS_FAILED,
        error,
        finished_at: sql`now()`,
        updated_at: sql`now()`,
      })
      .from(this.tables.jobsActiveTable)
      .where(
        and(
          eq(this.tables.jobStepsActiveTable.job_id, this.tables.jobsActiveTable.id),
          eq(this.tables.jobStepsActiveTable.id, stepId),
          eq(this.tables.jobStepsActiveTable.status, STEP_STATUS_ACTIVE),
          eq(this.tables.jobsActiveTable.status, JOB_STATUS_ACTIVE),
        ),
      )
      .returning({ id: this.tables.jobStepsActiveTable.id })

    return result.length > 0
  }

  /**
   * Internal method to delay a job step.
   *
   * @returns Promise resolving to `true` if delayed, `false` otherwise
   */
  protected async _delayJobStep({ stepId, delayMs, error }: DelayJobStepOptions) {
    const jobStepsTable = this.tables.jobStepsActiveTable
    const jobsTable = this.tables.jobsActiveTable

    const result = await this.db
      .update(jobStepsTable)
      .set({
        delayed_ms: delayMs,
        retries_count: sql`${jobStepsTable.retries_count} + 1`,
        expires_at: sql`now() + (${jobStepsTable.timeout_ms} || ' milliseconds')::interval + (${delayMs} || ' milliseconds')::interval`,
        // The error JSON parameter is typed text: postgres.js would JSON-encode a jsonb-typed string again.
        history_failed_attempts: sql`COALESCE(${jobStepsTable.history_failed_attempts}, '{}'::jsonb) || jsonb_build_object(
          extract(epoch from now())::text,
          jsonb_build_object(
            'failedAt', now(),
            'error', ${JSON.stringify(error)}::text::jsonb,
            'delayedMs', ${delayMs}::integer
          )
        )`,
        updated_at: sql`now()`,
      })
      .from(jobsTable)
      .where(
        and(
          eq(jobStepsTable.job_id, jobsTable.id),
          eq(jobStepsTable.id, stepId),
          eq(jobStepsTable.status, STEP_STATUS_ACTIVE),
          eq(jobsTable.status, JOB_STATUS_ACTIVE),
        ),
      )
      .returning({ id: jobStepsTable.id })

    return result.length > 0
  }

  /**
   * Internal method to cancel a job step.
   *
   * @returns Promise resolving to `true` if cancelled, `false` otherwise
   */
  protected async _cancelJobStep({ stepId }: CancelJobStepOptions) {
    const result = await this.db
      .update(this.tables.jobStepsActiveTable)
      .set({
        status: STEP_STATUS_CANCELLED,
        finished_at: sql`now()`,
        updated_at: sql`now()`,
      })
      .from(this.tables.jobsActiveTable)
      .where(
        and(
          eq(this.tables.jobStepsActiveTable.job_id, this.tables.jobsActiveTable.id),
          eq(this.tables.jobStepsActiveTable.id, stepId),
          eq(this.tables.jobStepsActiveTable.status, STEP_STATUS_ACTIVE),
          or(
            eq(this.tables.jobsActiveTable.status, JOB_STATUS_ACTIVE),
            eq(this.tables.jobsActiveTable.status, JOB_STATUS_CANCELLED),
          ),
        ),
      )
      .returning({ id: this.tables.jobStepsActiveTable.id })

    return result.length > 0
  }

  // ============================================================================
  // Query Methods
  // ============================================================================

  /**
   * Internal method to get a job by its ID. Does not include step information.
   */
  protected async _getJobById(jobId: string): Promise<Job | null> {
    // Try active table first
    const activeJob = await this._getJobFromTable(jobId, this.tables.jobsActiveTable)
    if (activeJob) {
      return activeJob
    }

    // Then try archive table
    return this._getJobFromTable(jobId, this.tables.jobsArchiveTable)
  }

  private async _getJobFromTable(jobId: string, jobsTable: any): Promise<Job | null> {
    const durationMs = sql<number | null>`
      CASE
        WHEN ${jobsTable.started_at} IS NOT NULL AND ${jobsTable.finished_at} IS NOT NULL
        THEN EXTRACT(EPOCH FROM (${jobsTable.finished_at} - ${jobsTable.started_at})) * 1000
        ELSE NULL
      END
    `.as('duration_ms')

    const db = await this._waitLookupDb('detail lookup')
    const [job] = await db
      .select({
        id: jobsTable.id,
        actionName: jobsTable.action_name,
        groupKey: jobsTable.group_key,
        description: jobsTable.description,
        input: jobsTable.input,
        output: jobsTable.output,
        error: jobsTable.error,
        status: jobsTable.status,
        timeoutMs: jobsTable.timeout_ms,
        expiresAt: jobsTable.expires_at,
        startedAt: jobsTable.started_at,
        finishedAt: jobsTable.finished_at,
        createdAt: jobsTable.created_at,
        updatedAt: jobsTable.updated_at,
        concurrencyLimit: jobsTable.concurrency_limit,
        concurrencyStepLimit: jobsTable.concurrency_step_limit,
        clientId: jobsTable.client_id,
        durationMs,
      })
      .from(jobsTable)
      .where(eq(jobsTable.id, jobId))
      .limit(1)

    return job ?? null
  }

  /**
   * Internal method to get all steps for a job with optional fuzzy search.
   * Steps are always ordered by created_at ASC, ties by id.
   * Steps do not include output data.
   */
  protected async _getJobSteps(options: GetJobStepsOptions): Promise<GetJobStepsResult> {
    const { jobId, search } = options
    const schemaName = this.schema
    const fuzzySearch = search?.trim()

    // Single query using UNION ALL to query both active and archive tables.
    // output is only used internally by the search filter — the outer SELECT
    // excludes it so Postgres never transfers it (steps do not include output).
    // job_finished_at is not part of the step result, so it's excluded entirely.
    const steps = this._map(
      await this.db.execute<JobStep>(sql`
        SELECT s.id,
               s."jobId",
               s."parentStepId",
               s.parallel,
               s.name,
               s.status,
               s.error,
               s."startedAt",
               s."finishedAt",
               s."timeoutMs",
               s."expiresAt",
               s."retriesLimit",
               s."retriesCount",
               s."delayedMs",
               s."historyFailedAttempts",
               s."createdAt",
               s."updatedAt"
        FROM (
          SELECT id,
                 job_id as "jobId",
                 parent_step_id as "parentStepId",
                 parallel,
                 name,
                 status,
                 output,
                 error,
                 started_at as "startedAt",
                 finished_at as "finishedAt",
                 timeout_ms as "timeoutMs",
                 expires_at as "expiresAt",
                 retries_limit as "retriesLimit",
                 retries_count as "retriesCount",
                 delayed_ms as "delayedMs",
                 history_failed_attempts as "historyFailedAttempts",
                 created_at as "createdAt",
                 updated_at as "updatedAt"
          FROM ${sql.identifier(schemaName)}.job_steps_active
          WHERE job_id = ${jobId}
          UNION ALL
          SELECT id,
                 job_id as "jobId",
                 parent_step_id as "parentStepId",
                 parallel,
                 name,
                 status,
                 output,
                 error,
                 started_at as "startedAt",
                 finished_at as "finishedAt",
                 timeout_ms as "timeoutMs",
                 expires_at as "expiresAt",
                 retries_limit as "retriesLimit",
                 retries_count as "retriesCount",
                 delayed_ms as "delayedMs",
                 history_failed_attempts as "historyFailedAttempts",
                 created_at as "createdAt",
                 updated_at as "updatedAt"
          FROM ${sql.identifier(schemaName)}.job_steps_archive
          WHERE job_id = ${jobId}
        ) s
        ${
          fuzzySearch && fuzzySearch.length > 0
            ? sql`WHERE (s.name ILIKE ${`%${fuzzySearch}%`}
              OR to_tsvector('english', s.output::text) @@ plainto_tsquery('english', ${fuzzySearch}))`
            : sql``
        }
        ${
          options.updatedAfter
            ? sql`${fuzzySearch && fuzzySearch.length > 0 ? sql`AND` : sql`WHERE`} date_trunc('milliseconds', s."updatedAt") > ${options.updatedAfter.toISOString()}::timestamptz`
            : sql``
        }
        ORDER BY s."createdAt" ASC, s.id ASC
      `),
    )

    return {
      steps,
      total: steps.length,
    }
  }

  protected _buildJobsWhereClause(filters: GetJobsOptions['filters']) {
    if (!filters) {
      return undefined
    }

    const jobsTable = this.tables.jobsActiveTable

    const fuzzySearch = filters.search?.trim()

    // Build WHERE clause parts using postgres template literals
    return and(
      filters.status
        ? inArray(
            jobsTable.status,
            Array.isArray(filters.status) ? filters.status : [filters.status],
          )
        : undefined,
      filters.actionName
        ? inArray(
            jobsTable.action_name,
            Array.isArray(filters.actionName) ? filters.actionName : [filters.actionName],
          )
        : undefined,
      filters.groupKey && Array.isArray(filters.groupKey)
        ? inArray(jobsTable.group_key, filters.groupKey)
        : undefined,
      filters.groupKey && !Array.isArray(filters.groupKey)
        ? ilike(jobsTable.group_key, `%${filters.groupKey}%`)
        : undefined,
      filters.clientId
        ? inArray(
            jobsTable.client_id,
            Array.isArray(filters.clientId) ? filters.clientId : [filters.clientId],
          )
        : undefined,
      filters.description ? ilike(jobsTable.description, `%${filters.description}%`) : undefined,
      filters.createdAt && Array.isArray(filters.createdAt)
        ? between(
            sql`date_trunc('second', ${jobsTable.created_at})`,
            filters.createdAt[0]!.toISOString(),
            filters.createdAt[1]!.toISOString(),
          )
        : undefined,
      filters.createdAt && !Array.isArray(filters.createdAt)
        ? gte(sql`date_trunc('second', ${jobsTable.created_at})`, filters.createdAt.toISOString())
        : undefined,
      filters.startedAt && Array.isArray(filters.startedAt)
        ? between(
            sql`date_trunc('second', ${jobsTable.started_at})`,
            filters.startedAt[0]!.toISOString(),
            filters.startedAt[1]!.toISOString(),
          )
        : undefined,
      filters.startedAt && !Array.isArray(filters.startedAt)
        ? gte(sql`date_trunc('second', ${jobsTable.started_at})`, filters.startedAt.toISOString())
        : undefined,
      filters.finishedAt && Array.isArray(filters.finishedAt)
        ? between(
            sql`date_trunc('second', ${jobsTable.finished_at})`,
            filters.finishedAt[0]!.toISOString(),
            filters.finishedAt[1]!.toISOString(),
          )
        : undefined,
      filters.finishedAt && !Array.isArray(filters.finishedAt)
        ? gte(sql`date_trunc('second', ${jobsTable.finished_at})`, filters.finishedAt.toISOString())
        : undefined,
      filters.updatedAfter
        ? sql`date_trunc('milliseconds', ${jobsTable.updated_at}) > ${filters.updatedAfter.toISOString()}::timestamptz`
        : undefined,
      fuzzySearch && fuzzySearch.length > 0
        ? or(
            ilike(jobsTable.action_name, `%${fuzzySearch}%`),
            ilike(jobsTable.group_key, `%${fuzzySearch}%`),
            ilike(jobsTable.description, `%${fuzzySearch}%`),
            ilike(jobsTable.client_id, `%${fuzzySearch}%`),
            sql`${jobsTable.id}::text ilike ${`%${fuzzySearch}%`}`,
            sql`to_tsvector('english', ${jobsTable.input}::text) @@ plainto_tsquery('english', ${fuzzySearch})`,
            sql`to_tsvector('english', ${jobsTable.output}::text) @@ plainto_tsquery('english', ${fuzzySearch})`,
          )
        : undefined,
      ...(filters.inputFilter && Object.keys(filters.inputFilter).length > 0
        ? this.#buildJsonbWhereConditions(filters.inputFilter, jobsTable.input)
        : []),
      ...(filters.outputFilter && Object.keys(filters.outputFilter).length > 0
        ? this.#buildJsonbWhereConditions(filters.outputFilter, jobsTable.output)
        : []),
    )
  }
  /**
   * Build WHERE clause for archive jobs (same logic as active but for archive table).
   */
  protected _buildArchiveJobsWhereClause(filters: GetJobsOptions['filters']) {
    if (!filters) {
      return undefined
    }

    const archiveTable = this.tables.jobsArchiveTable

    const fuzzySearch = filters.search?.trim()

    return and(
      filters.status
        ? inArray(
            archiveTable.status,
            Array.isArray(filters.status) ? filters.status : [filters.status],
          )
        : undefined,
      filters.actionName
        ? inArray(
            archiveTable.action_name,
            Array.isArray(filters.actionName) ? filters.actionName : [filters.actionName],
          )
        : undefined,
      filters.groupKey && Array.isArray(filters.groupKey)
        ? inArray(archiveTable.group_key, filters.groupKey)
        : undefined,
      filters.groupKey && !Array.isArray(filters.groupKey)
        ? ilike(archiveTable.group_key, `%${filters.groupKey}%`)
        : undefined,
      filters.clientId
        ? inArray(
            archiveTable.client_id,
            Array.isArray(filters.clientId) ? filters.clientId : [filters.clientId],
          )
        : undefined,
      filters.description ? ilike(archiveTable.description, `%${filters.description}%`) : undefined,
      filters.createdAt && Array.isArray(filters.createdAt)
        ? between(
            sql`date_trunc('second', ${archiveTable.created_at})`,
            filters.createdAt[0]!.toISOString(),
            filters.createdAt[1]!.toISOString(),
          )
        : undefined,
      filters.createdAt && !Array.isArray(filters.createdAt)
        ? gte(
            sql`date_trunc('second', ${archiveTable.created_at})`,
            filters.createdAt.toISOString(),
          )
        : undefined,
      filters.startedAt && Array.isArray(filters.startedAt)
        ? between(
            sql`date_trunc('second', ${archiveTable.started_at})`,
            filters.startedAt[0]!.toISOString(),
            filters.startedAt[1]!.toISOString(),
          )
        : undefined,
      filters.startedAt && !Array.isArray(filters.startedAt)
        ? gte(
            sql`date_trunc('second', ${archiveTable.started_at})`,
            filters.startedAt.toISOString(),
          )
        : undefined,
      filters.finishedAt && Array.isArray(filters.finishedAt)
        ? between(
            sql`date_trunc('second', ${archiveTable.finished_at})`,
            filters.finishedAt[0]!.toISOString(),
            filters.finishedAt[1]!.toISOString(),
          )
        : undefined,
      filters.finishedAt && !Array.isArray(filters.finishedAt)
        ? gte(
            sql`date_trunc('second', ${archiveTable.finished_at})`,
            filters.finishedAt.toISOString(),
          )
        : undefined,
      filters.updatedAfter
        ? sql`date_trunc('milliseconds', ${archiveTable.updated_at}) > ${filters.updatedAfter.toISOString()}::timestamptz`
        : undefined,
      fuzzySearch
        ? or(
            ilike(archiveTable.action_name, `%${fuzzySearch}%`),
            ilike(archiveTable.group_key, `%${fuzzySearch}%`),
            ilike(archiveTable.description, `%${fuzzySearch}%`),
            ilike(archiveTable.client_id, `%${fuzzySearch}%`),
            sql`${archiveTable.id}::text ilike ${`%${fuzzySearch}%`}`,
            sql`to_tsvector('english', ${archiveTable.input}::text) @@ plainto_tsquery('english', ${fuzzySearch})`,
            sql`to_tsvector('english', ${archiveTable.output}::text) @@ plainto_tsquery('english', ${fuzzySearch})`,
          )
        : undefined,
      ...(filters.inputFilter && Object.keys(filters.inputFilter).length > 0
        ? this.#buildJsonbWhereConditions(filters.inputFilter, archiveTable.input)
        : []),
      ...(filters.outputFilter && Object.keys(filters.outputFilter).length > 0
        ? this.#buildJsonbWhereConditions(filters.outputFilter, archiveTable.output)
        : []),
    )
  }

  /**
   * Get globally ordered matching jobs, including output but not steps.
   * Only the requested page payload and a separate count return from the database;
   * this does not bound database filtering/sorting work or provide a shared snapshot.
   */
  protected async _getJobs(options?: GetJobsOptions): Promise<GetJobsResult> {
    const page = options?.page ?? 1
    const pageSize = options?.pageSize ?? 10
    const filters = options?.filters ?? {}

    const archiveStatuses = [JOB_STATUS_COMPLETED, JOB_STATUS_FAILED, JOB_STATUS_CANCELLED]
    const statusFilter = filters.status
    const statuses = Array.isArray(statusFilter) ? statusFilter : statusFilter ? [statusFilter] : []
    const queryArchive =
      statuses.length === 0 || statuses.some((s) => (archiveStatuses as string[]).includes(s))

    // Active storage can still hold terminal jobs that an older version stranded after a
    // false time-travel restoration (a false result now rolls back), so query it for every status.
    const activeTable = this.tables.jobsActiveTable
    const archiveTable = this.tables.jobsArchiveTable
    const activeWhere = this._buildJobsWhereClause(filters)
    const archiveWhere = this._buildArchiveJobsWhereClause(filters)
    const selectJobs = (
      table: Schema['jobsActiveTable'] | Schema['jobsArchiveTable'],
      where: SQL | undefined,
    ) =>
      this.db
        .select({
          id: table.id,
          actionName: table.action_name,
          groupKey: table.group_key,
          description: table.description,
          input: table.input,
          output: table.output,
          error: table.error,
          status: table.status,
          timeoutMs: table.timeout_ms,
          expiresAt: table.expires_at,
          startedAt: table.started_at,
          finishedAt: table.finished_at,
          createdAt: table.created_at,
          updatedAt: table.updated_at,
          concurrencyLimit: table.concurrency_limit,
          concurrencyStepLimit: table.concurrency_step_limit,
          clientId: table.client_id,
          durationMs: sql<number | null>`
        CASE WHEN ${table.started_at} IS NOT NULL AND ${table.finished_at} IS NOT NULL
          THEN EXTRACT(EPOCH FROM (${table.finished_at} - ${table.started_at})) * 1000
          ELSE NULL END
      `.as('duration_ms'),
        })
        .from(table)
        .where(where)

    const active = selectJobs(activeTable, activeWhere)
    const matching = (
      queryArchive ? active.unionAll(selectJobs(archiveTable, archiveWhere)) : active
    ).as('matching_jobs')
    const activeIds = this.db.select({ id: activeTable.id }).from(activeTable).where(activeWhere)
    const matchingIds = (
      queryArchive
        ? activeIds.unionAll(
            this.db.select({ id: archiveTable.id }).from(archiveTable).where(archiveWhere),
          )
        : activeIds
    ).as('matching_job_ids')

    // A separate scalar count survives empty pages. This does not add a shared snapshot.
    const [count] = await this.db
      .select({ total: sql<number>`count(*)`.mapWith(Number) })
      .from(matchingIds)
    // No sort, or an empty sort array, uses the default sort (as the server does).
    const sortInput = options?.sort ?? []
    const sorts: JobSort[] = Array.isArray(sortInput) ? [...sortInput] : [sortInput]
    if (sorts.length === 0) sorts.push({ field: 'startedAt', order: 'desc' })
    // Sort keys are the stored columns so the per-table (column, id) indexes can serve them
    // (Merge Append over index scans of jobs_active and jobs_archive):
    // - timestamps sort by their stored (microsecond) precision;
    // - text sorts by byte order (`COLLATE "C"`, Unicode code point order for UTF-8),
    //   independent of the database locale;
    // - duration is computed, so it has no index; its key is the public Number precision.
    // asc places NULLs last and desc first; a btree index scans forward or backward for these.
    const order = sorts.map((sort) => {
      const column = matching[sort.field === 'duration' ? 'durationMs' : sort.field]
      let key = sql`${column}`
      if (sort.field === 'description' || sort.field === 'actionName' || sort.field === 'status') {
        key = sql`${column} COLLATE "C"`
      } else if (sort.field === 'duration') {
        key = sql`${column}::double precision`
      }
      return sql`${key} ${sql.raw(sort.order === 'asc' ? 'ASC NULLS LAST' : 'DESC NULLS FIRST')}`
    })
    // The id tie-break follows the direction of the last sort key, so one (column, id) index
    // serves both directions. The order stays total and deterministic, so pages are stable.
    const tieBreak = (sorts.at(-1)?.order ?? 'asc') === 'asc' ? 'ASC' : 'DESC'
    const jobs = await this.db
      .select()
      .from(matching)
      .orderBy(...order, sql`${matching.id} ${sql.raw(tieBreak)}`)
      .offset((page - 1) * pageSize)
      .limit(pageSize)

    return { jobs, total: count!.total, page, pageSize }
  }

  /**
   * Internal method to get a step by its ID with all information.
   */
  protected async _getJobStepById(stepId: string): Promise<JobStep | null> {
    // Try active table first
    const [activeStep] = await this.db
      .select({
        id: this.tables.jobStepsActiveTable.id,
        jobId: this.tables.jobStepsActiveTable.job_id,
        parentStepId: this.tables.jobStepsActiveTable.parent_step_id,
        parallel: this.tables.jobStepsActiveTable.parallel,
        name: this.tables.jobStepsActiveTable.name,
        output: this.tables.jobStepsActiveTable.output,
        status: this.tables.jobStepsActiveTable.status,
        error: this.tables.jobStepsActiveTable.error,
        startedAt: this.tables.jobStepsActiveTable.started_at,
        finishedAt: this.tables.jobStepsActiveTable.finished_at,
        timeoutMs: this.tables.jobStepsActiveTable.timeout_ms,
        expiresAt: this.tables.jobStepsActiveTable.expires_at,
        retriesLimit: this.tables.jobStepsActiveTable.retries_limit,
        retriesCount: this.tables.jobStepsActiveTable.retries_count,
        delayedMs: this.tables.jobStepsActiveTable.delayed_ms,
        historyFailedAttempts: this.tables.jobStepsActiveTable.history_failed_attempts,
        createdAt: this.tables.jobStepsActiveTable.created_at,
        updatedAt: this.tables.jobStepsActiveTable.updated_at,
      })
      .from(this.tables.jobStepsActiveTable)
      .where(eq(this.tables.jobStepsActiveTable.id, stepId))
      .limit(1)

    if (activeStep) {
      return activeStep
    }

    // Try archive table
    const [archiveStep] = await this.db
      .select({
        id: this.tables.jobStepsArchiveTable.id,
        jobId: this.tables.jobStepsArchiveTable.job_id,
        parentStepId: this.tables.jobStepsArchiveTable.parent_step_id,
        parallel: this.tables.jobStepsArchiveTable.parallel,
        name: this.tables.jobStepsArchiveTable.name,
        output: this.tables.jobStepsArchiveTable.output,
        status: this.tables.jobStepsArchiveTable.status,
        error: this.tables.jobStepsArchiveTable.error,
        startedAt: this.tables.jobStepsArchiveTable.started_at,
        finishedAt: this.tables.jobStepsArchiveTable.finished_at,
        timeoutMs: this.tables.jobStepsArchiveTable.timeout_ms,
        expiresAt: this.tables.jobStepsArchiveTable.expires_at,
        retriesLimit: this.tables.jobStepsArchiveTable.retries_limit,
        retriesCount: this.tables.jobStepsArchiveTable.retries_count,
        delayedMs: this.tables.jobStepsArchiveTable.delayed_ms,
        historyFailedAttempts: this.tables.jobStepsArchiveTable.history_failed_attempts,
        createdAt: this.tables.jobStepsArchiveTable.created_at,
        updatedAt: this.tables.jobStepsArchiveTable.updated_at,
      })
      .from(this.tables.jobStepsArchiveTable)
      .where(eq(this.tables.jobStepsArchiveTable.id, stepId))
      .limit(1)

    return archiveStep ?? null
  }

  /**
   * Internal method to get job status and updatedAt timestamp.
   */
  protected async _getJobStatus(jobId: string): Promise<JobStatusResult | null> {
    // Try active table first
    const activeDb = await this._waitLookupDb('active status lookup')
    const [activeJob] = await activeDb
      .select({
        status: this.tables.jobsActiveTable.status,
        updatedAt: this.tables.jobsActiveTable.updated_at,
      })
      .from(this.tables.jobsActiveTable)
      .where(eq(this.tables.jobsActiveTable.id, jobId))
      .limit(1)

    if (activeJob) {
      return activeJob
    }

    // Try archive table
    const archiveDb = await this._waitLookupDb('archive status lookup')
    const [archiveJob] = await archiveDb
      .select({
        status: this.tables.jobsArchiveTable.status,
        updatedAt: this.tables.jobsArchiveTable.updated_at,
      })
      .from(this.tables.jobsArchiveTable)
      .where(eq(this.tables.jobsArchiveTable.id, jobId))
      .limit(1)

    return archiveJob ?? null
  }

  /**
   * Internal method to get job step status and updatedAt timestamp.
   */
  protected async _getJobStepStatus(stepId: string): Promise<JobStepStatusResult | null> {
    // Try active table first
    const [activeStep] = await this.db
      .select({
        status: this.tables.jobStepsActiveTable.status,
        updatedAt: this.tables.jobStepsActiveTable.updated_at,
      })
      .from(this.tables.jobStepsActiveTable)
      .where(eq(this.tables.jobStepsActiveTable.id, stepId))
      .limit(1)

    if (activeStep) {
      return activeStep
    }

    // Try archive table
    const [archiveStep] = await this.db
      .select({
        status: this.tables.jobStepsArchiveTable.status,
        updatedAt: this.tables.jobStepsArchiveTable.updated_at,
      })
      .from(this.tables.jobStepsArchiveTable)
      .where(eq(this.tables.jobStepsArchiveTable.id, stepId))
      .limit(1)

    return archiveStep ?? null
  }

  /**
   * Internal method to get action statistics including counts and last job created date.
   */
  protected async _getActions(): Promise<GetActionsResult> {
    const schemaName = this.schema
    const result = this._map(
      await this.db.execute<{
        name: string
        last_job_created: Date | null
        active: number
        completed: number
        failed: number
        cancelled: number
      }>(sql`
        WITH combined_jobs AS (
          SELECT action_name, status, created_at
          FROM ${sql.identifier(schemaName)}.jobs_active
          UNION ALL
          SELECT action_name, status, created_at
          FROM ${sql.identifier(schemaName)}.jobs_archive
        )
        SELECT
          action_name AS name,
          MAX(created_at) AS last_job_created,
          COUNT(*) FILTER (WHERE status = ${JOB_STATUS_ACTIVE})::int AS active,
          COUNT(*) FILTER (WHERE status = ${JOB_STATUS_COMPLETED})::int AS completed,
          COUNT(*) FILTER (WHERE status = ${JOB_STATUS_FAILED})::int AS failed,
          COUNT(*) FILTER (WHERE status = ${JOB_STATUS_CANCELLED})::int AS cancelled
        FROM combined_jobs
        GROUP BY action_name
        ORDER BY action_name
      `),
    )

    return {
      actions: (
        result as Array<{
          name: string
          last_job_created: Date | null
          active: number
          completed: number
          failed: number
          cancelled: number
        }>
      ).map((action) => ({
        name: action.name,
        lastJobCreated: action.last_job_created ?? null,
        active: action.active,
        completed: action.completed,
        failed: action.failed,
        cancelled: action.cancelled,
      })),
    }
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  // ============================================================================
  // Private Methods
  // ============================================================================

  /**
   * Build WHERE conditions for JSONB filter using individual property checks.
   * Each property becomes a separate condition using ->> operator and ILIKE for case-insensitive matching.
   * Supports nested properties via dot notation and arrays.
   *
   * Example:
   *   { "email": "tincho@gmail", "address.name": "nicolas", "products": ["chicle"] }
   *   Generates:
   *     input ->> 'email' ILIKE '%tincho@gmail%'
   *     AND input ->> 'address' ->> 'name' ILIKE '%nicolas%'
   *     AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(input -> 'products') AS elem WHERE LOWER(elem) ILIKE LOWER('%chicle%'))
   *
   * @param filter - Flat record with dot-notation keys (e.g., { "email": "test", "address.name": "value", "products": ["chicle"] })
   * @param jsonbColumn - The JSONB column name
   * @returns Array of SQL conditions
   */
  #buildJsonbWhereConditions(filter: Record<string, any>, jsonbColumn: PgColumn): any[] {
    const conditions: any[] = []

    for (const [key, value] of Object.entries(filter)) {
      const parts = key.split('.').filter((p) => p.length > 0)
      if (parts.length === 0) {
        continue
      }

      // Build the JSONB path expression step by step
      // For "address.name": input -> 'address' ->> 'name'  (-> for intermediate, ->> for final)
      // For "email": input ->> 'email'  (->> for single level)
      let jsonbPath = sql`${jsonbColumn}`
      if (parts.length === 1) {
        // Single level: use ->> directly
        jsonbPath = sql`${jsonbPath} ->> ${parts[0]!}`
      } else {
        // Nested: use -> for intermediate steps, ->> for final step
        for (let i = 0; i < parts.length - 1; i++) {
          const part = parts[i]
          if (part) {
            jsonbPath = sql`${jsonbPath} -> ${part}`
          }
        }
        const lastPart = parts[parts.length - 1]
        if (lastPart) {
          jsonbPath = sql`${jsonbPath} ->> ${lastPart}`
        }
      }

      // Handle array values - check if JSONB array contains at least one of the values
      if (Array.isArray(value)) {
        // Build condition: check if any element in the JSONB array matches any value in the filter array
        const arrayValueConditions = value.map((arrayValue) => {
          const arrayValueStr = String(arrayValue)
          // Get the array from JSONB: input -> 'products'
          let arrayPath = sql`${jsonbColumn}`
          for (let i = 0; i < parts.length - 1; i++) {
            const part = parts[i]
            if (part) {
              arrayPath = sql`${arrayPath} -> ${part}`
            }
          }
          const lastPart = parts[parts.length - 1]
          if (lastPart) {
            arrayPath = sql`${arrayPath} -> ${lastPart}`
          }

          // Check if the JSONB array contains the value (case-insensitive for strings)
          if (typeof arrayValue === 'string') {
            return sql`EXISTS (
              SELECT 1
              FROM jsonb_array_elements_text(${arrayPath}) AS elem
              WHERE LOWER(elem) ILIKE LOWER(${`%${arrayValueStr}%`})
            )`
          } else {
            // For non-string values, use exact containment
            // Note: JSON.stringify is safe here because drizzle-orm parameterizes the value.
            // Type the parameter as text: postgres.js would JSON-encode a jsonb-typed string again.
            return sql`${arrayPath} @> ${JSON.stringify([arrayValue])}::text::jsonb`
          }
        })

        // Combine array conditions with OR (at least one must match)
        if (arrayValueConditions.length > 0) {
          conditions.push(
            arrayValueConditions.reduce((acc, condition, idx) =>
              idx === 0 ? condition : sql`${acc} OR ${condition}`,
            ),
          )
        }
      } else if (typeof value === 'string') {
        // String values: use ILIKE for case-insensitive partial matching
        conditions.push(sql`COALESCE(${jsonbPath}, '') ILIKE ${`%${value}%`}`)
      } else {
        // Non-string, non-array values: use exact match
        // Convert JSONB value to text for comparison
        conditions.push(sql`${jsonbPath}::text = ${String(value)}`)
      }
    }

    return conditions
  }

  // ============================================================================
  // Protected Methods
  // ============================================================================

  /**
   * Send a PostgreSQL notification.
   *
   * @param event - The event name
   * @param data - The data to send
   * @returns Promise resolving to `void`
   */
  protected async _notify(_event: string, _data: any): Promise<void> {
    // do nothing
  }

  /**
   * Listen for PostgreSQL notifications.
   *
   * @param event - The event name to listen for
   * @param callback - Callback function to handle notifications
   * @returns Promise resolving to an object with an `unlisten` function
   */
  protected async _listen(
    _event: string,
    _callback: (payload: string) => void,
  ): Promise<{ unlisten: () => void }> {
    // do nothing
    return {
      unlisten: () => {
        // do nothing
      },
    }
  }

  /**
   * Map database query results to the expected format.
   * Can be overridden by subclasses to handle different result formats.
   *
   * @param result - The raw database query result
   * @returns The mapped result
   */
  protected _map(result: any) {
    return result
  }

  // ============================================================================
  // Archive Methods (Stub implementations - to be filled in)
  // ============================================================================
  // Archive Methods
  // ============================================================================

  /**
   * Parse olderThan option into a Date threshold.
   * Supports: string (e.g. "7d", "1h"), Date, or number (timestamp ms).
   */
  private _parseOlderThan(olderThan: string | Date | number): Date {
    if (olderThan instanceof Date) {
      return olderThan
    }

    if (typeof olderThan === 'number') {
      return new Date(olderThan)
    }

    // Parse duration string like "7d", "1h", "30m", "10s", "500ms"
    const match = olderThan.match(/^(\d+)\s*(ms|d|h|m|s)$/i)
    if (!match) {
      throw new Error(
        `Invalid olderThan format: ${olderThan}. Expected: "7d", "1h", "30m", "10s", "500ms", Date, or number`,
      )
    }

    const value = parseInt(match[1]!, 10)
    const unit = match[2]!.toLowerCase()
    const now = Date.now()

    const multipliers: Record<string, number> = {
      d: 24 * 60 * 60 * 1000,
      h: 60 * 60 * 1000,
      m: 60 * 1000,
      s: 1000,
      ms: 1,
    }

    const ms = value * (multipliers[unit] ?? 0)
    return new Date(now - ms)
  }

  protected async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
    const threshold = this._parseOlderThan(options.olderThan)
    const batchSize = options.batchSize ?? 1000
    const maxBatches = options.maxBatches ?? 100
    const schemaName = this.schema

    let totalDeleted = 0

    for (let batch = 0; batch < maxBatches; batch++) {
      const result = this._map(
        await this.db.execute<{ id: string }>(sql`
          WITH ids_to_delete AS (
            SELECT id FROM ${sql.identifier(schemaName)}.jobs_archive
            WHERE finished_at < ${threshold.toISOString()}
            LIMIT ${batchSize}
          )
          DELETE FROM ${sql.identifier(schemaName)}.jobs_archive j
          USING ids_to_delete d
          WHERE j.id = d.id
          RETURNING j.id
        `),
      )

      if (!result || result.length === 0) {
        break
      }

      totalDeleted += result.length
    }

    return totalDeleted
  }

  protected async _truncateArchive(): Promise<void> {
    const schemaName = this.schema
    await this.db.execute(sql`TRUNCATE TABLE ${sql.identifier(schemaName)}.jobs_archive CASCADE`)
  }

  protected async _getArchiveStats(): Promise<ArchiveStats> {
    const schemaName = this.schema

    const [jobsResult, stepsResult, oldestResult] = await Promise.all([
      this.db
        .execute<{ count: number }>(sql`
        SELECT COUNT(*)::int as count FROM ${sql.identifier(schemaName)}.jobs_archive
      `)
        .then((r) => this._map(r)),
      this.db
        .execute<{ count: number }>(sql`
        SELECT COUNT(*)::int as count FROM ${sql.identifier(schemaName)}.job_steps_archive
      `)
        .then((r) => this._map(r)),
      this.db
        .execute<{ finished_at: Date | null }>(sql`
        SELECT finished_at FROM ${sql.identifier(schemaName)}.jobs_archive
        ORDER BY finished_at ASC
        LIMIT 1
      `)
        .then((r) => this._map(r)),
    ])

    const oldestDate = oldestResult[0]?.finished_at ? new Date(oldestResult[0].finished_at) : null

    return {
      jobsCount: Number(jobsResult[0]?.count ?? 0),
      stepsCount: Number(stepsResult[0]?.count ?? 0),
      oldestJobDate: oldestDate,
      totalSizeBytes: null,
      lastPrunedAt: this.lastPrunedAt,
    }
  }
}

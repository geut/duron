import postgres, { type Options, type ReservedSql, type Sql } from 'postgres'

import type { Lifecycle } from '../../lifecycle.js'

// postgres.js connection-loss codes and PostgreSQL admin/crash shutdown SQLSTATEs.
const CONNECTION_LOSS = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
  'ECONNRESET',
  'EPIPE',
  '57P01',
  '57P02',
  '57P03',
])

function isConnectionLoss(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && CONNECTION_LOSS.has(code)
}

/** One opt-in lock-only backend. DELETEs continue on the adapter's query pool. */
export class PostgresPruneLock {
  // Internal transport ownership; this helper is not a package entrypoint.
  readonly client: Sql
  readonly #obligation: ReturnType<Lifecycle['obligation']>
  readonly #returnObligation: ReturnType<Lifecycle['obligation']>
  #resolveClosed!: () => void
  #closed = this.#observeNativeClose()
  #session: ReservedSql | undefined
  #setup: Promise<boolean> | undefined
  #close: Promise<void> | undefined
  #pid: number | undefined
  #bootstrapPending = false
  #bootstrapSucceeded = false
  #uncertain = false
  #closing = false
  #physicallyClosed = false
  #endSettled = false
  #lock: 'none' | 'held' | 'unknown' = 'none'
  #established = false
  #lostAfterEstablished = false
  #bootstrapFailed = false

  constructor(
    connection: Options<any> | string,
    readonly lifecycle: Lifecycle,
    readonly retire: (error: unknown) => void,
    /** Replaces a lost session's lock: a failed bootstrap may be retried on a later tick. */
    readonly replacement = false,
  ) {
    const options: Options<any> = {
      ...(typeof connection === 'string' ? {} : connection),
      max: 1,
      idle_timeout: 0,
      max_lifetime: null,
      onnotice: () => undefined,
      onclose: () => {
        // Setup may permit another attempt, but do not discard the native close
        // observation if the pending bootstrap subsequently rejects instead.
        this.#physicallyClosed = true
        this.#resolveClosed()
        if (!this.#closing && this.#bootstrapPending && !this.#bootstrapSucceeded) return
        this.#confirmClosed()
        if (this.#closing) return
        this.#uncertain = true
        // The server ended a session that was working: its advisory lock is released with it.
        this.#lostAfterEstablished = this.#established
        this.retire(new Error('Scheduled prune coordination session was lost'))
      },
    }
    this.client = typeof connection === 'string' ? postgres(connection, options) : postgres(options)
    this.#returnObligation = lifecycle.obligation(
      'scheduled prune lock release and reservation return',
      'database cleanup',
      () => this.#returnReservation(),
      () => !this.#closing && (!this.#uncertain || this.#physicallyClosed),
    )
    this.#obligation = lifecycle.obligation('scheduled prune lock client', 'owned close', () =>
      this.close(),
    )
  }

  #observeNativeClose(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.#resolveClosed = resolve
    })
  }

  async #establish(): Promise<boolean> {
    this.#bootstrapPending = true
    try {
      const rows = await this.client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
      this.#bootstrapSucceeded = true
      if (!this.#closing) {
        // A successful permitted setup attempt supersedes an earlier setup close,
        // but a late reply after owned close must not erase its positive evidence.
        this.#physicallyClosed = false
        this.#closed = this.#observeNativeClose()
      }
      if (rows.length !== 1 || typeof rows[0]?.pid !== 'number') {
        throw new Error('Malformed scheduled prune bootstrap identity')
      }
      this.#pid = rows[0].pid
      // No await between bootstrap success and reserve: the exclusive client's
      // ready connection must not become a new connection-establishment attempt.
      if (!this.lifecycle.accepting || this.#uncertain || this.#closing) return false
      this.#session = await this.client.reserve()
      if (!this.lifecycle.accepting || this.#uncertain || this.#closing) return false
      const identity = await this.#session<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
      if (identity.length !== 1 || identity[0]?.pid !== this.#pid) {
        throw new Error('Scheduled prune reservation changed backend identity')
      }
      this.#established = true
      return true
    } catch (error) {
      // A failed transition cannot establish safe reservation ownership, even
      // when the transport is still alive and its observed PID is malformed.
      this.#uncertain = true
      if (!this.#established) this.#bootstrapFailed = true
      throw error
    } finally {
      this.#bootstrapPending = false
    }
  }

  /** An established session whose statement failed because the connection was lost. */
  #noteLoss<T>(statement: Promise<T>): Promise<T> {
    return statement.catch((error: unknown) => {
      if (this.#established && isConnectionLoss(error)) this.#lostAfterEstablished = true
      throw error
    })
  }

  async acquire(): Promise<boolean> {
    this.#setup ??= this.#establish()
    if (!(await this.#setup) || !this.lifecycle.accepting || this.#uncertain || this.#closing) {
      return false
    }
    this.lifecycle.assertContinuation()
    this.#lock = 'unknown'
    const rows = await this.#noteLoss(this.#session!<{ pid: number; acquired: boolean }[]>`
      SELECT pg_backend_pid() AS pid, pg_try_advisory_lock(42) AS acquired
    `)
    if (rows.length !== 1 || rows[0]?.pid !== this.#pid || typeof rows[0]?.acquired !== 'boolean') {
      throw new Error('Malformed scheduled prune acquisition or changed backend')
    }
    this.#lock = rows[0]!.acquired ? 'held' : 'none'
    return rows[0]!.acquired
  }

  async release(): Promise<void> {
    if (this.#uncertain || this.#closing) return
    this.lifecycle.assertContinuation()
    this.#lock = 'unknown'
    const rows = await this.#noteLoss(this.#session!<{ pid: number; released: boolean }[]>`
      SELECT pg_backend_pid() AS pid, pg_advisory_unlock(42) AS released
    `)
    if (rows.length !== 1 || rows[0]?.pid !== this.#pid || rows[0]?.released !== true) {
      throw new Error('False or malformed scheduled prune unlock or changed backend')
    }
    this.#lock = 'none'
  }

  /**
   * True when an established reserved session was lost (server restart, idle timeout,
   * terminated backend): observed as the session closing on its own, or as a statement of
   * the session failing with a connection-loss error. Once this client's close is
   * confirmed, a new lock may replace it.
   * Bootstrap failures and uncertain or malformed coordination results never qualify.
   */
  get lostAfterEstablished(): boolean {
    return this.#lostAfterEstablished
  }

  /**
   * True when this replacement lock failed its bootstrap (the server was not reachable yet,
   * for example during a failover). It never held key 42, so once its close is confirmed a
   * later tick may try another replacement.
   */
  get replacementBootstrapFailed(): boolean {
    return this.replacement && this.#bootstrapFailed
  }

  /**
   * After a confirmed close: remove this lock's discharged lifecycle obligations, so the
   * lifecycle no longer retains this replaced lock or its postgres.js client.
   */
  dispose(): void {
    this.lifecycle.dispose(this.#obligation)
    this.lifecycle.dispose(this.#returnObligation)
  }

  faultClose(): Promise<void> {
    return this.#obligation.observeEarlyClose()
  }

  async #returnReservation(): Promise<void> {
    // Setup may settle after the drain observer. It stays observed and cannot
    // allocate a reservation after the stop gate; do not mark a pending result safe.
    await this.#setup?.catch(() => undefined)
    // A natively closed session has no reusable reservation to return. Its
    // driver's close operation remains a separate obligation and error source.
    if (!this.#session || this.#physicallyClosed) return
    if (this.#uncertain || this.#closing || !this.lifecycle.drained) {
      throw new Error('Scheduled prune reservation cannot be safely returned')
    }
    if (this.#lock === 'held') await this.release()
    if (this.#lock !== 'none') {
      throw new Error('Scheduled prune lock release remains uncertain')
    }
    try {
      await this.#session.release()
    } catch (error) {
      this.#uncertain = true
      throw error
    }
  }

  /**
   * postgres.js 4 creates a connection (and calls `onclose`) only after startup reaches ready;
   * a failed startup destroys its socket before leaving `opening`. After `end()`, zero open and
   * zero opening connections is native evidence that no socket remains. `end()` can resolve
   * after its timeout while a destroyed startup attempt is still leaving `opening`, so wait for
   * zero rather than sampling once. Drivers without `stats` (3.x) rely on `onclose` alone.
   */
  #driverDrained(): Promise<void> {
    const client = this.client as { stats?: { connections: number; opening: number } }
    if (client.stats === undefined) return new Promise<void>(() => undefined)
    return new Promise<void>((resolve) => {
      const check = () => {
        if (this.#physicallyClosed) return resolve()
        const stats = client.stats!
        if (stats.connections === 0 && stats.opening === 0) {
          this.#physicallyClosed = true
          this.#resolveClosed()
          return resolve()
        }
        // Bounded by the driver's connect_timeout for any pending startup attempt.
        setTimeout(check, 10).unref()
      }
      check()
    })
  }

  #confirmClosed(): void {
    if (!this.#physicallyClosed || !this.#endSettled) return
    this.#obligation.done = true
    this.#returnObligation.done = true
  }

  close(): Promise<void> {
    this.#close ??= Promise.resolve().then(async () => {
      this.#closing = true
      // Independent of the database-cleanup return obligation: even its rejected
      // or still-pending acknowledgment cannot consume the owned-close opportunity.
      try {
        await this.client.end({ timeout: 5 })
        if (!this.#physicallyClosed) await Promise.race([this.#closed, this.#driverDrained()])
        this.#obligation.done = true
      } finally {
        this.#endSettled = true
        // A rejected reply remains this attempt's error; actual socket closure
        // can nevertheless discharge resources for a later stop caller.
        this.#confirmClosed()
      }
    })
    return this.#close
  }
}

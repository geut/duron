import postgres, { type Options, type ReservedSql, type Sql } from 'postgres'

import { driverEndTimeout, type Lifecycle } from '../../lifecycle.js'

import { pruneLockKeyText } from './prune-key.js'

/**
 * Errors of a statement on an established session that this lock lost: its server session
 * ended, or its socket failed. When the server ends the session, it releases the session's
 * advisory lock. After a socket failure, a half-open backend can keep the lock (the prune key) until
 * the server reaps it; until then the replacement lock simply does not acquire it, so no
 * pass runs twice.
 * - `CONNECTION_CLOSED`: postgres.js, the socket closed under a pending statement;
 * - `ECONNRESET`, `EPIPE`, `ETIMEDOUT`: the socket failed (reset, broken, keepalive timeout);
 * - `57P01` admin shutdown (also `pg_terminate_backend`), `57P02` crash shutdown,
 *   `57P05` `idle_session_timeout`: the server ended the session.
 * Not included: `CONNECTION_DESTROYED` and `CONNECTION_ENDED` come only from this lock's own
 * `end()`, during a stop (its drain timeout remains an error); `57P03` (the server is starting
 * up) rejects only a new connection, never a statement of an established session.
 */
const CONNECTION_LOSS = new Set([
  'CONNECTION_CLOSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  '57P01',
  '57P02',
  '57P05',
])

/**
 * Errors of a replacement lock that could not open its session, or whose new session was lost
 * during the bootstrap, while the server was unreachable, restarting or failing over:
 * - postgres.js: `CONNECTION_CLOSED`, `CONNECT_TIMEOUT`, and `CONNECTION_DESTROYED` (also a
 *   server that does not match `target_session_attrs`, such as a standby before promotion);
 * - sockets: refused, reset, broken, timed out, unreachable, temporary DNS failure;
 * - SQLSTATE class `08` (connection exception), `57P01`/`57P02`/`57P05` (the server ended the
 *   session), `57P03` (the server is starting up).
 * Other faults (rejected credentials `28P01`, an unknown database, configuration) are retried
 * too, because credentials can be rotated back, but each attempt is reported as an error.
 */
const STARTUP_FAULT = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  '57P01',
  '57P02',
  '57P03',
  '57P05',
])

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

function isConnectionLoss(error: unknown): boolean {
  const code = errorCode(error)
  return code !== undefined && CONNECTION_LOSS.has(code)
}

function isStartupFault(error: unknown): boolean {
  const code = errorCode(error)
  return code !== undefined && (STARTUP_FAULT.has(code) || /^08[0-9A-Z]{3}$/.test(code))
}

/** A bootstrap result that does not prove which backend would own the prune key. */
class SingleOwnerFault extends Error {}

/**
 * Why the bootstrap failed: `startup` (connection or server startup fault), `fault` (another
 * fault, such as rejected credentials) or `single-owner` (identity not proven).
 */
type BootstrapFault = 'startup' | 'fault' | 'single-owner'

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
  /**
   * The setup of the reserved session: `idle` before it, `bootstrapping` until the bootstrap
   * identity query replied, `reserving` until the reserved session proved the same backend,
   * then `established`; `ended` when the setup ended without establishing it.
   */
  #phase: 'idle' | 'bootstrapping' | 'reserving' | 'established' | 'ended' = 'idle'
  #uncertain = false
  #closing = false
  #physicallyClosed = false
  #endSettled = false
  #lock: 'none' | 'held' | 'unknown' = 'none'
  #lostAfterEstablished = false
  #bootstrapFault: BootstrapFault | undefined

  constructor(
    connection: Options<any> | string,
    readonly lifecycle: Lifecycle,
    readonly retire: (error: unknown) => void,
    /** Replaces a lost session's lock: a failed bootstrap may be retried on a later tick. */
    readonly replacement = false,
    /** The key text of the advisory lock (see {@link pruneLockKeyText}). */
    readonly key = pruneLockKeyText('duron'),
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
        if (!this.#closing && this.#phase === 'bootstrapping') return
        this.#confirmClosed()
        if (this.#closing) return
        this.#uncertain = true
        // The server ended a session that was working: its advisory lock is released with it.
        this.#lostAfterEstablished = this.#phase === 'established'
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
    this.#phase = 'bootstrapping'
    try {
      const rows = await this.client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
      this.#phase = 'reserving'
      if (!this.#closing) {
        // A successful permitted setup attempt supersedes an earlier setup close,
        // but a late reply after owned close must not erase its positive evidence.
        this.#physicallyClosed = false
        this.#closed = this.#observeNativeClose()
      }
      if (rows.length !== 1 || typeof rows[0]?.pid !== 'number') {
        throw new SingleOwnerFault('Malformed scheduled prune bootstrap identity')
      }
      this.#pid = rows[0].pid
      // No await between bootstrap success and reserve: the exclusive client's
      // ready connection must not become a new connection-establishment attempt.
      if (!this.lifecycle.accepting || this.#uncertain || this.#closing) return false
      this.#session = await this.client.reserve()
      if (this.#uncertain && this.lifecycle.accepting) {
        // The bootstrap session closed while reserve() was pending: its onclose retired this
        // lock, whose fault close has started. A connection loss before the lock was requested.
        this.#bootstrapFault = 'startup'
        this.#abandonLostBootstrapReservation()
        return false
      }
      if (!this.lifecycle.accepting || this.#uncertain || this.#closing) return false
      const identity = await this.#session<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
      if (identity.length !== 1 || identity[0]?.pid !== this.#pid) {
        throw new SingleOwnerFault('Scheduled prune reservation changed backend identity')
      }
      this.#phase = 'established'
      return true
    } catch (error) {
      // A failed transition cannot establish safe reservation ownership, even
      // when the transport is still alive and its observed PID is malformed.
      this.#uncertain = true
      if (this.#phase !== 'established') {
        this.#bootstrapFault ??=
          error instanceof SingleOwnerFault
            ? 'single-owner'
            : isStartupFault(error)
              ? 'startup'
              : 'fault'
      }
      throw error
    } finally {
      if (this.#phase !== 'established') this.#phase = 'ended'
    }
  }

  /**
   * The bootstrap session closed while reserve() was pending. postgres.js then opened a new
   * connection for the pending reservation (or granted the closing one). That reservation never
   * ran a statement and never requested the prune key, and this lock never uses its client again
   * (`#uncertain` is set and the setup is not repeated). Give the connection back so that the
   * fault close's `end()` closes it at once: a reserved connection would stay open until the
   * end timeout destroys it, and the close would fail its budget (`shutdownTimeout`, 5 s by
   * default; the end timeout is 80% of that budget, see `driverEndTimeout`). The client is
   * ending, so postgres.js does not lease the connection again.
   * `#physicallyClosed` stays true from the bootstrap session's close, although a new
   * connection can be open here. The close is still confirmed only after that connection
   * closed: postgres.js 4 (the supported peer) resolves `end()` only when it has no connection
   * left, also after its timeout destroys them, and `close()` awaits `end()` first.
   */
  #abandonLostBootstrapReservation(): void {
    const session = this.#session
    if (!session) return
    this.#session = undefined
    try {
      session.release()
    } catch {
      // The connection is closed already; the client's end() remains the cleanup.
    }
  }

  /** An established session whose statement failed because the connection was lost. */
  #noteLoss<T>(statement: Promise<T>): Promise<T> {
    return statement.catch((error: unknown) => {
      if (this.#phase === 'established' && isConnectionLoss(error)) {
        this.#lostAfterEstablished = true
      }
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
      SELECT pg_backend_pid() AS pid, pg_try_advisory_lock(hashtextextended(${this.key}, 0)) AS acquired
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
      SELECT pg_backend_pid() AS pid, pg_advisory_unlock(hashtextextended(${this.key}, 0)) AS released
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
   * How this lock may be replaced after its retirement, once its close is confirmed (see
   * `PruneLockReplacement`):
   * - `lost`: its established session was lost;
   * - `unreachable`: this replacement lock failed its bootstrap with a connection or server
   *   startup fault (for example during a failover);
   * - `failed`: this replacement lock failed its bootstrap with another fault (rejected
   *   credentials, configuration).
   * A failed replacement never requested the prune key, so another attempt keeps a single owner.
   * A bootstrap failure of the first lock, and a bootstrap result that does not prove the
   * backend identity, give `none`.
   */
  get replacementKind(): 'none' | 'lost' | 'unreachable' | 'failed' {
    if (this.#lostAfterEstablished) return 'lost'
    if (!this.replacement || this.#bootstrapFault === undefined) return 'none'
    if (this.#bootstrapFault === 'single-owner') return 'none'
    return this.#bootstrapFault === 'startup' ? 'unreachable' : 'failed'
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
        await this.client.end({ timeout: driverEndTimeout(this.lifecycle) })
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

import { AsyncLocalStorage } from 'node:async_hooks'

type Phase = 'startup settlement' | 'admitted-work drain' | 'database cleanup' | 'owned close'
type Context = {
  lifecycle: Lifecycle
  kind: 'startup' | 'operation' | 'cleanup'
  active: boolean
  /** The enclosing context of this lifecycle when this run was admitted. */
  parent?: Context
  /** A raw handler or step callback run: user code that can await `stop()`. */
  userCode?: boolean
  promise?: Promise<unknown>
}
const context = new AsyncLocalStorage<Context>()
const lifecycles = new WeakMap<object, Lifecycle>()

// Internal only: Client, Adapter and execution managers share the adapter's ledger.
export function lifecycleFor(adapter: object): Lifecycle {
  let lifecycle = lifecycles.get(adapter)
  if (!lifecycle) {
    lifecycle = new Lifecycle()
    lifecycles.set(adapter, lifecycle)
  }
  return lifecycle
}

/** The refusals of the stop gate: lifecycle and adapter admission, and SQL continuation. */
const STOP_GATE_MESSAGES = {
  'not accepting': 'Lifecycle is not accepting work',
  drained: 'Lifecycle ordinary work has drained',
  'sql unavailable': 'Lifecycle SQL resources are unavailable',
  'adapter not accepting': 'Adapter is not accepting work',
} as const

export type StopGate = keyof typeof STOP_GATE_MESSAGES

/**
 * The brand of a {@link StopGateError}. A registered symbol, so `isStopFailure` and
 * `instanceof StopGateError` also recognize the error of another loaded copy of duron (for
 * example `dist` and `src`, or a duplicate install).
 */
const STOP_GATE_BRAND = Symbol.for('duron.stopGate')

function hasStopGateBrand(value: unknown): boolean {
  return (
    value instanceof Error && (value as { [STOP_GATE_BRAND]?: unknown })[STOP_GATE_BRAND] === true
  )
}

/**
 * Internal: a refusal of the stop gate (work or SQL refused because stop began or drained).
 * `isStopFailure` recognizes it by its brand, not by its message.
 *
 * `new StopGateError(gate)` returns a plain `Error` (prototype `Error.prototype`, `name`
 * `Error`, stack from the caller) with the gate message, so logs and serialized errors keep
 * the shape they had before the brand: pino logs `type: 'Error'`. The brand and `gate` are
 * non-enumerable own fields, so a serialized error has no extra fields. `instanceof
 * StopGateError` checks the brand, so it also matches the error of another loaded copy of
 * duron.
 */
export type StopGateError = Error & { readonly gate: StopGate }

/** See {@link StopGateError}: the constructor returns the branded plain `Error`. */

class PlainStopGateError {
  constructor(gate: StopGate) {
    const error = new Error(STOP_GATE_MESSAGES[gate])
    Error.captureStackTrace(error, PlainStopGateError)
    Object.defineProperties(error, {
      gate: { value: gate },
      [STOP_GATE_BRAND]: { value: true },
    })
    return error
  }

  static [Symbol.hasInstance](value: unknown): value is StopGateError {
    return hasStopGateBrand(value)
  }
}

export const StopGateError = PlainStopGateError as unknown as {
  new (gate: StopGate): StopGateError
  [Symbol.hasInstance](value: unknown): value is StopGateError
}

/**
 * Internal: true when `error`, or one of its causes, is a failure that stopping causes or
 * explains: a stop-gate refusal ({@link StopGateError}), or a claim serialization failure
 * (SQLSTATE 40001) that is no longer retried once stop began. Callers log these at debug level
 * after stop began; every other error keeps its error level.
 */
export function isStopFailure(error: unknown): boolean {
  const seen = new Set<unknown>()
  let cause = error
  while (cause instanceof Error && !seen.has(cause)) {
    seen.add(cause)
    if (hasStopGateBrand(cause)) return true
    if ('code' in cause && cause.code === '40001') return true
    cause = cause.cause
  }
  return false
}

// Local deferred instead of Promise.withResolvers, which needs Node.js 22.
function signal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Default budget of each shutdown phase (Client option `shutdownTimeout`). */
export const DEFAULT_SHUTDOWN_TIMEOUT = 5_000

/**
 * The `timeout` (seconds) of a postgres.js `end()` in the owned close: at most 5 s, and 80% of
 * the close's budget, so that `end()` forces busy connections closed before the budget expires
 * (also at the default 5 s budget, where 5 s would fire at the deadline itself).
 */
export function driverEndTimeout(lifecycle: Lifecycle): number {
  return Math.min(5, (lifecycle.shutdownTimeout / 1000) * 0.8)
}

// A deadline bounds observation, not execution. The losing promise remains observed.
class ShutdownBudget {
  readonly #deadline: number

  constructor(
    readonly phase: Phase,
    readonly timeout: number,
  ) {
    this.#deadline = performance.now() + timeout
  }

  async observe<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `Incomplete shutdown: ${this.phase} exceeded the shutdown timeout (${this.timeout} ms)`,
                ),
              ),
            Math.max(0, this.#deadline - performance.now()),
          )
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

export function throwLifecycleErrors(errors: unknown[], message: string): void {
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, message)
}

// Completion is separate from the errors observed by a particular stop attempt.
class CleanupObligation {
  done = false
  pending: Promise<void> | null = null
  failure: { error: unknown } | null = null
  #earlyCloseBudget: ShutdownBudget | null = null

  get closingIndependently(): boolean {
    return this.#earlyCloseBudget !== null
  }

  // An isolated resource can close before global shutdown. The raw attempt stays
  // in this same ledger; a later stop observes its original deadline, not a new one.
  observeEarlyClose(): Promise<void> {
    this.#earlyCloseBudget ??= new ShutdownBudget(this.phase, this.timeout())
    return this.observe()
  }

  observe(): Promise<void> {
    const work = this.attempt()
    return this.#earlyCloseBudget && !this.done ? this.#earlyCloseBudget.observe(work) : work
  }

  constructor(
    readonly name: string,
    readonly phase: 'database cleanup' | 'owned close',
    readonly execute: () => Promise<void>,
    readonly usable: () => boolean,
    readonly timeout: () => number,
  ) {}

  attempt(): Promise<void> {
    if (this.done) return Promise.resolve()
    if (this.pending) return this.pending
    if (!this.usable()) {
      return Promise.reject(this.failure?.error ?? new Error(`Unresolved cleanup: ${this.name}`))
    }
    this.pending = Promise.resolve()
      .then(this.execute)
      .then(
        () => {
          this.done = true
        },
        (error: unknown) => {
          this.failure = { error }
          this.pending = null
          throw error
        },
      )
    return this.pending
  }
}

type LifecycleFailure = { error: unknown; phase: Phase; obligation?: string }
type StopAttempt = {
  promise: Promise<boolean>
  failures: readonly LifecycleFailure[]
  failure?: { error: unknown }
}
type Start = {
  raw: Promise<boolean>
  outcome: Promise<boolean>
  started: boolean
  // null means automatic cleanup is awaiting public stop override dispatch.
  cleanupAttempt?: StopAttempt | null
}

function failureContext(failures: readonly LifecycleFailure[], offset = 0): string {
  return failures
    .map(
      (failure, index) =>
        `[${index + offset}] ${failure.phase}${failure.obligation ? ` (${failure.obligation})` : ''}`,
    )
    .join('; ')
}

/**
 * Internal integration contract for Client, Adapter and their existing managers.
 * This module is not a public configuration or resource-management API.
 *
 * - Obtain the same ledger with lifecycleFor(adapter); never create nested budgets.
 * - start(owner, work, cleanup) tracks actual initialization separately from the
 *   caller's cleanup-aware outcome. Keep calls through public lifecycle overrides.
 * - run(work) admits and observes the ENTIRE operation/callback promise. Pass raw
 *   user-handler work separately when an abort race can settle its observer first.
 *   Active operation contexts permit nested finalization during the drain window.
 * - onQuiesce hooks synchronously remove timers/listeners, settle waits and request
 *   cancellation. Their asynchronous cancellation work is included in the drain.
 * - accepting controls new scheduling/handler admission; assertContinuation gates
 *   subsequent SQL issuance. Neither gate cancels already-issued SQL or user code.
 * - obligation tracks a specific cleanup promise, its positive completion and its
 *   last failure. Join pending work; retry only when usable permits it. Mark done
 *   from independent positive release evidence, not from a timeout or mere attempt.
 *
 * New notification/prune/wait/claim/worker mechanisms must integrate their actual
 * promises and resources here, with their own native regression evidence. Do not
 * add independent shutdown loops, timers or a speculative future-resource layer.
 * Built-in SQL statement/transaction guards live in the SQL adapters; their pinned
 * Drizzle no-cache issuance seam must be revalidated when those dependencies change.
 */
export class Lifecycle {
  #terminal = false
  #ordinaryOpen = true
  #drained = false
  #starts = new Map<object, Start>()
  #startupWork = new Set<Promise<unknown>>()
  #work = new Set<Promise<unknown>>()
  #quiesce = new Set<() => void | Promise<void>>()
  #quiesceFailures: unknown[] = []
  /** Runs the admitted-work drain no longer waits for (see excludeCallerFromDrain). */
  #drainExcluded = new Set<Promise<unknown>>()
  #drainExclusionChanged = signal()
  #obligations = new Set<CleanupObligation>()
  #stopping: StopAttempt | null = null
  #lastStop: StopAttempt | null = null
  #phase: Phase | null = null
  #timeout = DEFAULT_SHUTDOWN_TIMEOUT

  /** The budget of each shutdown phase, in ms (the Client's `shutdownTimeout`). */
  get shutdownTimeout(): number {
    return this.#timeout
  }
  /** Read when a phase begins: a phase already running keeps its deadline. */
  set shutdownTimeout(timeout: number) {
    this.#timeout = timeout
  }

  get accepting(): boolean {
    return !this.#terminal
  }
  get ordinaryOpen(): boolean {
    return this.#ordinaryOpen
  }
  get drained(): boolean {
    return this.#drained
  }
  get closing(): boolean {
    for (const task of this.#obligations) {
      if (task.phase === 'owned close' && task.pending && !task.done && !task.closingIndependently)
        return true
    }
    return false
  }
  isStarted(owner: object): boolean {
    return this.#starts.get(owner)?.started ?? false
  }

  onQuiesce(callback: () => void | Promise<void>): void {
    this.#quiesce.add(callback)
  }

  /**
   * Forget a discharged obligation (its resource is confirmed released), so a replaced
   * resource is not retained. An obligation that is not done stays registered.
   */
  dispose(obligation: CleanupObligation): boolean {
    if (!obligation.done) return false
    return this.#obligations.delete(obligation)
  }

  /** Diagnostic: the number of registered cleanup obligations (internal; tests). */
  get obligationCount(): number {
    return this.#obligations.size
  }

  obligation(
    name: string,
    phase: 'database cleanup' | 'owned close',
    execute: () => Promise<void>,
    usable: () => boolean = () => true,
  ): CleanupObligation {
    const obligation = new CleanupObligation(name, phase, execute, usable, () => this.#timeout)
    this.#obligations.add(obligation)
    return obligation
  }

  start(
    owner: object,
    work: () => Promise<boolean | void>,
    cleanup: () => Promise<boolean>,
  ): Promise<boolean> {
    if (this.#terminal) return Promise.resolve(false)
    let start = this.#starts.get(owner)
    if (!start) {
      const raw = this.#inContext('startup', async () => {
        if (!this.accepting) return false
        return (await work()) !== false && this.accepting
      })
      this.#observe(raw, this.#startupWork)
      const record: Start = { raw, outcome: Promise.resolve(false), started: false }
      record.outcome = (async () => {
        let started: boolean
        try {
          started = await raw
        } catch (error) {
          record.cleanupAttempt = this.#lastStop
          try {
            await (record.cleanupAttempt?.promise ?? cleanup())
          } catch (cleanupError) {
            const attempt = record.cleanupAttempt
            const report =
              attempt?.failure && Object.is(attempt.failure.error, cleanupError)
                ? attempt.failures
                : undefined
            const failures = report?.length
              ? report.map((failure) => failure.error)
              : [cleanupError]
            const detail = report?.length
              ? failureContext(report, 1)
              : '[1] public cleanup override'
            throwLifecycleErrors(
              [error, ...failures],
              `Startup and lifecycle cleanup failed: [0] startup; ${detail}`,
            )
          } finally {
            delete record.cleanupAttempt
          }
          throw error
        }
        if (!this.accepting) {
          await (this.#lastStop?.promise ?? cleanup())
          return false
        }
        record.started = started
        return started
      })()
      // Nested startup dispatch observes raw work, avoiding start -> stop -> start waits.
      // Its caller-facing outcome still performs and observes automatic cleanup.
      void record.outcome.catch(() => undefined)
      this.#starts.set(owner, record)
      start = record
    }
    const caller = context.getStore()
    return caller?.lifecycle === this && caller.active ? start.raw : start.outcome
  }

  /**
   * Called by stop(): a caller inside this lifecycle's user code (a handler or step that
   * awaits stop) cannot settle before stop does, so the admitted-work drain stops waiting
   * for those runs. Framework work around them (the job's abort and cancellation write)
   * is still drained.
   */
  excludeCallerFromDrain(): void {
    let token = context.getStore()
    let added = false
    while (token) {
      if (token.lifecycle === this && token.active && token.userCode && token.promise) {
        if (!this.#drainExcluded.has(token.promise)) {
          this.#drainExcluded.add(token.promise)
          added = true
        }
      }
      token = token.parent
    }
    if (added) {
      const changed = this.#drainExclusionChanged
      this.#drainExclusionChanged = signal()
      changed.resolve()
    }
  }

  /**
   * Resolves when `work` settles (`'settled'`) or once it is excluded from the drain
   * (`'excluded'`: its user code awaits `stop()`, so it cannot settle before stop does).
   * Never rejects.
   */
  async settledOrExcluded(work: Promise<unknown>): Promise<'settled' | 'excluded'> {
    const settled = work.then(
      () => 'settled' as const,
      () => 'settled' as const,
    )
    for (;;) {
      if (this.#drainExcluded.has(work)) return 'excluded'
      const changed = this.#drainExclusionChanged.promise.then(() => null)
      const outcome = await Promise.race([settled, changed])
      if (outcome) return outcome
    }
  }

  /** Diagnostic: the number of this lifecycle's contexts linked around the caller. */
  contextDepth(): number {
    let depth = 0
    for (let token = context.getStore(); token; token = token.parent) {
      if (token.lifecycle === this) depth++
    }
    return depth
  }

  /**
   * Admit ordinary work. `root` starts a context without a parent: use it for work that the
   * framework starts itself (a discovery chain, a job run, a heartbeat), so that it does not
   * inherit the context of the job or claim that happened to trigger it. Without it,
   * `excludeCallerFromDrain` could exclude another job's handler, and the chain of linked
   * contexts would grow with every claim while a backlog drains.
   */
  run<T>(work: () => Promise<T>, options?: { userCode?: boolean; root?: boolean }): Promise<T> {
    const caller = context.getStore()
    if (
      !this.#ordinaryOpen ||
      (this.#terminal &&
        !(caller?.lifecycle === this && caller.active && caller.kind === 'operation'))
    ) {
      return Promise.reject(new StopGateError('not accepting'))
    }
    const promise = this.#inContext('operation', work, options?.userCode, options?.root)
    this.#observe(promise, this.#work)
    return promise
  }

  assertContinuation(): void {
    const caller = context.getStore()
    if (
      caller?.lifecycle === this &&
      caller.active &&
      caller.kind === 'cleanup' &&
      this.#phase === 'database cleanup' &&
      !this.closing
    )
      return
    if (!this.#ordinaryOpen) throw new StopGateError('drained')
  }

  quiesce(): void {
    if (this.#terminal) return
    this.#terminal = true
    for (const callback of this.#quiesce) {
      const token: Context = { lifecycle: this, kind: 'operation', active: true }
      let work: Promise<void>
      try {
        work = Promise.resolve(context.run(token, callback))
      } catch (error) {
        work = Promise.reject(error)
      }
      const completion = work
        .catch((error: unknown) => {
          this.#quiesceFailures.push(error)
        })
        .finally(() => {
          token.active = false
        })
      this.#observe(completion, this.#work)
    }
  }

  stop(): Promise<boolean> {
    // A stop() awaited inside a handler or step must not wait for that handler or step.
    this.excludeCallerFromDrain()
    if (this.#stopping) return this.#stopping.promise
    // Install before invoking quiesce hooks, which may reenter public lifecycle calls.
    const attempt: StopAttempt = { promise: Promise.resolve(false), failures: [] }
    attempt.promise = Promise.resolve()
      .then(() => this.#cleanup(attempt))
      .catch((error: unknown) => {
        attempt.failure = { error }
        throw error
      })
      .finally(() => {
        this.#stopping = null
      })
    this.#stopping = attempt
    this.#lastStop = attempt
    for (const start of this.#starts.values()) {
      if (start.cleanupAttempt === null) start.cleanupAttempt = attempt
    }
    this.quiesce()
    return attempt.promise
  }

  async #cleanup(attempt: StopAttempt): Promise<boolean> {
    const failures: LifecycleFailure[] = []
    await this.#settlePhase('startup settlement', this.#startupWork, failures)
    this.#drained = await this.#settlePhase(
      'admitted-work drain',
      this.#work,
      failures,
      this.#drainExcluded,
    )
    this.#ordinaryOpen = false
    // Report quiesce failures once, in the attempt that observed them; a repeated stop
    // then returns true when nothing else failed.
    failures.push(
      ...this.#quiesceFailures.splice(0).map((error): LifecycleFailure => ({
        error,
        phase: 'admitted-work drain',
      })),
    )
    for (const phase of ['database cleanup', 'owned close'] as const) {
      const obligations = [...this.#obligations].filter(
        (task) => task.phase === phase && !task.done,
      )
      if (!obligations.length) continue
      this.#phase = phase
      const budget = new ShutdownBudget(phase, this.#timeout)
      const work = obligations.map((task) =>
        this.#inContext('cleanup', () => task.observe()).catch((error: unknown) => {
          failures.push({ error, phase, obligation: task.name })
        }),
      )
      await budget.observe(Promise.all(work)).catch((error: unknown) => {
        failures.push({ error, phase })
      })
    }
    this.#phase = null
    // Late settlement updates obligations, not the already-reported attempt snapshot.
    attempt.failures = failures.slice()
    throwLifecycleErrors(
      attempt.failures.map((failure) => failure.error),
      `Lifecycle cleanup failed: ${failureContext(attempt.failures)}`,
    )
    return true
  }

  async #settlePhase(
    phase: Phase,
    pending: Set<Promise<unknown>>,
    failures: LifecycleFailure[],
    excluded?: Set<Promise<unknown>>,
  ): Promise<boolean> {
    const waited = () => [...pending].filter((work) => !excluded?.has(work))
    if (!waited().length) return true
    this.#phase = phase
    const settle = async () => {
      // A caller can be excluded while this phase waits (stop() awaited inside a handler
      // after another caller began stopping), so also wake on exclusion changes.
      for (let remaining = waited(); remaining.length; remaining = waited()) {
        await Promise.race([Promise.allSettled(remaining), this.#drainExclusionChanged.promise])
      }
    }
    try {
      await new ShutdownBudget(phase, this.#timeout).observe(settle())
      return true
    } catch (error) {
      failures.push({ error, phase })
      return false
    }
  }

  #observe(work: Promise<unknown>, pending: Set<Promise<unknown>>): void {
    pending.add(work)
    void work.then(
      () => pending.delete(work),
      () => pending.delete(work),
    )
  }

  #inContext<T>(
    kind: Context['kind'],
    work: () => Promise<T>,
    userCode = false,
    root = false,
  ): Promise<T> {
    const enclosing = root ? undefined : context.getStore()
    const token: Context = {
      lifecycle: this,
      kind,
      active: true,
      userCode,
      parent: enclosing?.lifecycle === this ? enclosing : undefined,
    }
    const promise = Promise.resolve()
      .then(() => context.run(token, work))
      .finally(() => {
        token.active = false
      })
    token.promise = promise
    return promise
  }
}

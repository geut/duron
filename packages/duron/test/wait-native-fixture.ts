// Test-local helpers for the two native wait-deadline fixtures in wait-native.test.ts (the slow-SQL
// and table-lock cases). Pure: every clock, SQL, close, drop and report effect is injected by the
// caller, so the wait-native-fixture block of wait-native.test.ts can drive them
// deterministically without PostgreSQL.

// ---------------------------------------------------------------------------------------------
// Statement-timeout (SQLSTATE 57014) evidence from the two real logger sites:
//   adapter.ts Adapter.getJobStatus: logger.error(error, 'Error in Adapter.getJobStatus()')
//   wait-manager.ts chain rejection: logger.error({ error, ... }, '[Duron] Wait read failed')
// Both must carry an actual Error whose cause chain has code '57014'. Text never counts.
// ---------------------------------------------------------------------------------------------

const STATUS_WRAPPER_MESSAGE = 'Error in Adapter.getJobStatus()'
const WAIT_FAILED_MESSAGE = '[Duron] Wait read failed'

function hasStatementTimeoutCause(root: unknown): boolean {
  try {
    const seen = new Set<unknown>()
    let current: unknown = root
    for (let depth = 0; depth < 5; depth++) {
      if (!(current instanceof Error) || seen.has(current)) return false
      seen.add(current)
      if ((current as { code?: unknown }).code === '57014') return true
      current = current.cause
    }
    return false
  } catch {
    return false
  }
}

export function isStatementTimeoutLog(args: readonly unknown[]): boolean {
  try {
    if (args.length !== 2) return false
    const [first, message] = args
    if (message === STATUS_WRAPPER_MESSAGE) return hasStatementTimeoutCause(first)
    if (message !== WAIT_FAILED_MESSAGE) return false
    if (typeof first !== 'object' || first === null || Array.isArray(first)) return false
    return hasStatementTimeoutCause((first as { error?: unknown }).error)
  } catch {
    return false
  }
}

export function statementTimeoutObserved(calls: readonly (readonly unknown[])[]): boolean {
  return calls.some((args) => isStatementTimeoutLog(args))
}

/** Table-lock body readiness: the unchanged native Lock-count-zero AND real 57014 evidence. */
export function lockReadyWithStatementTimeout(
  lockCount: unknown,
  calls: readonly (readonly unknown[])[],
): boolean {
  return lockCount === 0 && statementTimeoutObserved(calls)
}

// ---------------------------------------------------------------------------------------------
// Clock and bounded observation. A bound limits OBSERVATION only: expiry is never settlement, the
// real promise stays observed, and its settlement is reported through ONE late path. The bound is
// checked against the settlement time when the result is consumed, so a result consumed after
// the bound is a failed observation even if it is now known ("settled-after-bound").
// Exact-bound ties are ordering-dependent: a settlement at the bound counts as in time when it is
// consumed before the bound timer's reaction; otherwise the observation fails (safe direction)
// and the settlement is recorded as late.
// ---------------------------------------------------------------------------------------------

export interface Timer {
  promise: Promise<void>
  cancel(): void
}

export interface Clock {
  now(): number
  timer(ms: number): Timer
}

export const realClock: Clock = {
  now: () => performance.now(),
  timer(ms) {
    let handle: ReturnType<typeof setTimeout> | undefined
    const promise = new Promise<void>((resolve) => {
      handle = setTimeout(resolve, ms)
    })
    return { promise, cancel: () => clearTimeout(handle) }
  },
}

export type Settled<T> =
  | { status: 'ok'; value: T; at: number }
  | { status: 'error'; error: unknown; at: number }

export type Observation<T> =
  | Settled<T>
  | { status: 'expired'; boundAt: number; at: number; settled: Settled<T> | undefined }

export interface ObserveHooks<T> {
  /** Called synchronously when the observation expires with the operation still pending. */
  onPending?: () => void
  /** The single late path: settled-after-bound (known at expiry) or a later settlement. */
  onLate?: (settled: Settled<T>, kind: 'settled-after-bound' | 'late') => void
}

export async function observe<T>(
  clock: Clock,
  start: () => T | Promise<T>,
  boundAt: number,
  hooks: ObserveHooks<T> = {},
): Promise<Observation<T>> {
  let settled: Settled<T> | undefined
  let pendingAtExpiry = false
  let actual: Promise<Settled<T>>
  try {
    actual = Promise.resolve(start()).then(
      (value): Settled<T> => (settled = { status: 'ok', value, at: clock.now() }),
      (error: unknown): Settled<T> => (settled = { status: 'error', error, at: clock.now() }),
    )
  } catch (error) {
    settled = { status: 'error', error, at: clock.now() }
    actual = Promise.resolve(settled)
  }
  void actual.then((late) => {
    if (pendingAtExpiry) hooks.onLate?.(late, 'late')
  })
  const timer = clock.timer(Math.max(0, boundAt - clock.now()))
  try {
    const winner = await Promise.race([actual, timer.promise.then(() => undefined)])
    const result = winner ?? settled
    if (result && result.at <= boundAt) return result
  } finally {
    timer.cancel()
  }
  if (settled) {
    hooks.onLate?.(settled, 'settled-after-bound')
  } else {
    pendingAtExpiry = true
    hooks.onPending?.()
  }
  return { status: 'expired', boundAt, at: clock.now(), settled }
}

/** The actual error of an after-bound settlement, kept as a timeout's cause (even undefined). */
function lateCause(settled: Settled<unknown> | undefined): { cause: unknown } | undefined {
  return settled?.status === 'error' ? { cause: settled.error } : undefined
}

// ---------------------------------------------------------------------------------------------
// Bounded body steps. Every awaited fixture operation that issues I/O goes through step(). Once
// a step expires (or the deadline has passed), the body is aborted: later step() calls throw
// WITHOUT calling their start function, so no further fixture SQL is issued and the body unwinds.
// (Pure awaits without I/O, such as the slow-SQL logger poll, are not steps.)
// ---------------------------------------------------------------------------------------------

export class FixtureBodyTimeout extends Error {
  constructor(
    readonly step: string,
    readonly boundAt: number,
    readonly settledAfterBound = false,
    options?: { cause: unknown },
  ) {
    super(
      `Fixture body step "${step}" not settled within its body deadline${
        settledAfterBound ? ' (settled after the bound)' : ''
      }`,
      options,
    )
    this.name = 'FixtureBodyTimeout'
  }
}

export class FixtureBodyAborted extends Error {
  constructor(
    readonly step: string,
    readonly abortedBy: string,
  ) {
    super(`Fixture body step "${step}" not started: body aborted by "${abortedBy}"`)
    this.name = 'FixtureBodyAborted'
  }
}

export interface LateRecord {
  step: string
  status: 'ok' | 'error'
  kind: 'settled-after-bound' | 'late'
  at: number
  error?: unknown
}

const lateRecord = (
  step: string,
  late: Settled<unknown>,
  kind: LateRecord['kind'],
): LateRecord => ({
  step,
  status: late.status,
  kind,
  at: late.at,
  ...(late.status === 'error' ? { error: late.error } : {}),
})

export class FixtureBody {
  #abortedBy: string | undefined
  readonly #pending = new Set<string>()
  readonly #late: LateRecord[] = []

  constructor(
    readonly clock: Clock,
    readonly deadline: number,
  ) {}

  get aborted(): boolean {
    return this.#abortedBy !== undefined
  }

  record(): { abortedBy: string | undefined; pending: string[]; late: LateRecord[] } {
    return { abortedBy: this.#abortedBy, pending: [...this.#pending], late: [...this.#late] }
  }

  async step<T>(name: string, start: () => T | Promise<T>): Promise<T> {
    if (this.#abortedBy !== undefined) throw new FixtureBodyAborted(name, this.#abortedBy)
    if (this.clock.now() >= this.deadline) {
      this.#abortedBy = name
      throw new FixtureBodyTimeout(name, this.deadline)
    }
    const observation = await observe(this.clock, start, this.deadline, {
      onPending: () => this.#pending.add(name),
      onLate: (late, kind) => {
        this.#pending.delete(name)
        this.#late.push(lateRecord(name, late, kind))
      },
    })
    if (observation.status === 'ok') return observation.value
    if (observation.status === 'error') throw observation.error
    this.#abortedBy = name
    throw new FixtureBodyTimeout(
      name,
      this.deadline,
      observation.settled !== undefined,
      lateCause(observation.settled),
    )
  }
}

// ---------------------------------------------------------------------------------------------
// Lock gate: holding is observed immediately (no unhandled rejection), with no rejecting branch
// of its own; the timer is always cancelled. statement_timeout bounds only server LOCK execution,
// not acquisition or JS; hence the explicit observation bound.
// ---------------------------------------------------------------------------------------------

export async function awaitLockGate(options: {
  clock: Clock
  locked: Promise<void>
  holding: Promise<unknown>
  boundMs: number
}): Promise<void> {
  const settled = options.holding.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  const timer = options.clock.timer(options.boundMs)
  let gate: 'locked' | 'timeout' | { settled: { ok: true } | { ok: false; error: unknown } }
  try {
    gate = await Promise.race([
      options.locked.then(() => 'locked' as const),
      settled.then((outcome) => ({ settled: outcome })),
      timer.promise.then(() => 'timeout' as const),
    ])
  } finally {
    timer.cancel()
  }
  if (gate === 'locked') return
  if (gate === 'timeout') {
    throw new Error(`Table-lock acquisition not observed within ${options.boundMs}ms`)
  }
  throw new Error('Blocker transaction settled before acquiring the table lock', {
    cause: gate.settled.ok ? undefined : gate.settled.error,
  })
}

// ---------------------------------------------------------------------------------------------
// Finalizer for the two native fixtures. Each independent obligation is started once, observed
// immediately and bounded within an absolute fixture deadline with held reserves; expiry is a
// failure, never settlement, and keeps any known after-bound error as its cause. Every step runs
// in its own guarded section so an internal fault (release, snapshot validation, observer
// construction, serialization, reporting) cannot skip later closes. This covers JavaScript
// exceptions only: synchronous stalls, OOM or runtime faults are not contained.
// ---------------------------------------------------------------------------------------------

export const FIXTURE_CAPS = Object.freeze({
  holding: 3_000,
  // Observation ceiling only: Client.stop may legitimately use four sequential 5s lifecycle
  // phase budgets (~20s). With the 14.5s blocker/sample/admin reserve the full 22s fits only when
  // the stop starts by deadline - 36.5s (origin + 17.5s). Not a lifecycle contract.
  stop: 22_000,
  blocker: 6_000,
  sample: 2_500,
  zeroWindow: 2_000,
  pause: 25,
  admin: 6_000,
  freshWindow: 2_000,
  observerClose: 6_000,
  // Instrumentation budget for observing the existing factory drop; not a PostgreSQL timing fact.
  drop: 8_000,
  catalogProbe: 2_500,
})

export type FixtureCaps = typeof FIXTURE_CAPS

export interface Snapshot {
  count: number
  sampled_at: string
  sessions: unknown[]
}

export interface FixtureObserver {
  fresh: () => Promise<unknown>
  catalogHas: () => Promise<unknown>
  close: () => Promise<unknown>
}

export interface FinalizeInput {
  clock: Clock
  /** Clock time reported as 0 in drop/catalog timestamps (the test's origin). */
  origin?: number
  /** Absolute clock time by which every observation ends. */
  deadline: number
  /** Exact owned database name (never a connection URL). */
  database: string
  /** Boxed so that undefined or falsy thrown values are never lost. */
  primary: { value: unknown } | undefined
  body?: FixtureBody
  release?: () => void
  holding?: Promise<unknown>
  stop: () => Promise<unknown>
  endBlocker?: () => Promise<unknown>
  sample: () => Promise<unknown>
  endAdmin: () => Promise<unknown>
  openObserver: () => FixtureObserver
  drop: () => Promise<unknown>
  report: (line: string) => void
  caps?: Partial<FixtureCaps>
}

export interface CleanupFailure {
  step: string
  at: number
  error: unknown
  duplicateOfPrimary?: boolean
}

export interface StepRecord {
  step: string
  status: Observation<unknown>['status']
  startedAt: number
  boundMs: number
}

/** Structured drop state: what we attempted, what we know, and when. */
export interface DropState {
  attempt: 'not-started' | 'confirmed' | 'confirmed-after-bound' | 'refused' | 'unknown'
  reason?: string
  /** Point-in-time catalog observation after a non-confirmed drop (not proof of who dropped). */
  catalog?: { present: boolean | 'unavailable' | 'not probed'; at: number }
  /** Our drop operation fulfilled after its observation bound, before the final report. */
  lateConfirmedAt?: number
}

export interface FixtureOutcome {
  database: string
  primary: { value: unknown } | undefined
  failures: CleanupFailure[]
  boundary: string
  first: Snapshot | undefined
  followups: Snapshot[]
  zeroReached: boolean | undefined
  fresh: Snapshot[]
  drop: DropState
  /** True only when OUR drop operation is confirmed (in time, after bound, or late). */
  dropped: boolean
  /** Human-readable rendering of `drop`, timestamps relative to the origin. */
  dropState: string
  steps: StepRecord[]
  late: LateRecord[]
}

export class FixtureObservationTimeout extends Error {
  constructor(
    readonly step: string,
    readonly boundMs: number,
    readonly settledAfterBound: boolean,
    options?: { cause: unknown },
  ) {
    super(
      `${step} not settled within its ${boundMs}ms observation bound${
        settledAfterBound ? ' (settled after the bound)' : ' (still pending)'
      }`,
      options,
    )
    this.name = 'FixtureObservationTimeout'
  }
}

export class FixtureCleanupError extends Error {
  readonly step: string
  readonly database: string
  readonly dropState: string

  constructor(failure: CleanupFailure, outcome: FixtureOutcome) {
    super(
      `Fixture cleanup step "${failure.step}" failed (database ${outcome.database}, drop ${
        outcome.dropState
      }): ${describe(failure.error)}`,
      { cause: failure.error },
    )
    this.name = 'FixtureCleanupError'
    this.step = failure.step
    this.database = outcome.database
    this.dropState = outcome.dropState
  }
}

const REPORT_PREFIX = '[wait-native-fixture] '
const DROP_REFUSAL = 'is being accessed by other users'

/** Text for a thrown value, following `cause` with a depth and cycle bound (objects unchanged). */
function describe(value: unknown, seen = new Set<unknown>()): string {
  try {
    if (value instanceof Error) {
      if (seen.has(value)) return '[cause cycle]'
      if (seen.size >= 4) return '[cause depth limit]'
      seen.add(value)
      const cause = 'cause' in value ? ` (cause: ${describe(value.cause, seen)})` : ''
      return `${value.name}: ${value.message}${cause}`
    }
    return String(value)
  } catch {
    return '[unprintable]'
  }
}

/** Compact JSON that never throws on getters, cycles, BigInt or non-finite numbers. */
export function safeJson(value: unknown): string {
  const ancestors = new Set<object>()
  const visit = (current: unknown, depth: number): unknown => {
    try {
      if (current === null || typeof current === 'string' || typeof current === 'boolean') {
        return current
      }
      if (typeof current === 'number') return Number.isFinite(current) ? current : String(current)
      if (typeof current === 'bigint') return `${current}n`
      if (current === undefined) return undefined
      if (typeof current !== 'object') return `[${typeof current}]`
      if (depth > 8) return '[depth limit]'
      if (ancestors.has(current)) return '[circular]'
      ancestors.add(current)
      try {
        if (current instanceof Error) return describe(current)
        if (Array.isArray(current)) return current.map((entry) => visit(entry, depth + 1))
        const out: Record<string, unknown> = {}
        for (const key of Object.keys(current)) {
          try {
            out[key] = visit((current as Record<string, unknown>)[key], depth + 1)
          } catch (error) {
            out[key] = `[unreadable: ${describe(error)}]`
          }
        }
        return out
      } finally {
        ancestors.delete(current)
      }
    } catch (error) {
      return `[unserializable: ${describe(error)}]`
    }
  }
  return JSON.stringify(visit(value, 0)) ?? 'undefined'
}

/**
 * Same failure already carried by the primary: only by OBJECT identity (the primary itself, or
 * the lock gate's cause). Equal primitives or an absent cause never imply a shared origin, so an
 * independent failure is never erased; retaining a duplicate observation is the safe choice.
 */
function carries(primary: unknown, error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if (primary === error) return true
  try {
    return primary instanceof Error && 'cause' in primary && primary.cause === error
  } catch {
    return false
  }
}

function validSnapshot(row: unknown): Snapshot {
  const candidate = row as Partial<Snapshot> | undefined
  if (
    !candidate ||
    !Number.isInteger(candidate.count) ||
    (candidate.count as number) < 0 ||
    typeof candidate.sampled_at !== 'string' ||
    !Array.isArray(candidate.sessions) ||
    candidate.sessions.length !== candidate.count
  ) {
    throw new Error(`Invalid session snapshot: ${safeJson(row)}`)
  }
  return { count: candidate.count!, sampled_at: candidate.sampled_at, sessions: candidate.sessions }
}

function lateForReport(late: LateRecord, origin = 0) {
  return {
    step: late.step,
    status: late.status,
    kind: late.kind,
    at: late.at - origin,
    ...(late.status === 'error' ? { error: describe(late.error) } : {}),
  }
}

function bodyRecord(body: FixtureBody | undefined, origin = 0) {
  if (!body) return undefined
  const record = body.record()
  return { ...record, late: record.late.map((late) => lateForReport(late, origin)) }
}

export function renderDrop(drop: DropState, origin = 0): string {
  const ms = (at: number) => `${Math.round(at - origin)}ms`
  if (drop.attempt === 'not-started') return `not-started:${drop.reason ?? 'unknown'}`
  let text: string = drop.attempt === 'unknown' ? `unknown:${drop.reason ?? 'error'}` : drop.attempt
  if (drop.catalog) {
    const present =
      drop.catalog.present === true
        ? 'present'
        : drop.catalog.present === false
          ? 'absent'
          : drop.catalog.present
    text += `; catalog ${present} at ${ms(drop.catalog.at)}`
  }
  if (drop.lateConfirmedAt !== undefined) {
    text += `; our drop confirmed late at ${ms(drop.lateConfirmedAt)}`
  }
  return text
}

export async function finalizeNativeFixture(input: FinalizeInput): Promise<FixtureOutcome> {
  const { clock } = input
  const origin = input.origin ?? 0
  const caps = { ...FIXTURE_CAPS, ...input.caps }
  const outcome: FixtureOutcome = {
    database: input.database,
    primary: input.primary,
    failures: [],
    boundary: 'not reached',
    first: undefined,
    followups: [],
    zeroReached: undefined,
    fresh: [],
    drop: { attempt: 'not-started', reason: 'not reached' },
    dropped: false,
    dropState: 'not-started:not reached',
    steps: [],
    late: [],
  }
  const fail = (step: string, error: unknown, extra: Partial<CleanupFailure> = {}) => {
    outcome.failures.push({ step, at: clock.now(), error, ...extra })
  }
  // Reserves still held for later always-attempted obligations.
  const held = { blocker: input.endBlocker !== undefined, sample: true, admin: true }
  const reserve = () =>
    (held.blocker ? caps.blocker : 0) +
    (held.sample ? caps.sample : 0) +
    (held.admin ? caps.admin : 0)

  /** Start once, observe, bound, record the step and (if not ok) its failure with the cause. */
  const attempt = async <T>(
    step: string,
    start: () => Promise<T> | T,
    cap: number,
    reserveAfter: number,
    options: { boundAt?: number; record?: boolean } = {},
  ): Promise<Observation<T>> => {
    const startedAt = clock.now()
    const end = Math.max(
      startedAt,
      options.boundAt ?? Math.min(startedAt + cap, input.deadline - reserveAfter),
    )
    const observation = await observe(clock, start, end, {
      onLate: (late, kind) => outcome.late.push(lateRecord(step, late, kind)),
    })
    outcome.steps.push({ step, status: observation.status, startedAt, boundMs: end - startedAt })
    if (options.record !== false) {
      if (observation.status === 'error') fail(step, observation.error)
      else if (observation.status === 'expired') {
        fail(
          step,
          new FixtureObservationTimeout(
            step,
            end - startedAt,
            observation.settled !== undefined,
            lateCause(observation.settled),
          ),
        )
      }
    }
    return observation
  }
  const section = async (step: string, work: () => Promise<void> | void) => {
    try {
      await work()
    } catch (error) {
      fail(step, error)
    }
  }
  /**
   * Repeated same-function observations inside an absolute window. A non-ok observation or
   * invalid evidence is recorded with its own cause and makes the result 'unavailable'; only a
   * measured snapshot can be 'zero' or 'nonzero'.
   */
  const sampleUntil = async (
    step: string,
    query: () => Promise<unknown>,
    until: number,
    into: Snapshot[],
  ): Promise<'zero' | 'nonzero' | 'unavailable' | 'no window'> => {
    let result: 'zero' | 'nonzero' | 'unavailable' | 'no window' = 'no window'
    while (clock.now() < until) {
      const observation = await attempt(step, query, 0, 0, { boundAt: until })
      if (observation.status !== 'ok') return 'unavailable'
      let snapshot: Snapshot
      try {
        snapshot = validSnapshot(observation.value)
      } catch (error) {
        fail(step, error)
        return 'unavailable'
      }
      into.push(snapshot)
      if (snapshot.count === 0) return 'zero'
      result = 'nonzero'
      const pause = Math.min(caps.pause, until - clock.now())
      if (pause > 0) await clock.timer(pause).promise
    }
    return result
  }
  const zeroFailure = (
    what: string,
    result: 'nonzero' | 'unavailable' | 'no window',
    last: unknown,
  ) =>
    new Error(
      result === 'nonzero'
        ? `${what}: the last measured snapshot still counted sessions for ${input.database}: ${safeJson(last)}`
        : result === 'no window'
          ? `${what}: no observation window remained within the fixture budget, so no query was started; no claim about sessions for ${input.database}; last valid snapshot ${safeJson(last)}`
          : `${what}: evidence unavailable (failed, late or invalid observation recorded separately); no claim about sessions for ${input.database}; last valid snapshot ${safeJson(last)}`,
    )

  let holdingOk = true
  let stopOk = false
  let blockerOk = input.endBlocker === undefined
  let adminOk = false

  await section('release', () => input.release?.())
  await section('holding', async () => {
    if (!input.holding) return
    const holding = input.holding
    const observation = await attempt('holding', () => holding, caps.holding, reserve(), {
      record: false,
    })
    holdingOk = observation.status === 'ok'
    if (observation.status === 'error') {
      // Not swallowed: an unexpected holder failure is a failure that prevents the drop.
      const duplicate =
        input.primary !== undefined && carries(input.primary.value, observation.error)
      fail('holding', observation.error, duplicate ? { duplicateOfPrimary: true } : {})
    } else if (observation.status === 'expired') {
      fail(
        'holding',
        new FixtureObservationTimeout(
          'holding',
          outcome.steps.at(-1)!.boundMs,
          observation.settled !== undefined,
          lateCause(observation.settled),
        ),
      )
    }
  })
  await section('client.stop', async () => {
    stopOk = (await attempt('client.stop', input.stop, caps.stop, reserve())).status === 'ok'
  })
  await section('blocker.end', async () => {
    if (!input.endBlocker) return
    held.blocker = false
    blockerOk =
      (await attempt('blocker.end', input.endBlocker, caps.blocker, reserve())).status === 'ok'
  })
  await section('boundary', () => {
    const unsettled = [
      holdingOk ? undefined : 'holding',
      stopOk ? undefined : 'client.stop',
      blockerOk ? undefined : 'blocker.end',
    ].filter((entry) => entry !== undefined)
    outcome.boundary = unsettled.length
      ? `cleanup-evidence (unsettled or failed: ${unsettled.join(', ')})`
      : 'original'
  })
  await section('first sample', async () => {
    held.sample = false
    const observation = await attempt('first sample', input.sample, caps.sample, reserve())
    if (observation.status === 'ok') outcome.first = validSnapshot(observation.value)
  })
  await section('bounded zero', async () => {
    if (!outcome.first || outcome.first.count === 0) return
    const until = Math.min(clock.now() + caps.zeroWindow, input.deadline - reserve())
    const result = await sampleUntil('bounded zero sample', input.sample, until, outcome.followups)
    outcome.zeroReached = result === 'zero'
    if (result !== 'zero') {
      fail(
        'bounded zero',
        zeroFailure(
          'Bounded zero not established',
          result,
          outcome.followups.at(-1) ?? outcome.first,
        ),
      )
    }
  })
  await section('admin.end', async () => {
    held.admin = false
    adminOk = (await attempt('admin.end', input.endAdmin, caps.admin, 0)).status === 'ok'
  })
  // The approved first nonzero observation is persisted BEFORE any drop; failure blocks it.
  await section('report first-nonzero', () => {
    if (!outcome.first || outcome.first.count === 0) return
    input.report(
      REPORT_PREFIX +
        safeJson({
          event: 'first-nonzero',
          database: input.database,
          boundary: outcome.boundary,
          first: outcome.first,
          last: outcome.followups.at(-1),
          zeroReached: outcome.zeroReached,
        }),
    )
  })

  let eligible = false
  await section('eligibility', () => {
    eligible =
      input.primary === undefined &&
      outcome.failures.length === 0 &&
      outcome.first !== undefined &&
      (outcome.first.count === 0 || outcome.zeroReached === true) &&
      adminOk
    outcome.drop = {
      attempt: 'not-started',
      reason: eligible
        ? 'pending'
        : input.primary !== undefined
          ? 'primary failure'
          : 'cleanup failure',
    }
  })

  if (eligible) {
    await section('fresh zero and drop', async () => {
      if (input.deadline - clock.now() < caps.freshWindow + caps.observerClose) {
        outcome.drop = { attempt: 'not-started', reason: 'insufficient budget' }
        fail('drop budget', new Error('Insufficient fixture budget for strict fresh zero'))
        return
      }
      let observer: FixtureObserver
      try {
        observer = input.openObserver()
      } catch (error) {
        outcome.drop = { attempt: 'not-started', reason: 'observer unavailable' }
        fail('observer.open', error)
        return
      }
      try {
        outcome.drop = { attempt: 'not-started', reason: 'fresh zero not established' }
        const until = Math.min(clock.now() + caps.freshWindow, input.deadline - caps.observerClose)
        const fresh = await sampleUntil(
          'fresh zero sample',
          () => observer.fresh(),
          until,
          outcome.fresh,
        )
        if (fresh !== 'zero') {
          outcome.drop = {
            attempt: 'not-started',
            reason:
              fresh === 'nonzero'
                ? 'fresh zero not observed'
                : fresh === 'no window'
                  ? 'fresh zero not established (no observation window)'
                  : 'fresh zero evidence unavailable',
          }
          fail(
            'fresh zero',
            zeroFailure('Fresh whole-target zero not established', fresh, outcome.fresh.at(-1)),
          )
          return
        }
        if (input.deadline - clock.now() < caps.drop + caps.observerClose) {
          outcome.drop = { attempt: 'not-started', reason: 'insufficient budget' }
          fail('drop budget', new Error('Insufficient fixture budget to observe the drop'))
          return
        }
        const drop = await attempt('deleteDb', input.drop, caps.drop, caps.observerClose)
        if (drop.status === 'ok') {
          outcome.drop = { attempt: 'confirmed' }
          return
        }
        if (drop.status === 'expired' && drop.settled?.status === 'ok') {
          outcome.drop = { attempt: 'confirmed-after-bound' }
          return
        }
        const error =
          drop.status === 'error'
            ? drop.error
            : drop.settled?.status === 'error'
              ? drop.settled.error
              : undefined
        outcome.drop =
          error !== undefined && describe(error).includes(DROP_REFUSAL)
            ? { attempt: 'refused' }
            : {
                attempt: 'unknown',
                reason: drop.status === 'expired' && !drop.settled ? 'timeout' : 'error',
              }
        // Point-in-time catalog observation; presence or absence does not say who dropped it.
        const at = clock.now()
        if (input.deadline - at < caps.catalogProbe + caps.observerClose) {
          outcome.drop.catalog = { present: 'not probed', at }
          return
        }
        const probe = await attempt(
          'catalog probe',
          () => observer.catalogHas(),
          caps.catalogProbe,
          caps.observerClose,
        )
        if (probe.status === 'ok' && typeof probe.value === 'boolean') {
          outcome.drop.catalog = { present: probe.value, at: probe.at }
        } else {
          outcome.drop.catalog = { present: 'unavailable', at: clock.now() }
          if (probe.status === 'ok') {
            fail('catalog probe', new Error(`Catalog probe returned ${safeJson(probe.value)}`))
          }
        }
      } finally {
        await section('observer.close', async () => {
          await attempt('observer.close', () => observer.close(), caps.observerClose, 0)
        })
      }
    })
  }

  await section('report final', () => {
    // Reflect our drop fulfilling after its bound but before this report (failure kept).
    const lateDrop = outcome.late.find(
      (l) => l.step === 'deleteDb' && l.kind === 'late' && l.status === 'ok',
    )
    if (lateDrop && (outcome.drop.attempt === 'unknown' || outcome.drop.attempt === 'refused')) {
      outcome.drop.lateConfirmedAt = lateDrop.at
    }
    outcome.dropped =
      outcome.drop.attempt === 'confirmed' ||
      outcome.drop.attempt === 'confirmed-after-bound' ||
      outcome.drop.lateConfirmedAt !== undefined
    outcome.dropState = renderDrop(outcome.drop, origin)
    if (input.primary === undefined && outcome.failures.length === 0 && outcome.dropped) return
    input.report(
      REPORT_PREFIX +
        safeJson({
          event: 'fixture-cleanup',
          database: input.database,
          drop: outcome.drop,
          dropState: outcome.dropState,
          dropped: outcome.dropped,
          boundary: outcome.boundary,
          primary: input.primary === undefined ? undefined : describe(input.primary.value),
          failures: outcome.failures.map((f) => ({
            step: f.step,
            at: f.at - origin,
            error: describe(f.error),
          })),
          steps: outcome.steps.map((s) => ({ ...s, startedAt: s.startedAt - origin })),
          first: outcome.first,
          last: outcome.followups.at(-1),
          fresh: outcome.fresh.at(-1),
          body: bodyRecord(input.body, origin),
          // Point-in-time: settlements observed after this report are not included. A late
          // rejection's actual error (including undefined/falsy values) is described here; it was
          // not known when the observation expired, which is recorded separately as a failure.
          late: outcome.late.map((l) => lateForReport(l, origin)),
        }),
    )
  })
  return outcome
}

/** Sole primary: rethrown unchanged. Otherwise primary first, then labelled cleanup failures. */
export function throwFixtureOutcome(outcome: FixtureOutcome): void {
  const cleanup = outcome.failures.filter((failure) => !failure.duplicateOfPrimary)
  if (outcome.primary !== undefined && cleanup.length === 0) throw outcome.primary.value
  const labelled = cleanup.map((failure) => new FixtureCleanupError(failure, outcome))
  if (outcome.primary === undefined) {
    if (labelled.length === 0) return
    if (labelled.length === 1) throw labelled[0]
  }
  throw new AggregateError(
    [...(outcome.primary !== undefined ? [outcome.primary.value] : []), ...labelled],
    `Native fixture failed (database ${outcome.database}, drop ${outcome.dropState}): ${cleanup
      .map((failure) => failure.step)
      .join(', ')}`,
  )
}

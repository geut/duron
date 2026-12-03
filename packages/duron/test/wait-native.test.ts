import { describe, expect, it } from 'bun:test'

import postgres from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { getPostgresConnection } from './docker.js'
import {
  awaitLockGate,
  type Clock,
  type FinalizeInput,
  finalizeNativeFixture,
  FIXTURE_CAPS,
  FixtureBody,
  FixtureBodyAborted,
  FixtureBodyTimeout,
  FixtureCleanupError,
  FixtureObservationTimeout,
  type FixtureObserver,
  isStatementTimeoutLog,
  lockReadyWithStatementTimeout,
  observe,
  realClock,
  statementTimeoutObserved,
  throwFixtureOutcome,
} from './wait-native-fixture.js'

// ============================================================================
// wait-native
// ============================================================================
{
  async function eventually(
    check: () => boolean | Promise<boolean>,
    timeout = 2_000,
  ): Promise<void> {
    const end = performance.now() + timeout
    while (!(await check())) {
      if (performance.now() >= end)
        throw new Error('Native wait condition exceeded bounded observation')
      await Bun.sleep(5)
    }
  }

  // The two native fixtures below share one bounded, primary-preserving cleanup (see
  // wait-native-fixture.ts). Their outer test timeout is 60s so that the existing ~20s lifecycle
  // stop budget plus independent cleanup can be observed; read/wait/observation values are unchanged.
  const BODY_BUDGET_MS = 20_000
  const FIXTURE_DEADLINE_MS = 54_000

  // The original post-stop count statement (same count and predicate) plus same-snapshot safe
  // identities: no query text, parameters, client address or credentials (first SQL word only).
  function sessionSnapshot(admin: postgres.Sql): Promise<unknown> {
    return admin`SELECT count(*)::int AS count,
      clock_timestamp()::text AS sampled_at,
      coalesce(json_agg(json_build_object(
        'pid', pid, 'backend_type', backend_type, 'application_name', application_name,
        'backend_start', backend_start, 'state', state, 'xact_start', xact_start,
        'wait_event_type', wait_event_type, 'wait_event', wait_event,
        'keyword', upper(substring(query FROM '^[[:space:]]*([A-Za-z]+)'))
      ) ORDER BY pid), '[]'::json) AS sessions
    FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`.then(
      (rows) => rows[0],
    )
  }

  // Separate observer on the main database: fresh whole-target zero (no pid exclusion) and catalog
  // presence for the owned database, before and after its normal drop. Its connection is lazy, so
  // the first fresh observation includes connection setup. Keep the session projection in sync with
  // sessionSnapshot (different postgres instances, so no shared fragment).
  function freshObserver(connectionUrl: string, database: string): FixtureObserver {
    const url = new URL(connectionUrl)
    url.pathname = '/duron'
    const observer = postgres(url.toString(), { max: 1, connection: { statement_timeout: 2000 } })
    return {
      fresh: () =>
        observer`SELECT count(*)::int AS count,
          clock_timestamp()::text AS sampled_at,
          coalesce(json_agg(json_build_object(
            'pid', pid, 'backend_type', backend_type, 'application_name', application_name,
            'backend_start', backend_start, 'state', state, 'xact_start', xact_start,
            'wait_event_type', wait_event_type, 'wait_event', wait_event,
            'keyword', upper(substring(query FROM '^[[:space:]]*([A-Za-z]+)'))
          ) ORDER BY pid), '[]'::json) AS sessions
        FROM pg_stat_activity
        WHERE datname = ${database}`.then((rows) => rows[0]),
      catalogHas: () =>
        observer`SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = ${database}) AS present`.then(
          (rows) => rows[0]!['present'],
        ),
      close: () => observer.end({ timeout: 5 }),
    }
  }

  // Fixture evidence (first nonzero observation, retained/unknown DB, cleanup failures) goes to
  // stderr independently of the tests' silent client logger. All-zero success prints nothing.
  function reportFixture(line: string): void {
    console.error(line)
  }

  const suite = process.env['POSTGRES_TEST'] === 'true' ? describe : describe.skip
  suite('Native PostgreSQL wait deadlines', () => {
    it('interrupts real finite SQL execution rather than only observing elapsed time (owned seeded view)', async () => {
      const origin = realClock.now()
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const database = new URL(CONNECTION_URL).pathname.slice(1)
      const adapter = new PostgresAdapter({ connection: CONNECTION_URL })
      const client = new Client({
        database: adapter,
        syncPattern: false,
        waitReadTimeout: 100,
        logger: 'silent',
      })
      const admin = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 2000 } })
      const errors: unknown[] = []
      const loggerCalls: unknown[][] = []
      client.logger.error = (error: unknown, ...rest: unknown[]) => {
        errors.push(error)
        loggerCalls.push([error, ...rest])
      }
      // Every awaited fixture I/O operation is a bounded, observed body step; after an expiry no
      // later fixture statement is issued and the body unwinds into the shared finalizer. (The pure
      // logger poll below issues no I/O and is bounded only by its own cooperative parameter.)
      const body = new FixtureBody(realClock, origin + BODY_BUDGET_MS)
      let primary: { value: unknown } | undefined
      try {
        await body.step('client.start', () => client.start())
        const id = (await body.step('createJob', () =>
          adapter.createJob({
            queue: 'execution',
            groupKey: 'execution',
            input: {},
            timeoutMs: 30000,
            checksum: 'execution',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          }),
        ))!
        // SQL-only fault fixture in this fresh owned DB. The volatile subquery adds
        // finite server execution to the real built-in lookup without overriding it.
        await body.step(
          'rename jobs_active',
          () => admin`ALTER TABLE duron.jobs_active RENAME TO wait_execution_jobs`,
        )
        await body.step(
          'create delay view',
          () => admin`CREATE VIEW duron.jobs_active AS SELECT jobs.* FROM duron.wait_execution_jobs jobs
        CROSS JOIN (SELECT pg_sleep(0.4)) execution_delay`,
        )
        expect(
          await body.step('waitForJob', () => client.waitForJob(id, { timeout: 1000 })),
        ).toBeNull()
        // Structured SQLSTATE 57014 evidence, not any logged text containing those digits.
        await eventually(() => statementTimeoutObserved(loggerCalls))
        expect(JSON.stringify(errors)).toContain('statement timeout')
      } catch (error) {
        primary = { value: error }
      }
      // Stop, then the post-stop count with bounded zero, admin close, strict fresh whole-target
      // zero from the main database and a normal drop only on an otherwise clean run.
      throwFixtureOutcome(
        await finalizeNativeFixture({
          clock: realClock,
          origin,
          deadline: origin + FIXTURE_DEADLINE_MS,
          database,
          primary,
          body,
          stop: () => client.stop(),
          sample: () => sessionSnapshot(admin),
          endAdmin: () => admin.end({ timeout: 5 }),
          openObserver: () => freshObserver(CONNECTION_URL, database),
          drop: () => deleteDb(),
          report: reportFixture,
        }),
      )
    }, 60_000)

    for (const seam of [
      'Client.start',
      'Client.getJobStatus',
      'Adapter.getJobStatus',
      'Adapter._getJobStatus',
    ] as const) {
      it(`preserves ${seam} overrides without pinning a transaction around their arbitrary SQL`, async () => {
        const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
        const adapter = new PostgresAdapter({ connection: CONNECTION_URL })
        const client = new Client({ database: adapter, syncPattern: false, logger: 'silent' })
        const queries: string[] = []
        client.logger.trace = (fields: unknown) => {
          queries.push((fields as { query: string }).query)
        }
        let starts = 0
        try {
          await client.start()
          queries.length = 0
          if (seam === 'Client.start') {
            const start = client.start.bind(client)
            client.start = async () => {
              starts++
              return start()
            }
          } else if (seam === 'Client.getJobStatus') {
            const read = client.getJobStatus.bind(client)
            client.getJobStatus = async (id) => {
              starts++
              return read(id)
            }
          } else if (seam === 'Adapter.getJobStatus') {
            const read = adapter.getJobStatus.bind(adapter)
            adapter.getJobStatus = async (id) => {
              starts++
              return read(id)
            }
          } else {
            const probe = adapter as unknown as { _getJobStatus: typeof adapter.getJobStatus }
            const read = probe._getJobStatus.bind(adapter)
            probe._getJobStatus = async (id) => {
              starts++
              return read(id)
            }
          }
          expect(await client.waitForJob(crypto.randomUUID(), { timeout: 40 })).toBeNull()
          expect(starts).toBeGreaterThan(0)
          expect(queries.filter((query) => query.trim().toLowerCase() === 'begin')).toEqual([])
        } finally {
          await client.stop()
          await deleteDb()
        }
      })
    }

    it('bounds a real table-lock read and restores inherited timeout after rollback', async () => {
      const origin = realClock.now()
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const url = new URL(CONNECTION_URL)
      const database = url.pathname.slice(1)
      const adapter = new PostgresAdapter({
        connection: {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: url.username,
          password: url.password,
          max: 1,
          connection: { statement_timeout: 2000 },
        },
      })
      const client = new Client({
        database: adapter,
        syncPattern: false,
        waitReadTimeout: 80,
        pullInterval: 20,
        logger: 'silent',
      })
      const admin = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 2000 } })
      const blocker = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 2000 } })
      const locked = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const errors: unknown[] = []
      const loggerCalls: unknown[][] = []
      client.logger.error = (error: unknown, ...rest: unknown[]) => {
        errors.push(error)
        loggerCalls.push([error, ...rest])
      }
      const body = new FixtureBody(realClock, origin + BODY_BUDGET_MS)
      let holding: Promise<unknown> | undefined
      let primary: { value: unknown } | undefined
      try {
        await body.step('client.start', () => client.start())
        holding = blocker.begin(async (tx) => {
          await tx`LOCK TABLE duron.jobs_active IN ACCESS EXCLUSIVE MODE`
          locked.resolve()
          await release.promise
        })
        const held = holding
        // Holding is observed at once; lock acquisition is bounded (statement_timeout does not
        // bound connection acquisition, JS continuations or driver promises).
        await body.step('lock gate', () =>
          awaitLockGate({
            clock: realClock,
            locked: locked.promise,
            holding: held,
            boundMs: 5_000,
          }),
        )
        expect(
          await body.step('waitForJob', () =>
            client.waitForJob(crypto.randomUUID(), { timeout: 500 }),
          ),
        ).toBeNull()
        // Native supplement: server timeout must actually end the blocked SELECT,
        // not merely settle the public observer while retaining a blocked backend.
        // The client-side 57014 evidence is awaited in the same window: the native Lock count can
        // reach zero before the statement-timeout error reaches the client logger.
        await eventually(async () => {
          const rows = await body.step(
            'lock-wait sample',
            () => admin`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          )
          return lockReadyWithStatementTimeout(rows[0]!['count'], loggerCalls)
        }, 500)
        expect(errors.some((entry) => JSON.stringify(entry).includes('57014'))).toBe(true)
        release.resolve()
        await body.step('holding', () => held)
        const driver = (adapter as unknown as { db: { $client: postgres.Sql } }).db.$client
        expect(
          (
            await body.step(
              'inherited timeout',
              () => driver`SELECT current_setting('statement_timeout') AS timeout`,
            )
          )[0]!['timeout'],
        ).toBe('2s')
        expect(
          await body.step('getJobStatus', () => client.getJobStatus(crypto.randomUUID())),
        ).toBeNull()
      } catch (error) {
        primary = { value: error }
      }
      throwFixtureOutcome(
        await finalizeNativeFixture({
          clock: realClock,
          origin,
          deadline: origin + FIXTURE_DEADLINE_MS,
          database,
          primary,
          body,
          release: () => release.resolve(),
          holding,
          stop: () => client.stop(),
          endBlocker: () => blocker.end({ timeout: 5 }),
          sample: () => sessionSnapshot(admin),
          endAdmin: () => admin.end({ timeout: 5 }),
          openObserver: () => freshObserver(CONNECTION_URL, database),
          drop: () => deleteDb(),
          report: reportFixture,
        }),
      )
    }, 60_000)
  })
}

// ============================================================================
// wait-native-fixture
// ============================================================================
{
  // Deterministic tests for the wait-native fixture helpers. Not gated on POSTGRES_TEST: they use a
  // virtual clock and fake operations only. They never provision, connect to or query PostgreSQL.
  // Reference controls labelled "source-derived" re-encode the behaviour of the accepted
  // 5c29001:packages/duron/test/wait-native.test.ts (file SHA-256 3920b4ef…) to show the defects.

  // ---------------------------------------------------------------------------------------------
  // Virtual scheduler: timers fire one at a time in due-time order (then creation order), with the
  // whole microtask queue drained between firings. Pending work with no timer left is a deadlock.
  // ---------------------------------------------------------------------------------------------

  const drain = () => new Promise<void>((resolve) => setImmediate(resolve))
  const never = <T = never>() => new Promise<T>(() => undefined)

  function virtualScheduler() {
    let now = 0
    let sequence = 0
    const timers: { due: number; sequence: number; fire: () => void; cancelled: boolean }[] = []
    const clock: Clock = {
      now: () => now,
      timer(ms) {
        let fire!: () => void
        const promise = new Promise<void>((resolve) => {
          fire = resolve
        })
        const entry = { due: now + Math.max(0, ms), sequence: sequence++, fire, cancelled: false }
        timers.push(entry)
        return {
          promise,
          cancel: () => {
            entry.cancelled = true
          },
        }
      },
    }
    // Resolves (or rejects) with `value` once virtual time reaches now + ms.
    const after = <T>(ms: number, value: () => T): Promise<T> =>
      clock.timer(ms).promise.then(() => value())
    async function run<T>(work: Promise<T>): Promise<T> {
      let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined
      work.then(
        (value) => (outcome = { ok: true, value }),
        (error: unknown) => (outcome = { ok: false, error }),
      )
      for (;;) {
        await drain()
        if (outcome) break
        const live = timers
          .filter((t) => !t.cancelled)
          .toSorted((a, b) => a.due - b.due || a.sequence - b.sequence)
        const next = live[0]
        if (!next) throw new Error('virtual deadlock: work pending with no timers')
        timers.splice(timers.indexOf(next), 1)
        now = Math.max(now, next.due)
        next.fire()
      }
      if (!outcome.ok) throw outcome.error
      return outcome.value
    }
    return {
      clock,
      after,
      never,
      run,
      // Synchronous clock jump without firing timers (models a delayed timer reaction).
      jump: (ms: number) => {
        now += ms
      },
      liveTimers: () => timers.filter((t) => !t.cancelled).length,
    }
  }

  const statementTimeout = () =>
    Object.assign(new Error('Failed query: select "status" from "duron"."jobs_active"'), {
      cause: Object.assign(new Error('canceling statement due to statement timeout'), {
        code: '57014',
      }),
    })
  const adapterLog = (error: unknown = statementTimeout()) => [
    error,
    'Error in Adapter.getJobStatus()',
  ]
  const waitFailedLog = (error: unknown = statementTimeout()) => [
    { error, jobId: 'job', trigger: 'initial', stage: 'status', affected: {}, late: false },
    '[Duron] Wait read failed',
  ]

  // Source-derived reference: accepted slow-SQL readiness `JSON.stringify(errors).includes('57014')`.
  const acceptedReadiness = (errors: unknown[]) => JSON.stringify(errors).includes('57014')

  describe('57014 evidence (S1)', () => {
    it('accepts the raw adapter wrapper Error and the wait-manager failure error', () => {
      expect(isStatementTimeoutLog(adapterLog())).toBe(true)
      expect(isStatementTimeoutLog(waitFailedLog())).toBe(true)
    })

    it('rejects text, job IDs, text-only Errors and non-Error code objects', () => {
      const rejected: unknown[][] = [
        [{ jobId: '57014-abcd', note: '57014' }, '[Duron] Wait read failed'],
        ['57014', 'Error in Adapter.getJobStatus()'],
        [new Error('canceling 57014 statement'), 'Error in Adapter.getJobStatus()'],
        [{ code: '57014' }, 'Error in Adapter.getJobStatus()'],
        waitFailedLog({ code: '57014' }),
        waitFailedLog({ message: 'statement timeout 57014' }),
        [statementTimeout(), 'Error in Adapter.getJobById()'],
        [statementTimeout()],
        [...adapterLog(), 'extra'],
        [
          Object.assign(new Error('x'), {
            cause: Object.assign(new Error('y'), { code: '40001' }),
          }),
          'Error in Adapter.getJobStatus()',
        ],
      ]
      for (const args of rejected) expect(isStatementTimeoutLog(args)).toBe(false)
    })

    it('tolerates cyclic, deep and throwing evidence without accepting it', () => {
      const cyclic = new Error('a') as Error & { cause?: unknown }
      cyclic.cause = cyclic
      const deep = [1, 2, 3, 4, 5, 6].reduce<Error>(
        (inner) => Object.assign(new Error('wrap'), { cause: inner }),
        Object.assign(new Error('root'), { code: '57014' }),
      )
      const trap = new Error('trap')
      Object.defineProperty(trap, 'cause', {
        get() {
          throw new Error('getter')
        },
      })
      const fieldsTrap = {}
      Object.defineProperty(fieldsTrap, 'error', {
        get() {
          throw new Error('getter')
        },
      })
      expect(isStatementTimeoutLog(adapterLog(cyclic))).toBe(false)
      expect(isStatementTimeoutLog(adapterLog(deep))).toBe(false)
      expect(isStatementTimeoutLog(adapterLog(trap))).toBe(false)
      expect(isStatementTimeoutLog([fieldsTrap, '[Duron] Wait read failed'])).toBe(false)
    })

    it('table-lock readiness needs native Lock 0 AND real evidence from either site', () => {
      expect(lockReadyWithStatementTimeout(0, [])).toBe(false)
      expect(lockReadyWithStatementTimeout(1, [adapterLog()])).toBe(false)
      expect(lockReadyWithStatementTimeout('0', [adapterLog()])).toBe(false)
      expect(lockReadyWithStatementTimeout(0, [adapterLog()])).toBe(true)
      expect(lockReadyWithStatementTimeout(0, [waitFailedLog()])).toBe(true)
    })

    it('slow-SQL readiness ignores a job ID that merely contains 57014 (old text check accepted it)', () => {
      const uuidLog = [
        { jobId: 'a57014b2-0000-4000-8000-000000000000' },
        '[Duron] Wait read expired',
      ]
      expect(acceptedReadiness([uuidLog[0]])).toBe(true)
      expect(statementTimeoutObserved([uuidLog])).toBe(false)
      expect(statementTimeoutObserved([uuidLog, waitFailedLog()])).toBe(true)
    })
  })

  describe('virtual scheduler (test utility)', () => {
    it('fires timers in due-time order regardless of registration order, honouring cancellation', async () => {
      const vs = virtualScheduler()
      const order: string[] = []
      const late = vs.clock.timer(22_000)
      void late.promise.then(() => order.push('22s'))
      const early = vs.after(20_000, () => order.push('20s'))
      const cancelled = vs.clock.timer(10_000)
      void cancelled.promise.then(() => order.push('cancelled'))
      cancelled.cancel()
      await vs.run(early)
      expect(order).toEqual(['20s'])
      expect(vs.clock.now()).toBe(20_000)
      await vs.run(late.promise)
      expect(order).toEqual(['20s', '22s'])
    })

    it('reports a deadlock instead of hanging', async () => {
      const vs = virtualScheduler()
      expect(await vs.run(vs.never()).catch((error: Error) => error.message)).toBe(
        'virtual deadlock: work pending with no timers',
      )
    })
  })

  describe('bounded body steps (S0)', () => {
    it('returns values and rethrows the original error identity, including undefined', async () => {
      const vs = virtualScheduler()
      const body = new FixtureBody(vs.clock, 20_000)
      expect(await vs.run(body.step('value', () => vs.after(5, () => 7)))).toBe(7)
      const failure = new Error('original')
      expect(
        await vs.run(body.step('reject', () => Promise.reject(failure))).catch((e: unknown) => e),
      ).toBe(failure)
      let thrown: unknown = 'not thrown'
      await vs.run(
        body
          .step('undefined', () => Promise.reject(undefined))
          .catch((e: unknown) => {
            thrown = e
          }),
      )
      expect(thrown).toBeUndefined()
      expect(body.aborted).toBe(false)
    })

    it('a pending step expires at the body deadline, aborts the body and later steps never start', async () => {
      const vs = virtualScheduler()
      const body = new FixtureBody(vs.clock, 20_000)
      let laterStarted = 0
      const error = await vs.run(
        (async () => {
          await body.step('holding', () => vs.never())
          await body.step('inherited timeout', () => {
            laterStarted++
            return 1
          })
        })().catch((e: unknown) => e),
      )
      expect(error).toBeInstanceOf(FixtureBodyTimeout)
      expect((error as FixtureBodyTimeout).step).toBe('holding')
      expect(vs.clock.now()).toBe(20_000)
      expect(laterStarted).toBe(0)
      expect(body.aborted).toBe(true)
      expect(body.record().pending).toEqual(['holding'])
      const refused = await body
        .step('after abort', () => {
          laterStarted++
          return 1
        })
        .catch((e: unknown) => e)
      expect(refused).toBeInstanceOf(FixtureBodyAborted)
      expect(laterStarted).toBe(0)
    })

    it('an eventually-style loop stops issuing queries once its pending query expires the body', async () => {
      const vs = virtualScheduler()
      const body = new FixtureBody(vs.clock, 20_000)
      let queries = 0
      // Model of the unchanged cooperative eventually(check, 500): the check issues one native
      // query per iteration through body.step. A pending query cannot be bounded by the 500ms
      // parameter (cooperative), only by the body deadline.
      const loop = async () => {
        const end = vs.clock.now() + 500
        while (!(await body.step('lock-wait query', () => (queries++, vs.never<number>())))) {
          if (vs.clock.now() >= end) throw new Error('exceeded')
          await vs.after(5, () => undefined)
        }
      }
      const error = await vs.run(loop().catch((e: unknown) => e))
      expect(error).toBeInstanceOf(FixtureBodyTimeout)
      expect(queries).toBe(1)
      expect(vs.clock.now()).toBe(20_000)
    })

    it('checks the deadline at settlement: a result consumed after the bound fails', async () => {
      const vs = virtualScheduler()
      const body = new FixtureBody(vs.clock, 2_000)
      const error = await vs.run(
        body
          .step('late zero', async () => {
            vs.jump(2_100) // clock passes the bound before the bound timer reaction runs
            return 0
          })
          .catch((e: unknown) => e),
      )
      expect(error).toBeInstanceOf(FixtureBodyTimeout)
      expect(body.record().pending).toEqual([])
      expect(body.record().late).toEqual([
        expect.objectContaining({ step: 'late zero', status: 'ok', kind: 'settled-after-bound' }),
      ])
    })

    it('records a late settlement of a pending step after the body expired', async () => {
      const vs = virtualScheduler()
      const body = new FixtureBody(vs.clock, 1_000)
      const slow = vs.after(3_000, () => 'eventually')
      await vs.run(body.step('client.start', () => slow).catch(() => undefined))
      await vs.run(slow)
      await vs.run(vs.after(0, () => undefined))
      expect(body.record().late).toEqual([
        expect.objectContaining({ step: 'client.start', status: 'ok', at: 3_000 }),
      ])
    })

    it('a step started after the deadline already passed never calls its start function', async () => {
      const vs = virtualScheduler()
      const body = new FixtureBody(vs.clock, 100)
      vs.jump(150)
      let started = 0
      const error = await body.step('getJobStatus', () => (started++, 1)).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(FixtureBodyTimeout)
      expect(started).toBe(0)
    })
  })

  describe('bounded lock gate (S2)', () => {
    it('resolves once the lock is acquired before the bound', async () => {
      const vs = virtualScheduler()
      const locked = vs.after(30, () => undefined)
      await vs.run(awaitLockGate({ clock: vs.clock, locked, holding: vs.never(), boundMs: 5_000 }))
      expect(vs.clock.now()).toBe(30)
    })

    it('fails with the real cause when holding rejects before the lock', async () => {
      const vs = virtualScheduler()
      const begin = new Error('BEGIN failed')
      const holding = vs.after(10, () => Promise.reject(begin))
      const error = (await vs
        .run(awaitLockGate({ clock: vs.clock, locked: vs.never(), holding, boundMs: 5_000 }))
        .catch((e: unknown) => e)) as Error
      expect(error.message).toContain('settled before acquiring the table lock')
      expect(error.cause).toBe(begin)
    })

    it('fails when holding resolves before the lock (unexpected settlement)', async () => {
      const vs = virtualScheduler()
      const holding = vs.after(10, () => 'committed')
      const error = (await vs
        .run(awaitLockGate({ clock: vs.clock, locked: vs.never(), holding, boundMs: 5_000 }))
        .catch((e: unknown) => e)) as Error
      expect(error.message).toContain('settled before acquiring the table lock')
    })

    it('is bounded: neither lock nor holding settles -> fails at exactly the bound', async () => {
      const vs = virtualScheduler()
      const error = (await vs
        .run(
          awaitLockGate({
            clock: vs.clock,
            locked: vs.never(),
            holding: vs.never(),
            boundMs: 5_000,
          }),
        )
        .catch((e: unknown) => e)) as Error
      expect(error.message).toContain('5000ms')
      expect(vs.clock.now()).toBe(5_000)
    })

    it('observes a holding rejection that arrives after the gate passed (no unhandled rejection)', async () => {
      const vs = virtualScheduler()
      const holding = vs.after(50, () => Promise.reject(new Error('late COMMIT failure')))
      await vs.run(
        awaitLockGate({ clock: vs.clock, locked: Promise.resolve(), holding, boundMs: 5_000 }),
      )
      // No handler is attached here: only the gate's own observation prevents an unhandled
      // rejection, which Bun would report as a test error.
      await vs.run(vs.after(100, () => undefined))
    })
  })

  // ---------------------------------------------------------------------------------------------
  // Finalizer (S3)
  // ---------------------------------------------------------------------------------------------

  type Scheduler = ReturnType<typeof virtualScheduler>
  const zeroRow = (): { count: number; sampled_at: string; sessions: unknown[] } => ({
    count: 0,
    sampled_at: 't',
    sessions: [],
  })
  const nonzeroRow = (pid = 42) => ({
    count: 1,
    sampled_at: 't',
    sessions: [{ pid, state: 'idle' }],
  })

  function harness(vs: Scheduler, overrides: Partial<FinalizeInput> = {}) {
    const calls: string[] = []
    const reports: string[] = []
    const observer = {
      fresh: async () => (calls.push('fresh'), zeroRow()),
      catalogHas: async () => (calls.push('catalog'), true),
      close: async () => {
        calls.push('observer.close')
      },
    }
    const input: FinalizeInput = {
      clock: vs.clock,
      deadline: 54_000,
      database: 'owned_db',
      primary: undefined,
      release: () => {
        calls.push('release')
      },
      holding: Promise.resolve(),
      stop: async () => {
        calls.push('stop')
      },
      endBlocker: async () => {
        calls.push('blocker')
      },
      sample: async () => (calls.push('sample'), zeroRow()),
      endAdmin: async () => {
        calls.push('admin')
      },
      openObserver: () => (calls.push('observer.open'), observer),
      drop: async () => {
        calls.push('drop')
      },
      report: (line) => {
        calls.push('report')
        reports.push(line)
      },
      ...overrides,
    }
    return { input, calls, reports, observer }
  }

  const failureSteps = (outcome: Awaited<ReturnType<typeof finalizeNativeFixture>>) =>
    outcome.failures.map((f) => f.step)

  describe('finalizer ordering, success and primary preservation (S3)', () => {
    it('clean case: original order, strict fresh zero before drop, observer closed, silent', async () => {
      const vs = virtualScheduler()
      const h = harness(vs)
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(h.calls).toEqual([
        'release',
        'stop',
        'blocker',
        'sample',
        'admin',
        'observer.open',
        'fresh',
        'drop',
        'observer.close',
      ])
      expect(outcome.boundary).toBe('original')
      expect(outcome.dropState).toBe('confirmed')
      expect(outcome.dropped).toBe(true)
      expect(h.reports).toEqual([])
      expect(() => throwFixtureOutcome(outcome)).not.toThrow()
    })

    it('releases the JS gate before awaiting holding', async () => {
      const vs = virtualScheduler()
      let release!: () => void
      const holding = new Promise<void>((resolve) => {
        release = resolve
      })
      const h = harness(vs, { holding, release: () => release() })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.failures).toEqual([])
      expect(vs.clock.now()).toBe(0)
    })

    it('a 20s successful stop is supported (the diagnostic 6s ceiling is not a contract)', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, { stop: () => vs.after(20_000, () => true) })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.failures).toEqual([])
      expect(outcome.dropState).toBe('confirmed')
      expect(vs.clock.now()).toBe(20_000)
    })

    it('rethrows a sole primary with identical identity, including undefined and falsy values', async () => {
      for (const value of [new Error('primary'), undefined, 0, '']) {
        const vs = virtualScheduler()
        const h = harness(vs, { primary: { value } })
        const outcome = await vs.run(finalizeNativeFixture(h.input))
        let thrown: unknown = 'nothing'
        try {
          throwFixtureOutcome(outcome)
        } catch (error) {
          thrown = error
        }
        expect(Object.is(thrown, value)).toBe(true)
        expect(h.calls).not.toContain('drop')
        expect(outcome.dropState).toBe('not-started:primary failure')
        // DB identity and drop state are reported separately, never written onto the primary.
        expect(h.reports.at(-1)).toContain('owned_db')
      }
    })

    it('primary plus cleanup failures: AggregateError with the primary first and labelled steps', async () => {
      const vs = virtualScheduler()
      const primary = new Error('body failure')
      const stopError = new Error('stop failed')
      const h = harness(vs, {
        primary: { value: primary },
        stop: async () => {
          throw stopError
        },
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      let thrown: unknown
      try {
        throwFixtureOutcome(outcome)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(AggregateError)
      const errors = (thrown as AggregateError).errors
      expect(errors[0]).toBe(primary)
      expect(errors[1]).toBeInstanceOf(FixtureCleanupError)
      expect((errors[1] as FixtureCleanupError).step).toBe('client.stop')
      expect((errors[1] as FixtureCleanupError).cause).toBe(stopError)
      expect((errors[1] as FixtureCleanupError).database).toBe('owned_db')
      expect((thrown as AggregateError).message).toContain('owned_db')
      expect(primary.message).toBe('body failure')
    })

    it('a sole cleanup failure is thrown labelled, with the original cause', async () => {
      const vs = virtualScheduler()
      const adminError = new Error('admin end failed')
      const h = harness(vs, {
        endAdmin: async () => {
          throw adminError
        },
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      let thrown: unknown
      try {
        throwFixtureOutcome(outcome)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(FixtureCleanupError)
      expect((thrown as FixtureCleanupError).cause).toBe(adminError)
      expect(h.calls).not.toContain('drop')
    })
  })

  describe('finalizer under rejection (S3)', () => {
    for (const step of ['stop', 'endBlocker', 'sample', 'endAdmin'] as const) {
      it(`${step} rejects: later independent steps still run and nothing is dropped`, async () => {
        const vs = virtualScheduler()
        const h = harness(vs)
        const original = h.input[step]!
        h.input[step] = (async () => {
          await original()
          throw new Error(`${step} failed`)
        }) as never
        const outcome = await vs.run(finalizeNativeFixture(h.input))
        expect(h.calls).toEqual(expect.arrayContaining(['stop', 'blocker', 'sample', 'admin']))
        expect(h.calls).not.toContain('drop')
        expect(outcome.failures).toHaveLength(1)
        expect(outcome.dropped).toBe(false)
      })
    }

    it('a holding rejection is a failure (not swallowed): cause kept, no drop', async () => {
      const vs = virtualScheduler()
      const holdingError = new Error('holder transaction failed')
      const holding = Promise.reject(holdingError)
      holding.catch(() => undefined)
      const h = harness(vs, { holding })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['holding'])
      expect(outcome.failures[0]!.error).toBe(holdingError)
      expect(outcome.boundary).not.toBe('original')
      expect(h.calls).not.toContain('drop')
      expect(h.calls).toEqual(expect.arrayContaining(['stop', 'blocker', 'sample', 'admin']))
    })

    it('a holding rejection identical to the primary is kept once (primary not erased)', async () => {
      const vs = virtualScheduler()
      const holdingError = new Error('holder transaction failed')
      const holding = Promise.reject(holdingError)
      holding.catch(() => undefined)
      const h = harness(vs, { holding, primary: { value: holdingError } })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.failures[0]).toMatchObject({ step: 'holding', duplicateOfPrimary: true })
      let thrown: unknown
      try {
        throwFixtureOutcome(outcome)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBe(holdingError)
    })

    it('a holding rejection already carried as the lock-gate primary cause is not repeated', async () => {
      const vs = virtualScheduler()
      const holdingError = new Error('BEGIN failed')
      const holding = Promise.reject(holdingError)
      holding.catch(() => undefined)
      const gateError = new Error('Blocker transaction settled before acquiring the table lock', {
        cause: holdingError,
      })
      const h = harness(vs, { holding, primary: { value: gateError } })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.failures).toEqual([
        expect.objectContaining({ step: 'holding', error: holdingError, duplicateOfPrimary: true }),
      ])
      let thrown: unknown
      try {
        throwFixtureOutcome(outcome)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBe(gateError)
      expect(h.calls).not.toContain('drop')
    })

    it('internal faults (release, openObserver, invalid snapshot) never skip later obligations', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, {
        release: () => {
          throw new Error('release threw')
        },
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(h.calls).toEqual(expect.arrayContaining(['stop', 'blocker', 'sample', 'admin']))
      expect(failureSteps(outcome)).toContain('release')
      expect(h.calls).not.toContain('drop')

      const vs2 = virtualScheduler()
      const h2 = harness(vs2, {
        openObserver: () => {
          throw new Error('observer construction failed')
        },
      })
      const outcome2 = await vs2.run(finalizeNativeFixture(h2.input))
      expect(failureSteps(outcome2)).toEqual(['observer.open'])
      expect(h2.calls).toContain('admin')
      expect(h2.calls).not.toContain('drop')

      const vs3 = virtualScheduler()
      const h3 = harness(vs3, { sample: async () => ({ count: '0' }) })
      const outcome3 = await vs3.run(finalizeNativeFixture(h3.input))
      expect(failureSteps(outcome3)).toEqual(['first sample'])
      expect(h3.calls).toContain('admin')
      expect(h3.calls).not.toContain('drop')
    })
  })

  describe('finalizer under pending work (S3)', () => {
    const pendingCases: [keyof FinalizeInput, string, number][] = [
      ['holding', 'holding', 3_000],
      ['stop', 'client.stop', 22_000],
      ['endBlocker', 'blocker.end', 6_000],
      ['sample', 'first sample', 2_500],
      ['endAdmin', 'admin.end', 6_000],
    ]
    for (const [key, step, cap] of pendingCases) {
      it(`${step} never settles: bounded at ${cap}ms, later obligations still start, no drop`, async () => {
        const vs = virtualScheduler()
        const h = harness(vs)
        if (key === 'holding') h.input.holding = vs.never()
        else
          (h.input as unknown as Record<string, unknown>)[key] = () => {
            h.calls.push(`${step} (pending)`)
            return vs.never()
          }
        const outcome = await vs.run(finalizeNativeFixture(h.input))
        expect(failureSteps(outcome)).toEqual([step])
        expect(outcome.steps.find((s) => s.step === step)).toMatchObject({
          status: 'expired',
          boundMs: cap,
        })
        // Every independent obligation was started exactly once (normally or as the pending one).
        for (const [normal, pending] of [
          ['stop', 'client.stop (pending)'],
          ['blocker', 'blocker.end (pending)'],
          ['sample', 'first sample (pending)'],
          ['admin', 'admin.end (pending)'],
        ]) {
          expect(h.calls.filter((c) => c === normal || c === pending)).toHaveLength(1)
        }
        expect(h.calls[0]).toBe('release')
        expect(h.calls).not.toContain('drop')
        if (['holding', 'client.stop', 'blocker.end'].includes(step)) {
          expect(outcome.boundary).not.toBe('original')
        }
      })
    }

    it('stop beyond its 22s observation fails and retains; its late success is recorded', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, {
        stop: () => vs.after(23_000, () => true),
        endBlocker: () => vs.after(2_000, () => undefined),
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['client.stop'])
      expect(outcome.late).toEqual([
        expect.objectContaining({ step: 'client.stop', status: 'ok', at: 23_000 }),
      ])
      expect(outcome.dropState).toBe('not-started:cleanup failure')
    })

    it('an exhausted deadline still starts every close, with zero-length observation', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, {
        deadline: 1_000,
        stop: () => (h.calls.push('stop'), vs.never()),
        endBlocker: () => (h.calls.push('blocker'), vs.never()),
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(h.calls).toEqual(expect.arrayContaining(['stop', 'blocker', 'sample', 'admin']))
      expect(failureSteps(outcome)).toEqual(['client.stop', 'blocker.end'])
      expect(h.calls).not.toContain('drop')
    })

    it('checks the deadline at settlement: a sample consumed after its bound fails', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, {
        sample: async () => {
          vs.jump(2_600) // passes the 2.5s bound before the bound timer reaction runs
          return zeroRow()
        },
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['first sample'])
      expect(outcome.steps.find((s) => s.step === 'first sample')!.status).toBe('expired')
      expect(outcome.late).toEqual([
        expect.objectContaining({
          step: 'first sample',
          status: 'ok',
          kind: 'settled-after-bound',
        }),
      ])
      expect(h.calls).not.toContain('drop')
    })
  })

  describe('bounded zero and reporting (S3)', () => {
    it('transient nonzero reaching zero inside 2s: report BEFORE drop, then strict fresh zero and drop', async () => {
      const vs = virtualScheduler()
      const rows = [nonzeroRow(7), nonzeroRow(7), zeroRow()]
      const h = harness(vs, { sample: async () => (h.calls.push('sample'), rows.shift()!) })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.failures).toEqual([])
      expect(outcome.first!.count).toBe(1)
      expect(outcome.zeroReached).toBe(true)
      expect(h.calls.indexOf('report')).toBeGreaterThan(h.calls.indexOf('admin'))
      expect(h.calls.indexOf('report')).toBeLessThan(h.calls.indexOf('drop'))
      const report = JSON.parse(h.reports[0]!.replace(/^\[wait-native-fixture\] /, ''))
      expect(report).toMatchObject({
        event: 'first-nonzero',
        database: 'owned_db',
        zeroReached: true,
      })
      expect(report.first.sessions).toEqual([{ pid: 7, state: 'idle' }])
      expect(JSON.stringify(report)).not.toContain('benign')
    })

    it('persistent nonzero: bounded-zero failure within 2s with first/last identities; no drop', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, { sample: async () => (h.calls.push('sample'), nonzeroRow(9)) })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['bounded zero'])
      expect(vs.clock.now()).toBeLessThanOrEqual(2_000)
      expect(outcome.followups.length).toBeGreaterThan(1)
      expect(h.calls).toContain('admin')
      expect(h.calls).not.toContain('drop')
      expect(h.reports[0]).toContain('"event":"first-nonzero"')
      expect(h.reports.at(-1)).toContain('"event":"fixture-cleanup"')
    })

    it('a follow-up that advances past the 2s window and returns zero does NOT pass', async () => {
      const vs = virtualScheduler()
      let calls = 0
      const h = harness(vs, {
        sample: async () => {
          calls++
          if (calls === 1) return nonzeroRow()
          vs.jump(2_100)
          return zeroRow()
        },
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      // v2: the late observation is its own failure; the summary does not claim sessions persisted.
      expect(failureSteps(outcome)).toEqual(['bounded zero sample', 'bounded zero'])
      expect(outcome.zeroReached).toBe(false)
      expect(h.calls).not.toContain('drop')
    })

    it('a pending follow-up query is bounded by the remaining 2s window', async () => {
      const vs = virtualScheduler()
      let calls = 0
      const h = harness(vs, {
        sample: () => (++calls === 1 ? Promise.resolve(nonzeroRow()) : vs.never()),
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['bounded zero sample', 'bounded zero'])
      expect(vs.clock.now()).toBe(2_000)
      expect(h.calls).toContain('admin')
    })

    it('a failed first-nonzero report is a fixture failure and prevents the drop', async () => {
      const vs = virtualScheduler()
      const rows = [nonzeroRow(), zeroRow()]
      const h = harness(vs, {
        sample: async () => rows.shift()!,
        report: () => {
          throw new Error('stderr closed')
        },
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['report first-nonzero', 'report final'])
      expect(h.calls).not.toContain('drop')
      expect(h.calls).toContain('admin')
    })

    it('hostile session values are serialized safely and do not bypass cleanup', async () => {
      const vs = virtualScheduler()
      const hostile: Record<string, unknown> = { big: 10n }
      hostile['self'] = hostile
      Object.defineProperty(hostile, 'trap', {
        enumerable: true,
        get() {
          throw new Error('getter')
        },
      })
      const rows = [{ count: 1, sampled_at: 't', sessions: [hostile] }, zeroRow()]
      const h = harness(vs, { sample: async () => rows.shift()! })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.failures).toEqual([])
      expect(h.reports[0]).toContain('[circular]')
      expect(h.calls).toContain('drop')
    })
  })

  describe('strict fresh zero and honest drop states (S3)', () => {
    it('observer sees the target nonzero for the whole window: no drop, observer still closed', async () => {
      const vs = virtualScheduler()
      const h = harness(vs)
      h.observer.fresh = async () => (h.calls.push('fresh'), nonzeroRow())
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['fresh zero'])
      expect(outcome.dropState).toBe('not-started:fresh zero not observed')
      expect(h.calls).not.toContain('drop')
      expect(h.calls.at(-2)).toBe('observer.close')
    })

    it('target departs within the fresh window: drop proceeds', async () => {
      const vs = virtualScheduler()
      const h = harness(vs)
      const rows = [nonzeroRow(), zeroRow()]
      h.observer.fresh = async () => rows.shift()!
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.failures).toEqual([])
      expect(outcome.fresh).toHaveLength(2)
      expect(outcome.dropState).toBe('confirmed')
    })

    it('pending fresh query: bounded, observer closed, no drop', async () => {
      const vs = virtualScheduler()
      const h = harness(vs)
      h.observer.fresh = () => vs.never()
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['fresh zero sample', 'fresh zero'])
      expect(h.calls).toContain('observer.close')
      expect(h.calls).not.toContain('drop')
    })

    it('a generic drop error is unknown (never "retained"), with catalog presence recorded', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, {
        drop: async () => {
          throw new Error('Command failed: docker exec dropdb: connection lost')
        },
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.dropState).toBe('unknown:error; catalog present at 0ms')
      expect(outcome.dropped).toBe(false)
      expect(failureSteps(outcome)).toEqual(['deleteDb'])
    })

    it('positive refusal text is "refused"; catalog absence is observed, not our confirmed drop', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, {
        drop: async () => {
          throw new Error('dropdb: error: database "owned_db" is being accessed by other users')
        },
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.dropState).toBe('refused; catalog present at 0ms')

      const vs2 = virtualScheduler()
      const h2 = harness(vs2, {
        drop: async () => {
          throw new Error('Command failed: unexpected EOF')
        },
      })
      h2.observer.catalogHas = async () => false
      const outcome2 = await vs2.run(finalizeNativeFixture(h2.input))
      expect(outcome2.dropState).toBe('unknown:error; catalog absent at 0ms')
      expect(outcome2.dropped).toBe(false)
    })

    it('a drop timeout is unknown:timeout; its late fulfillment before the report is reflected', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, { drop: () => vs.after(9_000, () => undefined) })
      h.observer.close = () => vs.after(2_000, () => undefined)
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.dropState).toBe(
        'unknown:timeout; catalog present at 8000ms; our drop confirmed late at 9000ms',
      )
      expect(outcome.late).toEqual([
        expect.objectContaining({ step: 'deleteDb', status: 'ok', kind: 'late', at: 9_000 }),
      ])
      expect(failureSteps(outcome)).toEqual(['deleteDb'])
    })

    it('confirmed drop followed by observer-close failure keeps the dropped state', async () => {
      const vs = virtualScheduler()
      const h = harness(vs)
      h.observer.close = async () => {
        throw new Error('observer end failed')
      }
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.dropState).toBe('confirmed')
      expect(outcome.dropped).toBe(true)
      expect(failureSteps(outcome)).toEqual(['observer.close'])
      expect(h.reports.at(-1)).toContain('"dropState":"confirmed"')
    })

    it('insufficient budget: no fresh-zero observer, or no drop start, and the DB is retained', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, { deadline: 7_999 })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.dropState).toBe('not-started:insufficient budget')
      expect(h.calls).not.toContain('observer.open')

      const vs2 = virtualScheduler()
      const h2 = harness(vs2, { deadline: 13_999 })
      const outcome2 = await vs2.run(finalizeNativeFixture(h2.input))
      expect(outcome2.dropState).toBe('not-started:insufficient budget')
      expect(h2.calls).toContain('fresh')
      expect(h2.calls).not.toContain('drop')
      expect(h2.calls).toContain('observer.close')

      const vs3 = virtualScheduler()
      const h3 = harness(vs3, { deadline: 14_000 })
      expect((await vs3.run(finalizeNativeFixture(h3.input))).dropState).toBe('confirmed')
    })
  })

  // Source: 5c29001:packages/duron/test/wait-native.test.ts lines 182-192. Re-encodes the accepted
  // finalizer order and semantics over the same fakes.
  const acceptedFinally = async (o: FinalizeInput) => {
    o.release?.()
    await o.holding?.catch(() => undefined)
    await o.stop()
    await o.endBlocker?.()
    const remaining = (await o.sample()) as { count: number }
    if (remaining.count !== 0)
      throw new Error(`expect(received).toBe(0): received ${remaining.count}`)
    await o.endAdmin()
    await o.drop()
  }

  describe('source-derived reference: the accepted sequential finally', () => {
    it('masks the body primary and skips admin close and drop when the count throws', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, { sample: async () => nonzeroRow() })
      const primary = new Error('body failure')
      const thrown = await vs
        .run(
          (async () => {
            try {
              throw primary
            } finally {
              await acceptedFinally(h.input)
            }
          })(),
        )
        .catch((e: unknown) => e)
      expect(thrown).not.toBe(primary)
      expect(h.calls).not.toContain('admin')

      const vs2 = virtualScheduler()
      const h2 = harness(vs2, { sample: async () => nonzeroRow() })
      const outcome = await vs2.run(
        finalizeNativeFixture({ ...h2.input, primary: { value: primary } }),
      )
      expect(outcome.primary!.value).toBe(primary)
      expect(h2.calls).toContain('admin')
    })

    it('stalls behind a pending holding or stop; the repaired finalizer bounds and continues', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, { stop: () => vs.never() })
      expect(await vs.run(acceptedFinally(h.input)).catch((e: Error) => e.message)).toBe(
        'virtual deadlock: work pending with no timers',
      )
      expect(h.calls).not.toContain('admin')

      const vs2 = virtualScheduler()
      const h2 = harness(vs2, { stop: () => vs2.never() })
      await vs2.run(finalizeNativeFixture(h2.input))
      expect(h2.calls).toContain('admin')
    })

    it('swallowed a holding rejection; the repaired finalizer reports it', async () => {
      const vs = virtualScheduler()
      const holding = Promise.reject(new Error('holder failed'))
      holding.catch(() => undefined)
      const h = harness(vs, { holding })
      await vs.run(acceptedFinally(h.input))
      expect(h.calls).toContain('drop') // accepted code dropped despite the holder failure

      const vs2 = virtualScheduler()
      const h2 = harness(vs2, { holding })
      const outcome = await vs2.run(finalizeNativeFixture(h2.input))
      expect(failureSteps(outcome)).toEqual(['holding'])
      expect(h2.calls).not.toContain('drop')
    })
  })

  // ---------------------------------------------------------------------------------------------
  // v2 corrections (SOURCE-REVIEW1): each case below failed or was uncovered against v1.
  // ---------------------------------------------------------------------------------------------

  const thrownBy = (outcome: Awaited<ReturnType<typeof finalizeNativeFixture>>) => {
    try {
      throwFixtureOutcome(outcome)
    } catch (error) {
      return error
    }
    return 'nothing thrown'
  }

  describe('v2: independent failures are never coalesced by equal primitives or absent causes', () => {
    for (const [label, primary, holdingFailure] of [
      ['unrelated Error without cause + holding rejects undefined', new Error('body'), undefined],
      ['primary 0 + holding rejects 0', 0, 0],
      ['primary undefined + holding rejects undefined', undefined, undefined],
    ] as const) {
      it(label, async () => {
        const vs = virtualScheduler()
        const holding = Promise.reject(holdingFailure)
        holding.catch(() => undefined)
        const h = harness(vs, { holding, primary: { value: primary } })
        const outcome = await vs.run(finalizeNativeFixture(h.input))
        expect(outcome.failures[0]).toMatchObject({ step: 'holding' })
        expect(outcome.failures[0]!.duplicateOfPrimary).toBeUndefined()
        const thrown = thrownBy(outcome) as AggregateError
        expect(thrown).toBeInstanceOf(AggregateError)
        expect(Object.is(thrown.errors[0], primary)).toBe(true)
        expect((thrown.errors[1] as FixtureCleanupError).cause).toBe(holdingFailure)
        expect('cause' in (thrown.errors[1] as object)).toBe(true)
      })
    }

    it('the identical holding Error object, or the lock-gate cause object, is still de-duplicated', async () => {
      const vs = virtualScheduler()
      const holdingError = new Error('BEGIN failed')
      const holding = Promise.reject(holdingError)
      holding.catch(() => undefined)
      const h = harness(vs, { holding, primary: { value: holdingError } })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(thrownBy(outcome)).toBe(holdingError)
    })
  })

  describe('v2: unavailable, late or invalid follow-up evidence is not reported as persistent sessions', () => {
    it('a rejecting bounded-zero follow-up keeps its original error and wording says unavailable', async () => {
      const vs = virtualScheduler()
      const queryError = new Error('admin connection lost')
      let calls = 0
      const h = harness(vs, {
        sample: async () => {
          if (++calls === 1) return nonzeroRow()
          throw queryError
        },
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['bounded zero sample', 'bounded zero'])
      expect(outcome.failures[0]!.error).toBe(queryError)
      const summary = outcome.failures[1]!.error as Error
      expect(summary.message).toContain('unavailable')
      expect(summary.message).not.toContain('still had sessions')
      expect(h.calls).not.toContain('drop')
    })

    it('a follow-up settling after the window keeps its late error as the timeout cause', async () => {
      const vs = virtualScheduler()
      const late = new Error('late failure')
      let calls = 0
      const h = harness(vs, {
        sample: async () => {
          if (++calls === 1) return nonzeroRow()
          vs.jump(2_100)
          throw late
        },
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      const timeout = outcome.failures[0]!.error as FixtureObservationTimeout
      expect(outcome.failures[0]!.step).toBe('bounded zero sample')
      expect(timeout).toBeInstanceOf(FixtureObservationTimeout)
      expect(timeout.settledAfterBound).toBe(true)
      expect(timeout.cause).toBe(late)
    })

    it('a pending fresh-zero query is unavailable evidence, not "fresh zero not observed" sessions', async () => {
      const vs = virtualScheduler()
      const h = harness(vs)
      h.observer.fresh = () => vs.never()
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['fresh zero sample', 'fresh zero'])
      expect((outcome.failures[1]!.error as Error).message).toContain('unavailable')
      expect(outcome.drop.attempt).toBe('not-started')
    })

    it('malformed fresh evidence is a failed precondition (not "pending")', async () => {
      const vs = virtualScheduler()
      const h = harness(vs)
      h.observer.fresh = async () => ({ count: 1, sampled_at: 't', sessions: [] })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.drop).toMatchObject({ attempt: 'not-started' })
      expect(outcome.drop.reason).not.toContain('pending')
      expect(failureSteps(outcome)).toEqual(['fresh zero sample', 'fresh zero'])
      expect(h.calls).not.toContain('drop')
    })

    it('a snapshot whose count disagrees with its identities is invalid evidence', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, {
        sample: async () => ({ count: 2, sampled_at: 't', sessions: [{ pid: 1 }] }),
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['first sample'])
      expect(h.calls).not.toContain('drop')
    })
  })

  describe('v2: drop and catalog evidence keeps time, cause and later confirmation', () => {
    it('a drop that times out but fulfills before the final report is reflected, failure kept', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, { drop: () => vs.after(9_000, () => undefined) })
      h.observer.close = () => vs.after(2_000, () => undefined)
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['deleteDb'])
      expect(outcome.drop).toMatchObject({
        attempt: 'unknown',
        reason: 'timeout',
        catalog: { present: true, at: 8_000 },
        lateConfirmedAt: 9_000,
      })
      expect(outcome.dropped).toBe(true)
      expect(outcome.dropState).toContain('catalog present at 8000ms')
      expect(outcome.dropState).toContain('confirmed late at 9000ms')
      expect(h.reports.at(-1)).toContain('confirmed late at 9000ms')
    })

    it('catalog absence is an observation, not proof that our refused drop deleted the DB', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, {
        drop: async () => {
          throw new Error('dropdb: database "owned_db" is being accessed by other users')
        },
      })
      h.observer.catalogHas = async () => false
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.drop).toMatchObject({ attempt: 'refused', catalog: { present: false } })
      expect(outcome.dropped).toBe(false)
      expect(outcome.dropState).toContain('catalog absent at')
    })

    for (const [label, catalogHas, expected] of [
      ['rejects', () => Promise.reject(new Error('observer lost')), 'unavailable'],
      ['returns a non-boolean', async () => 'yes', 'unavailable'],
    ] as const) {
      it(`a catalog probe that ${label} is recorded as unavailable with its cause`, async () => {
        const vs = virtualScheduler()
        const h = harness(vs, {
          drop: async () => {
            throw new Error('Command failed: unexpected EOF')
          },
        })
        h.observer.catalogHas = catalogHas as never
        const outcome = await vs.run(finalizeNativeFixture(h.input))
        expect(outcome.drop.catalog?.present).toBe(expected)
        expect(failureSteps(outcome)).toEqual(['deleteDb', 'catalog probe'])
        expect(outcome.dropState).toContain('catalog unavailable at')
      })
    }

    it('without budget for the probe the catalog is recorded as not probed', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, { deadline: 14_000, drop: () => vs.after(8_100, () => undefined) })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.drop.catalog?.present).toBe('not probed')
    })

    it('a drop that settles ok after its bound but before consumption is confirmed-after-bound', async () => {
      const vs = virtualScheduler()
      const h = harness(vs, {
        drop: async () => {
          vs.jump(8_100)
        },
      })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.drop.attempt).toBe('confirmed-after-bound')
      expect(outcome.dropped).toBe(true)
      expect(failureSteps(outcome)).toEqual(['deleteDb'])
    })

    it('a drop that expires and later rejects stays unknown and keeps the late error', async () => {
      const vs = virtualScheduler()
      const late = new Error('late drop failure')
      const h = harness(vs, { drop: () => vs.after(9_000, () => Promise.reject(late)) })
      h.observer.close = () => vs.after(2_000, () => undefined)
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.drop).toMatchObject({ attempt: 'unknown', reason: 'timeout' })
      expect(outcome.dropped).toBe(false)
      expect(outcome.late).toEqual([
        expect.objectContaining({ step: 'deleteDb', status: 'error', error: late }),
      ])
    })
  })

  describe('v2: observation edges', () => {
    it('exact-bound tie: an operation timer created before the bound timer is in time', async () => {
      const vs = virtualScheduler()
      const op = vs.after(100, () => 'value')
      const outcome = await vs.run(observe(vs.clock, () => op, 100))
      expect(outcome).toMatchObject({ status: 'ok', value: 'value', at: 100 })
    })

    it('exact-bound tie: an operation timer created after the bound timer fails the observation (safe direction) and is recorded late', async () => {
      const vs = virtualScheduler()
      const lates: unknown[] = []
      // start() defers creating its timer to a microtask, i.e. after observe created the bound timer.
      const outcome = await vs.run(
        observe(vs.clock, () => Promise.resolve().then(() => vs.after(100, () => 'value')), 100, {
          onLate: (late, kind) => lates.push({ ...late, kind }),
        }),
      )
      expect(outcome).toMatchObject({ status: 'expired', settled: undefined })
      await vs.run(vs.after(1, () => undefined))
      expect(lates).toEqual([expect.objectContaining({ status: 'ok', at: 100, kind: 'late' })])
    })

    it('a synchronous throw from start is an error observation, also inside a body step', async () => {
      const vs = virtualScheduler()
      const failure = new Error('sync')
      expect(
        await vs.run(
          observe(
            vs.clock,
            () => {
              throw failure
            },
            100,
          ),
        ),
      ).toMatchObject({ status: 'error', error: failure })
      const body = new FixtureBody(vs.clock, 1_000)
      expect(
        await vs.run(
          body
            .step('sync', () => {
              throw failure
            })
            .catch((e: unknown) => e),
        ),
      ).toBe(failure)
    })

    it('a body step that fails after its bound keeps the late error as the timeout cause', async () => {
      const vs = virtualScheduler()
      const body = new FixtureBody(vs.clock, 1_000)
      const late = new Error('late body failure')
      const error = (await vs.run(
        body
          .step('late', async () => {
            vs.jump(1_100)
            throw late
          })
          .catch((e: unknown) => e),
      )) as FixtureBodyTimeout
      expect(error).toBeInstanceOf(FixtureBodyTimeout)
      expect(error.cause).toBe(late)
    })

    it('no stale pending entry when the late settlement races the step continuation', async () => {
      // Invariant check: the operation is resolved N microtask hops after the BOUND timer fires. In
      // every ordering the result is either in time, or late with no pending entry left behind.
      // With the current microtask ordering the stale-entry window is not reachable from here, so
      // this does not discriminate the add-after-observe mutant (mutants-v2.log, W); observe's
      // synchronous onPending keeps the ordering by construction.
      for (let hops = 0; hops <= 40; hops++) {
        const vs = virtualScheduler()
        let resolveOp!: (value: string) => void
        const op = new Promise<string>((resolve) => {
          resolveOp = resolve
        })
        const clock: Clock = {
          now: vs.clock.now,
          timer(ms) {
            const timer = vs.clock.timer(ms)
            void timer.promise.then(async () => {
              for (let i = 0; i < hops; i++) await Promise.resolve()
              resolveOp('v')
            })
            return timer
          },
        }
        const body = new FixtureBody(clock, 100)
        const result = await vs.run(body.step('raced', () => op).catch((e: unknown) => e))
        await vs.run(vs.after(1, () => undefined))
        const record = body.record()
        expect(record.pending).toEqual([])
        if (result !== 'v') expect(record.late).toHaveLength(1)
      }
    })

    it('the lock-gate timer is cancelled even when locked rejects', async () => {
      const vs = virtualScheduler()
      const error = await vs
        .run(
          awaitLockGate({
            clock: vs.clock,
            locked: Promise.reject(new Error('locked rejected')),
            holding: vs.never(),
            boundMs: 5_000,
          }),
        )
        .catch((e: unknown) => e)
      expect((error as Error).message).toBe('locked rejected')
      expect(vs.liveTimers()).toBe(0)
    })

    it('shared default caps are frozen', () => {
      expect(Object.isFrozen(FIXTURE_CAPS)).toBe(true)
    })
  })

  describe('v2: budgets when the finalizer starts late (bodies or provisioning used time)', () => {
    it('a stop starting at 17.5s still gets its full 22s observation; a 20s stop passes', async () => {
      const vs = virtualScheduler()
      vs.jump(17_500)
      const h = harness(vs, { stop: () => vs.after(20_000, () => true) })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.failures).toEqual([])
      expect(outcome.steps.find((s) => s.step === 'client.stop')!.boundMs).toBe(22_000)
    })

    it('a stop starting at 19.9s is clipped to 19.6s by the reserves: a 20s stop fails and retains', async () => {
      const vs = virtualScheduler()
      vs.jump(19_900)
      const h = harness(vs, { stop: () => vs.after(20_000, () => true) })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.steps.find((s) => s.step === 'client.stop')!.boundMs).toBe(19_600)
      expect(failureSteps(outcome)).toEqual(['client.stop'])
      expect(outcome.dropped).toBe(false)
    })

    it('the bounded-zero window is clipped by the admin reserve near the deadline', async () => {
      const vs = virtualScheduler()
      vs.jump(46_500)
      const h = harness(vs, { sample: async () => nonzeroRow() })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['bounded zero'])
      expect(vs.clock.now()).toBeLessThanOrEqual(48_000)
    })

    it('the final report includes the body record (aborted step, pending and late)', async () => {
      const vs = virtualScheduler()
      const body = new FixtureBody(vs.clock, 1_000)
      const primary = await vs.run(body.step('holding', () => vs.never()).catch((e: unknown) => e))
      const h = harness(vs, { primary: { value: primary }, body })
      await vs.run(finalizeNativeFixture(h.input))
      const report = JSON.parse(h.reports.at(-1)!.replace(/^\[wait-native-fixture\] /, ''))
      expect(report.body).toMatchObject({ abortedBy: 'holding', pending: ['holding'] })
    })
  })

  // ---------------------------------------------------------------------------------------------
  // v3 corrections (SOURCE-REVIEW2)
  // ---------------------------------------------------------------------------------------------

  const finalReport = (reports: string[]) =>
    JSON.parse(reports.at(-1)!.replace(/^\[wait-native-fixture\] /, '')) as Record<string, any>

  describe('v3: emitted reports carry late errors, bounded causes and truthful wording', () => {
    for (const [label, lateError, expected] of [
      ['an Error', new Error('late drop failure'), 'Error: late drop failure'],
      ['undefined', undefined, 'undefined'],
      ['0', 0, '0'],
    ] as const) {
      it(`a late rejection (${label}) is described in the emitted final report`, async () => {
        const vs = virtualScheduler()
        const h = harness(vs, { drop: () => vs.after(9_000, () => Promise.reject(lateError)) })
        h.observer.close = () => vs.after(2_000, () => undefined)
        await vs.run(finalizeNativeFixture(h.input))
        const report = finalReport(h.reports)
        expect(report['late']).toEqual([
          { step: 'deleteDb', status: 'error', kind: 'late', at: 9_000, error: expected },
        ])
        // The expiry itself stays a separate failure recorded at the bound.
        expect(report['failures'][0]).toMatchObject({ step: 'deleteDb', at: 8_000 })
      })
    }

    it('a late body rejection of undefined is described in the report body record', async () => {
      const vs = virtualScheduler()
      const body = new FixtureBody(vs.clock, 1_000)
      const primary = await vs.run(
        body
          .step('client.start', () => vs.after(1_500, () => Promise.reject(undefined)))
          .catch((e: unknown) => e),
      )
      await vs.run(vs.after(1_000, () => undefined))
      const h = harness(vs, { primary: { value: primary }, body })
      await vs.run(finalizeNativeFixture(h.input))
      expect(finalReport(h.reports)['body'].late).toEqual([
        { step: 'client.start', status: 'error', kind: 'late', at: 1_500, error: 'undefined' },
      ])
    })

    it('cyclic and deep cause chains are described with markers, without changing the errors', async () => {
      const a = new Error('a') as Error & { cause?: unknown }
      const b = new Error('b', { cause: a })
      a.cause = b
      const deep = [1, 2, 3, 4, 5, 6].reduce<Error>(
        (inner, i) => new Error(`level ${i}`, { cause: inner }),
        new Error('root'),
      )
      for (const [error, marker] of [
        [a, '[cause cycle]'],
        [deep, '[cause depth limit]'],
      ] as const) {
        const vs = virtualScheduler()
        const h = harness(vs, {
          stop: async () => {
            throw error
          },
        })
        const outcome = await vs.run(finalizeNativeFixture(h.input))
        expect(outcome.failures[0]!.error).toBe(error)
        expect(finalReport(h.reports)['failures'][0].error).toContain(marker)
      }
      expect(a.cause).toBe(b)
    })

    it('an empty bounded-zero window says no query was started (not a separate failed query)', async () => {
      const vs = virtualScheduler()
      vs.jump(48_100)
      const h = harness(vs, { sample: async () => (h.calls.push('sample'), nonzeroRow()) })
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(failureSteps(outcome)).toEqual(['bounded zero'])
      expect(h.calls.filter((c) => c === 'sample')).toHaveLength(1)
      const message = (outcome.failures[0]!.error as Error).message
      expect(message).toContain('no observation window remained')
      expect(message).not.toContain('recorded separately')
    })

    it('report timestamps are relative to a nonzero origin', async () => {
      const vs = virtualScheduler()
      vs.jump(1_000)
      const h = harness(vs, {
        origin: 1_000,
        deadline: 55_000,
        drop: () => vs.after(9_000, () => undefined),
      })
      h.observer.close = () => vs.after(2_000, () => undefined)
      const outcome = await vs.run(finalizeNativeFixture(h.input))
      expect(outcome.dropState).toBe(
        'unknown:timeout; catalog present at 8000ms; our drop confirmed late at 9000ms',
      )
      expect(finalReport(h.reports)['failures'][0]).toMatchObject({ step: 'deleteDb', at: 8_000 })
    })
  })
}

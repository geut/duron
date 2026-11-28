import { describe, expect, it } from 'bun:test'

import postgres from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { getPostgresConnection } from './docker.js'
import {
  type FixtureObserver,
  FixtureBody,
  awaitLockGate,
  finalizeNativeFixture,
  lockReadyWithStatementTimeout,
  realClock,
  statementTimeoutObserved,
  throwFixtureOutcome,
} from './wait-native-fixture.js'

async function eventually(check: () => boolean | Promise<boolean>, timeout = 2_000): Promise<void> {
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
    WHERE datname = current_database() AND pid <> pg_backend_pid()`.then((rows) => rows[0])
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
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
      containerName: 'duron-postgres-test',
      port: 5440,
    })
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
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
        containerName: 'duron-postgres-test',
        port: 5440,
      })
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
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
      containerName: 'duron-postgres-test',
      port: 5440,
    })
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
        awaitLockGate({ clock: realClock, locked: locked.promise, holding: held, boundMs: 5_000 }),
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

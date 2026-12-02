import { describe, expect, it } from 'bun:test'

import pino from 'pino'
import postgres from 'postgres'
import { z } from 'zod'

import { defineAction } from '../src/action.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'
import { lifecycleFor } from '../src/lifecycle.js'

import { getPostgresConnection } from './docker.js'
import { PruneRelay } from './prune-relay.js'

// Native PostgreSQL claim-admission regressions. Public Adapter.fetch/Client.fetch
// outcomes are decisive; owned test-only triggers, advisory-lock barriers and
// native counts are labelled supplements in fresh owned databases only.

const BARRIER_KEY = 90_901

async function eventually(check: () => boolean | Promise<boolean>, timeout = 2_000): Promise<void> {
  const end = performance.now() + timeout
  while (!(await check())) {
    if (performance.now() >= end) throw new Error('Claim condition exceeded bounded observation')
    await Bun.sleep(5)
  }
}

function sqlState(error: unknown): unknown {
  const value = error as { code?: unknown; cause?: { code?: unknown } } | null
  return value?.code ?? value?.cause?.code
}

type Settled<T> = { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown }

function rejection(settled: Settled<unknown>): unknown {
  expect(settled.status).toBe('rejected')
  return (settled as { reason: unknown }).reason
}

function fulfilment<T>(settled: Settled<T>): T {
  expect(settled.status).toBe('fulfilled')
  return (settled as { value: T }).value
}

// Records the adapter's retried claim conflicts (debug level) and its error-level logs.
function captureLogs(adapter: PostgresAdapter) {
  const entries: Array<Record<string, any>> = []
  adapter.setLogger(
    pino({ level: 'debug' }, { write: (line: string) => entries.push(JSON.parse(line)) }),
  )
  return {
    conflicts: () => entries.filter((entry) => /claim conflict/.test(entry['msg'])),
    errors: () => entries.filter((entry) => entry['level'] >= 50),
  }
}

function driverOf(adapter: PostgresAdapter): postgres.Sql {
  return (adapter as unknown as { db: { $client: postgres.Sql } }).db.$client
}

// Withholds the adapter session's replies from the CommandComplete whose tag
// starts with `command` onward, until relay.flush(). Returns the backend pid.
async function withholdReplyFrom(
  relay: PruneRelay,
  adapter: PostgresAdapter,
  command: 'BEGIN' | 'COMMIT' | 'ROLLBACK' | 'LOCK TABLE',
): Promise<number> {
  const pid = Number((await driverOf(adapter)`SELECT pg_backend_pid() AS pid`)[0]!['pid'])
  let withholding = false
  relay.hold = (tag, connection, frame) => {
    if (connection.pid !== pid) return false
    if (tag === 'C' && frame.subarray(5).toString().startsWith(command)) withholding = true
    return withholding
  }
  return pid
}

// Rejects a test gate if the owned work that should resolve it fails first,
// so awaiting the gate cannot hang. The gate keeps an observer attached.
function failGateWith<T>(gate: PromiseWithResolvers<T>, work: Promise<unknown>): void {
  gate.promise.catch(() => undefined)
  work.catch((error: unknown) => gate.reject(error))
}

function observe<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ status: 'fulfilled', value }),
    (reason: unknown) => ({ status: 'rejected', reason }),
  )
}

async function claimDatabase() {
  const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
  const url = new URL(CONNECTION_URL)
  const options = (applicationName: string, max?: number, relayPort?: number) => ({
    ...(max ? { max } : {}),
    host: relayPort ? '127.0.0.1' : url.hostname,
    port: relayPort ?? Number(url.port),
    database: url.pathname.slice(1),
    user: url.username,
    password: url.password,
    connection: { application_name: applicationName, statement_timeout: 10_000 },
  })
  const admin = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 5_000 } })
  const barrier = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 5_000 } })
  const adapters: PostgresAdapter[] = []
  let primary: { error: unknown } | undefined
  // relayPort routes this adapter's owned sessions through the diagnostic relay.
  const adapter = (name: string, max?: number, relayPort?: number) => {
    const instance = new PostgresAdapter({ connection: options(name, max, relayPort) })
    instance.setId(name)
    adapters.push(instance)
    return instance
  }
  return {
    url: CONNECTION_URL,
    admin,
    adapter,
    async activeCount(): Promise<number> {
      const rows =
        await admin`SELECT count(*)::int AS count FROM duron.jobs_active WHERE status = 'active'`
      return rows[0]!['count'] as number
    },
    // Owned test-only barrier: pauses only the named session's claim UPDATE
    // after its statement snapshot exists, until the barrier session unlocks.
    // It first records all active rows visible to that claim's snapshot in a
    // non-transactional owned sequence, so the observation survives rollback.
    // This is a snapshot proxy for eligible_groups' count in single-group,
    // unexpired fixtures. The claim query already reads these rows, so this
    // read adds no rows to the claimant's serializable read set.
    async installBeforeUpdateBarrier(applicationName: string): Promise<void> {
      await admin.unsafe(`
        CREATE SEQUENCE duron.claim_test_seen_active MINVALUE 0;
        CREATE FUNCTION duron.claim_test_before_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF current_setting('application_name') = '${applicationName}' THEN
            PERFORM setval('duron.claim_test_seen_active',
              (SELECT count(*) FROM duron.jobs_active WHERE status = 'active'));
            -- Polls instead of waiting: a lock wait would end at the claim lock_timeout.
            WHILE NOT pg_try_advisory_xact_lock(${BARRIER_KEY}) LOOP
              PERFORM pg_sleep(0.005);
            END LOOP;
          END IF;
          RETURN NULL;
        END $$;
        CREATE TRIGGER claim_test_before_barrier BEFORE UPDATE ON duron.jobs_active
          FOR EACH STATEMENT EXECUTE FUNCTION duron.claim_test_before_barrier();
      `)
    },
    // Owned test-only barrier after the claim UPDATE: provisional RETURNING rows
    // exist and row locks are held, but the transaction has not committed.
    async installAfterUpdateBarrier(applicationNames: string[]): Promise<void> {
      const cases = applicationNames
        .map((name, index) => `WHEN '${name}' THEN ${BARRIER_KEY + 1 + index}`)
        .join(' ')
      await admin.unsafe(`
        CREATE FUNCTION duron.claim_test_after_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE barrier_key bigint;
        BEGIN
          barrier_key := CASE current_setting('application_name') ${cases} END;
          IF barrier_key IS NOT NULL THEN
            WHILE NOT pg_try_advisory_xact_lock(barrier_key) LOOP
              PERFORM pg_sleep(0.005);
            END LOOP;
          END IF;
          RETURN NULL;
        END $$;
        CREATE TRIGGER claim_test_after_barrier AFTER UPDATE ON duron.jobs_active
          FOR EACH STATEMENT EXECUTE FUNCTION duron.claim_test_after_barrier();
      `)
    },
    // Owned test-only fault: a real statement error after the claim UPDATE,
    // armed per application_name through an owned control table.
    async installStatementFault(): Promise<void> {
      await admin.unsafe(`
        CREATE TABLE duron.claim_test_faults (application_name text PRIMARY KEY);
        CREATE FUNCTION duron.claim_test_fault() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF EXISTS (SELECT 1 FROM duron.claim_test_faults
                     WHERE application_name = current_setting('application_name')) THEN
            PERFORM 1 / 0;
          END IF;
          RETURN NULL;
        END $$;
        CREATE TRIGGER claim_test_fault AFTER UPDATE ON duron.jobs_active
          FOR EACH STATEMENT EXECUTE FUNCTION duron.claim_test_fault();
      `)
    },
    async seenActive(): Promise<number> {
      const rows = await admin`SELECT last_value::int AS seen FROM duron.claim_test_seen_active`
      return rows[0]!['seen'] as number
    },
    async hold(key = BARRIER_KEY): Promise<void> {
      await barrier`SELECT pg_advisory_lock(${key})`
    },
    async release(key?: number): Promise<void> {
      if (key === undefined) await barrier`SELECT pg_advisory_unlock_all()`
      else await barrier`SELECT pg_advisory_unlock(${key})`
    },
    async waitingAtBarrier(applicationName: string): Promise<void> {
      await eventually(async () => {
        // The barrier polls with pg_sleep while the barrier session holds its key.
        const rows = await admin`
          SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE wait_event = 'PgSleep' AND application_name = ${applicationName}`
        return rows[0]!['count'] === 1
      })
    },
    // Records the test body's failure so a cleanup failure cannot replace it.
    recordFailure(error: unknown): void {
      primary = { error }
    },
    // Runs releaseDatabase(); a cleanup failure after a body failure keeps the body failure first.
    async cleanup(): Promise<void> {
      try {
        await this.releaseDatabase()
      } catch (cleanupError) {
        if (!primary) throw cleanupError
        // oxlint-disable-next-line preserve-caught-error
        throw new AggregateError([primary.error, cleanupError], 'Test failed and cleanup failed')
      }
    },
    // Drop the owned database only after fresh evidence of zero other sessions.
    // Otherwise retain it for separately verified cleanup and fail with its name.
    async releaseDatabase(): Promise<void> {
      try {
        await barrier`SELECT pg_advisory_unlock_all()`.catch(() => undefined)
        for (const instance of adapters) await instance.stop().catch(() => undefined)
        await barrier.end({ timeout: 5 })
        await eventually(async () => {
          const rows =
            await admin`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`
          return rows[0]!['count'] === 0
        })
      } catch (error) {
        throw new Error(`Retained owned database ${url.pathname.slice(1)}`, { cause: error })
      } finally {
        await admin.end({ timeout: 5 })
      }
      await deleteDb()
    },
  }
}

type TracedStatement = { query: string; parameters: unknown[] }

const ignore = () => undefined
const isClaim = (statement: TracedStatement) => statement.query.includes('group_concurrency')
// The claim's SERIALIZABLE setup only: migrate() at start sends its own READ COMMITTED one.
const isSetTransaction = (statement: TracedStatement) =>
  /^set transaction isolation level serializable/i.test(statement.query.trim())

// Records every statement the adapter's driver sends, via its public logger.
function traceStatements(adapter: PostgresAdapter): TracedStatement[] {
  const statements: TracedStatement[] = []
  adapter.setLogger({
    trace: (fields: { query?: string; parameters?: unknown[] }) => {
      if (fields.query)
        statements.push({ query: fields.query, parameters: fields.parameters ?? [] })
    },
    debug: ignore,
    info: ignore,
    warn: ignore,
    error: ignore,
  } as never)
  return statements
}

async function createJobs(
  adapter: PostgresAdapter,
  count: number,
  concurrencyLimit: number,
): Promise<string[]> {
  const ids: string[] = []
  for (let index = 0; index < count; index++) {
    ids.push(
      (await adapter.createJob({
        queue: 'claim-action',
        groupKey: 'claim-group',
        input: { index },
        timeoutMs: 60_000,
        checksum: 'claim-checksum',
        concurrencyLimit,
        concurrencyStepLimit: 1,
      }))!,
    )
  }
  return ids
}

type ClaimSql = { query: string; parameters: unknown[] }

// The exact claim statement the adapter generates for `batch`, captured from an empty claim
// (the adapter is started and left to the database cleanup).
async function captureClaim(adapter: PostgresAdapter, batch: number): Promise<ClaimSql> {
  const statements = traceStatements(adapter)
  await adapter.start()
  expect(await adapter.fetch({ batch })).toEqual([])
  const claims = statements.filter(isClaim)
  expect(claims).toHaveLength(1)
  return claims[0]!
}

// Runs and commits the claim statement in its own SERIALIZABLE transaction without the
// claim lock (an older Duron version's claim). Returns the claimed ids.
async function claimWithoutLock(session: postgres.Sql, claim: ClaimSql): Promise<string[]> {
  const rows = await session.begin('isolation level serializable', (tx) =>
    tx.unsafe(claim.query, claim.parameters as never[]),
  )
  return (rows as unknown as Array<{ id: string }>).map((row) => row.id)
}

// Inserts a created job of the same group and limit as `job`, committed now but
// sorting before it (an earlier created_at), as a job created in a longer transaction
// does. Returns its id.
async function insertEarlierJob(admin: postgres.Sql, job: string): Promise<string> {
  const [row] = await admin`
    INSERT INTO duron.jobs_active (action_name, group_key, checksum, timeout_ms, input,
      concurrency_limit, concurrency_step_limit, created_at)
    SELECT action_name, group_key, checksum, timeout_ms, input, concurrency_limit,
      concurrency_step_limit, created_at - interval '1 second'
    FROM duron.jobs_active WHERE id = ${job}
    RETURNING id`
  return row!['id'] as string
}

// Seeded schedules from the accepted capacity evidence. Base READ COMMITTED
// produced 3/4/2 active claims for these limits; fresh controls stay at capacity.
const schedules = [
  { name: 'limit 2, one already active', jobs: 3, limit: 2, preclaimed: 1, batch: 1 },
  { name: 'limit 2, empty group, batch 2', jobs: 4, limit: 2, preclaimed: 0, batch: 2 },
  { name: 'limit 1, empty group', jobs: 2, limit: 1, preclaimed: 0, batch: 1 },
]

const suite = process.env['POSTGRES_TEST'] === 'true' ? describe : describe.skip
suite('Native PostgreSQL claim admission', () => {
  for (const schedule of schedules) {
    // Built-in claims wait for each other (claim lock), so the competing claim is the claim
    // SQL without the claim lock, as an older Duron version or a custom claimant runs it.
    it(`retries a stale overlapping Adapter.fetch instead of exceeding group capacity (${schedule.name})`, async () => {
      const db = await claimDatabase()
      const competitor = postgres(db.url, { max: 1, connection: { statement_timeout: 5_000 } })
      try {
        const a = db.adapter('claim-a')
        const b = db.adapter('claim-b')
        const logs = captureLogs(b)
        await a.start()
        await b.start()
        const claimSql = await captureClaim(db.adapter('claim-capture'), schedule.batch)
        await createJobs(a, schedule.jobs, schedule.limit)
        if (schedule.preclaimed) {
          expect(await a.fetch({ batch: schedule.preclaimed })).toHaveLength(schedule.preclaimed)
        }
        await db.installBeforeUpdateBarrier('claim-b')
        await db.hold()
        const stale = observe(b.fetch({ batch: schedule.batch }))
        await db.waitingAtBarrier('claim-b')
        expect(await claimWithoutLock(competitor, claimSql)).toHaveLength(
          schedule.limit - schedule.preclaimed,
        )
        // Native snapshot proxy: the paused claim still sees the pre-claimed count.
        expect(await db.activeCount()).toBe(schedule.limit)
        expect(await db.seenActive()).toBe(schedule.preclaimed)
        await db.release()
        const result = await stale
        expect(await db.activeCount()).toBe(schedule.limit)
        // The stale attempt rolled back with 40001; the retry sees the full group.
        expect(fulfilment(result)).toEqual([])
        expect(logs.conflicts().map((entry) => [entry['attempt'], entry['err']['code']])).toEqual([
          [1, '40001'],
        ])
        expect(logs.errors()).toEqual([])
      } catch (error) {
        db.recordFailure(error)
        throw error
      } finally {
        await competitor.end({ timeout: 5 })
        await db.cleanup()
      }
    }, 30_000)

    it(`returns empty for a fresh Adapter.fetch started after the competing commit (${schedule.name})`, async () => {
      const db = await claimDatabase()
      try {
        const a = db.adapter('claim-a')
        const b = db.adapter('claim-b')
        await a.start()
        await b.start()
        await createJobs(a, schedule.jobs, schedule.limit)
        if (schedule.preclaimed) await a.fetch({ batch: schedule.preclaimed })
        await a.fetch({ batch: schedule.batch })
        expect(await b.fetch({ batch: schedule.batch })).toEqual([])
        expect(await db.activeCount()).toBe(schedule.limit)
      } catch (error) {
        db.recordFailure(error)
        throw error
      } finally {
        await db.cleanup()
      }
    }, 30_000)
  }

  it('withholds the claim until COMMIT, locks only the jobs it claims, and makes the next claim wait', async () => {
    const db = await claimDatabase()
    try {
      const a = db.adapter('claim-a')
      const b = db.adapter('claim-b')
      await a.start()
      await b.start()
      const ids = await createJobs(a, 5, 10)
      await db.installAfterUpdateBarrier(['claim-a'])
      await db.hold(BARRIER_KEY + 1)
      let settled = false
      const claim = a.fetch({ batch: 1 }).finally(() => {
        settled = true
      })
      await db.waitingAtBarrier('claim-a')
      await Bun.sleep(50)
      expect(settled).toBe(false)
      const before = await db.admin`SELECT status FROM duron.jobs_active ORDER BY created_at, id`
      expect(before.map((row) => row['status'])).toEqual(Array(5).fill('created'))
      // The open claim transaction locks the job it claims, and no other candidate.
      const probe = await observe(
        db.admin`SELECT id FROM duron.jobs_active WHERE id = ${ids[0]!} FOR UPDATE NOWAIT`,
      )
      expect(sqlState(rejection(probe))).toBe('55P03')
      const unlocked = await db.admin`
        SELECT count(*)::int AS count FROM (
          SELECT id FROM duron.jobs_active FOR UPDATE SKIP LOCKED
        ) AS s`
      expect(unlocked[0]!['count']).toBe(4)
      // A concurrent claim waits for the claim lock until the open claim commits, then sees
      // its claim and takes the next job.
      let waited = false
      const next = b.fetch({ batch: 1 }).finally(() => {
        waited = true
      })
      await Bun.sleep(200)
      expect(waited).toBe(false)
      await db.release(BARRIER_KEY + 1)
      expect((await claim).map((job) => job.id)).toEqual([ids[0]!])
      expect((await next).map((job) => job.id)).toEqual([ids[1]!])
      expect(await db.activeCount()).toBe(2)
      // A job another transaction holds is skipped: the claim takes the next candidate.
      await db.admin.begin(async (tx) => {
        await tx`SELECT id FROM duron.jobs_active WHERE id = ${ids[2]!} FOR UPDATE`
        expect((await b.fetch({ batch: 1 })).map((job) => job.id)).toEqual([ids[3]!])
      })
      expect((await b.fetch({ batch: 1 })).map((job) => job.id)).toEqual([ids[2]!])
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      await db.cleanup()
    }
  }, 30_000)

  it('rolls back a claim statement error and propagates it instead of returning empty', async () => {
    const db = await claimDatabase()
    try {
      const a = db.adapter('claim-a', 1)
      const b = db.adapter('claim-b')
      await a.start()
      await b.start()
      const ids = await createJobs(a, 2, 1)
      await db.installStatementFault()
      await db.admin`INSERT INTO duron.claim_test_faults VALUES ('claim-a')`
      const failed = await observe(a.fetch({ batch: 1 }))
      expect(sqlState(rejection(failed))).toBe('22012')
      expect(await db.activeCount()).toBe(0)
      // Rollback released the provisional row lock for another claimant.
      expect((await b.fetch({ batch: 1 })).map((job) => job.id)).toEqual([ids[0]!])
      await db.admin`DELETE FROM duron.claim_test_faults`
      expect(await a.fetch({ batch: 1 })).toEqual([])
      const driver = driverOf(a)
      expect((await driver`SHOW transaction_isolation`)[0]!['transaction_isolation']).toBe(
        'read committed',
      )
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      await db.cleanup()
    }
  }, 30_000)

  it('keeps a committed claim unpublished and drained while its COMMIT reply is withheld', async () => {
    const db = await claimDatabase()
    const relay = new PruneRelay()
    const started: string[] = []
    const action = defineAction()({
      name: 'claim-reply',
      input: z.object({ index: z.number() }),
      output: z.object({ index: z.number() }),
      groups: { groupKey: async () => 'claim-group', concurrency: async () => 1 },
      handler: async (ctx) => {
        started.push(ctx.jobId)
        return { index: ctx.input.index }
      },
    })
    const client = new Client({
      id: 'claim-a',
      database: db.adapter('claim-a', 1, relay.port),
      actions: { claimReply: action },
      syncPattern: false,
      recoverJobsOnStart: false,
      recoverJobsInterval: 0,
      logger: 'silent',
    })
    let stopping: Promise<boolean> | undefined
    try {
      await client.start()
      const id = await client.runAction('claimReply', { index: 0 })
      await withholdReplyFrom(relay, client.database as PostgresAdapter, 'COMMIT')
      let settled = false
      const fetched = client.fetch({ batchSize: 1 }).finally(() => {
        settled = true
      })
      // Real server commit is visible before the client receives its reply.
      await eventually(async () => (await db.activeCount()) === 1)
      await eventually(() => relay.held.length > 0)
      let stopped = false
      stopping = client.stop().finally(() => {
        stopped = true
      })
      await Bun.sleep(100)
      expect(settled).toBe(false)
      expect(stopped).toBe(false)
      relay.flush()
      // The admitted manual fetch returns its actual claim, but no handler starts after stop:
      // the stop returns the job to the queue.
      expect((await fetched).map((job) => job.id)).toEqual([id])
      expect(await stopping).toBe(true)
      expect(started).toEqual([])
      expect(await db.activeCount()).toBe(0)
      const [row] = await db.admin`SELECT status, client_id FROM duron.jobs_active WHERE id = ${id}`
      expect([row!['status'], row!['client_id']]).toEqual(['created', null])
      expect(relay.errors).toEqual([])
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      relay.flush()
      await stopping?.catch(() => undefined)
      await client.stop().catch(() => undefined)
      await relay.close()
      await db.cleanup()
    }
  }, 30_000)

  it('propagates the statement error only after a withheld ROLLBACK reply arrives', async () => {
    const db = await claimDatabase()
    const relay = new PruneRelay()
    const a = db.adapter('claim-a', 1, relay.port)
    let stopping: Promise<boolean> | undefined
    try {
      await a.start()
      const [id] = await createJobs(a, 1, 1)
      await db.installStatementFault()
      await db.admin`INSERT INTO duron.claim_test_faults VALUES ('claim-a')`
      const pid = await withholdReplyFrom(relay, a, 'ROLLBACK')
      let settled = false
      const failed = observe(a.fetch({ batch: 1 })).finally(() => {
        settled = true
      })
      await eventually(() => relay.held.length > 0)
      // The server has rolled back and released the row; the public call is still pending.
      await eventually(async () => {
        const [state] = await db.admin`SELECT state FROM pg_stat_activity WHERE pid = ${pid}`
        return state?.['state'] === 'idle'
      })
      expect(
        (await db.admin`SELECT id FROM duron.jobs_active WHERE id = ${id!} FOR UPDATE NOWAIT`)
          .length,
      ).toBe(1)
      expect(await db.activeCount()).toBe(0)
      let stopped = false
      stopping = a.stop().finally(() => {
        stopped = true
      })
      await Bun.sleep(100)
      expect(settled).toBe(false)
      expect(stopped).toBe(false)
      relay.flush()
      const result = await failed
      expect(sqlState(rejection(result))).toBe('22012')
      expect(await stopping).toBe(true)
      expect(await db.activeCount()).toBe(0)
      expect(relay.errors).toEqual([])
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      relay.flush()
      await stopping?.catch(() => undefined)
      await a.stop().catch(() => undefined)
      await relay.close()
      await db.cleanup()
    }
  }, 30_000)

  it('rolls back an admitted claim that crosses the admitted-work drain boundary', async () => {
    const db = await claimDatabase()
    try {
      const a = db.adapter('claim-a')
      // The drain waits its whole budget: a short one keeps the test fast.
      lifecycleFor(a).shutdownTimeout = 300
      const statements = traceStatements(a)
      await a.start()
      await createJobs(a, 2, 2)
      await db.installBeforeUpdateBarrier('claim-a')
      await db.hold()
      const claim = observe(a.fetch({ batch: 1 }))
      await db.waitingAtBarrier('claim-a')
      const stopping = observe(a.stop())
      // Hold the admitted claim past the drain budget.
      await eventually(() => !lifecycleFor(a).ordinaryOpen, 3_000)
      await db.release()
      expect((rejection(await claim) as Error).message).toBe('Lifecycle ordinary work has drained')
      expect(statements.filter(isClaim)).toHaveLength(1)
      expect(await db.activeCount()).toBe(0)
      expect((rejection(await stopping) as Error).message).toContain('admitted-work drain')
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      await db.cleanup()
    }
  }, 30_000)

  it('issues no setup or claim SQL when its BEGIN reply arrives after the drain boundary', async () => {
    const db = await claimDatabase()
    const relay = new PruneRelay()
    const a = db.adapter('claim-a', 1, relay.port)
    // The drain waits its whole budget: a short one keeps the test fast.
    lifecycleFor(a).shutdownTimeout = 300
    try {
      const statements = traceStatements(a)
      await a.start()
      // Control: an ordinary claim sends SET TRANSACTION and the claim statement.
      expect(await a.fetch({ batch: 1 })).toEqual([])
      expect(statements.filter(isSetTransaction)).toHaveLength(1)
      expect(statements.filter(isClaim)).toHaveLength(1)
      await createJobs(a, 1, 1)
      await withholdReplyFrom(relay, a, 'BEGIN')
      const claim = observe(a.fetch({ batch: 1 }))
      await eventually(() => relay.held.length > 0)
      const stopping = observe(a.stop())
      // Hold the acquired-but-unacknowledged transaction past the drain budget.
      await eventually(() => !lifecycleFor(a).ordinaryOpen, 3_000)
      relay.flush()
      // The existing statement gate rejects SET TRANSACTION; the driver rolls back.
      expect((rejection(await claim) as Error).message).toBe('Lifecycle ordinary work has drained')
      expect(statements.filter(isSetTransaction)).toHaveLength(1)
      expect(statements.filter(isClaim)).toHaveLength(1)
      expect(await db.activeCount()).toBe(0)
      const stopped = rejection(await stopping) as Error
      expect(stopped.message).toContain('admitted-work drain')
      expect(relay.errors).toEqual([])
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      relay.flush()
      await a.stop().catch(() => undefined)
      await relay.close()
      await db.cleanup()
    }
  }, 30_000)

  it('uses the explicit claim transaction BEGIN time as the SQL reference', async () => {
    const db = await claimDatabase()
    const relay = new PruneRelay()
    const b = db.adapter('claim-b', 1, relay.port)
    try {
      await b.start()
      const [id] = await createJobs(b, 1, 1)
      // Owned test-only trigger recording the claim statement's SQL clocks.
      await db.admin.unsafe(`
        CREATE TABLE duron.claim_test_clocks (reference timestamptz, statement timestamptz);
        CREATE FUNCTION duron.claim_test_clocks() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO duron.claim_test_clocks VALUES (now(), statement_timestamp());
          RETURN NULL;
        END $$;
        CREATE TRIGGER claim_test_clocks BEFORE UPDATE ON duron.jobs_active
          FOR EACH STATEMENT EXECUTE FUNCTION duron.claim_test_clocks();
      `)
      // Delay only the BEGIN acknowledgement, so the claim statement starts later.
      await withholdReplyFrom(relay, b, 'BEGIN')
      const claim = b.fetch({ batch: 1 })
      await eventually(() => relay.held.length > 0)
      await Bun.sleep(200)
      relay.flush()
      expect((await claim).map((job) => job.id)).toEqual([id!])
      const [clock] = await db.admin`
        SELECT (c.statement - c.reference) >= interval '200 milliseconds' AS begin_precedes_claim,
          (j.started_at = c.reference) AS started_at_reference,
          (j.expires_at - j.started_at) AS timeout
        FROM duron.claim_test_clocks c CROSS JOIN duron.jobs_active j WHERE j.id = ${id!}`
      expect(clock!['begin_precedes_claim']).toBe(true)
      expect(clock!['started_at_reference']).toBe(true)
      expect(clock!['timeout']).toBe('00:01:00')
      expect(await b.stop()).toBe(true)
      expect(relay.errors).toEqual([])
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      relay.flush()
      await b.stop().catch(() => undefined)
      await relay.close()
      await db.cleanup()
    }
  }, 30_000)

  it('retries a distinct-row write skew rejected at COMMIT without publishing its provisional claim', async () => {
    const db = await claimDatabase()
    // A is the claim SQL without the claim lock (as an older Duron version runs it), held
    // open after its claim statement: built-in claims would wait for each other instead.
    const competitor = postgres(db.url, { max: 1, connection: { statement_timeout: 5_000 } })
    // Test-owned gates live outside try so finally can always release them.
    const claimedA = Promise.withResolvers<unknown[]>()
    const commitA = Promise.withResolvers<void>()
    let claimA: Promise<unknown> | undefined
    try {
      const b = db.adapter('claim-b', 1)
      const logs = captureLogs(b)
      await b.start()
      const claimSql = await captureClaim(db.adapter('claim-a'), 1)
      const [first] = await createJobs(b, 1, 1)
      await db.installAfterUpdateBarrier(['claim-b'])
      await db.hold(BARRIER_KEY + 1)
      claimA = competitor.begin('isolation level serializable', async (tx) => {
        claimedA.resolve(await tx.unsafe(claimSql.query, claimSql.parameters as never[]))
        await commitA.promise
      })
      failGateWith(claimedA, claimA)
      expect(((await claimedA.promise) as Array<{ id: string }>).map((row) => row.id)).toEqual([
        first!,
      ])
      // A job that commits after A's snapshot but sorts first in the group (as a job
      // created in a longer transaction does) is the only candidate within B's slot.
      const early = await insertEarlierJob(db.admin, first!)
      // B's snapshot cannot see A's uncommitted claim; it claims the other job.
      const claimB = observe(b.fetch({ batch: 1 }))
      await db.waitingAtBarrier('claim-b')
      const provisional =
        await db.admin`SELECT id, status FROM duron.jobs_active ORDER BY created_at, id`
      expect(provisional.map((row) => [row['id'], row['status']])).toEqual([
        [early, 'created'],
        [first!, 'created'],
      ])
      commitA.resolve()
      await claimA
      await db.release(BARRIER_KEY + 1)
      const resultB = await claimB
      const final = await db.admin`SELECT id, status FROM duron.jobs_active ORDER BY created_at, id`
      expect(final.map((row) => row['status'])).toEqual(['created', 'active'])
      // B's COMMIT failed with 40001 and published nothing; its retry, a new transaction,
      // sees A's claim and the group at its limit.
      expect(fulfilment(resultB)).toEqual([])
      const conflicts = logs.conflicts()
      expect(conflicts).toHaveLength(1)
      expect(conflicts[0]!['err']['code']).toBe('40001')
      expect(conflicts[0]!['err']['detail']).toContain('during commit attempt')
      // The same single pooled B session is reusable at its ordinary isolation.
      expect(await b.fetch({ batch: 1 })).toEqual([])
      const driver = driverOf(b)
      expect((await driver`SHOW transaction_isolation`)[0]!['transaction_isolation']).toBe(
        'read committed',
      )
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      // Release every owned gate before awaiting work or ending sessions.
      commitA.resolve()
      await db.release().catch(() => undefined)
      await claimA?.catch(() => undefined)
      await competitor.end({ timeout: 5 })
      await db.cleanup()
    }
  }, 30_000)

  // Labelled negative controls: the exact claim SQL captured from the real adapter
  // is replayed in owned sessions at each isolation level with the same schedule.
  for (const [isolation, expected] of [
    ['read committed', ['active', 'active']],
    ['repeatable read', ['active', 'active']],
    ['serializable', ['created', 'active']],
  ] as const) {
    it(`replays the exact claim SQL under ${isolation} for the distinct-row schedule`, async () => {
      const db = await claimDatabase()
      const sessions = [0, 1].map(() =>
        postgres(db.url, { max: 1, connection: { statement_timeout: 5_000 } }),
      )
      const [sessionA, sessionB] = sessions as [postgres.Sql, postgres.Sql]
      const pending: Promise<unknown>[] = []
      // Test-owned gates live outside try so finally can always release them.
      const claimedA = Promise.withResolvers<unknown[]>()
      const claimedB = Promise.withResolvers<unknown[]>()
      const commitA = Promise.withResolvers<void>()
      const commitB = Promise.withResolvers<void>()
      try {
        const capture = db.adapter('claim-capture')
        const statements = traceStatements(capture)
        await capture.start()
        // Capture the real generated statement from an empty claim, then seed rows.
        expect(await capture.fetch({ batch: 1 })).toEqual([])
        const claims = statements.filter(isClaim)
        expect(claims).toHaveLength(1)
        const [first] = await createJobs(capture, 1, 1)
        const { query, parameters } = claims[0]!
        const replay = (
          session: postgres.Sql,
          claimed: PromiseWithResolvers<unknown[]>,
          commit: PromiseWithResolvers<void>,
        ) => {
          const work = session.begin(`isolation level ${isolation}`, async (tx) => {
            claimed.resolve(await tx.unsafe(query, parameters as never[]))
            await commit.promise
          })
          pending.push(work)
          failGateWith(claimed, work)
          return observe(work)
        }
        const replayA = replay(sessionA, claimedA, commitA)
        expect(((await claimedA.promise) as Array<{ id: string }>).map((row) => row.id)).toEqual([
          first!,
        ])
        // Committed after A's snapshot, sorting first: the only candidate in B's slot.
        const early = await insertEarlierJob(db.admin, first!)
        const replayB = replay(sessionB, claimedB, commitB)
        expect(((await claimedB.promise) as Array<{ id: string }>).map((row) => row.id)).toEqual([
          early,
        ])
        commitA.resolve()
        expect((await replayA).status).toBe('fulfilled')
        commitB.resolve()
        const resultB = await replayB
        const final = await db.admin`SELECT status FROM duron.jobs_active ORDER BY created_at, id`
        expect(final.map((row) => row['status'])).toEqual([...expected])
        if (isolation === 'serializable') {
          expect(sqlState(rejection(resultB))).toBe('40001')
        } else {
          expect(resultB.status).toBe('fulfilled')
        }
      } catch (error) {
        db.recordFailure(error)
        throw error
      } finally {
        // Release every owned gate before awaiting replay work or ending sessions.
        commitA.resolve()
        commitB.resolve()
        await Promise.allSettled(pending)
        for (const session of sessions) await session.end({ timeout: 5 })
        await db.cleanup()
      }
    }, 30_000)
  }

  // Labelled limitation control: a stale legacy READ COMMITTED claimant that does
  // not participate in SERIALIZABLE claims can still exceed capacity.
  it('does not protect against a mixed legacy READ COMMITTED claimant', async () => {
    const db = await claimDatabase()
    const legacy = postgres(db.url, {
      max: 1,
      connection: { application_name: 'claim-b', statement_timeout: 5_000 },
    })
    let stale: Promise<Settled<unknown>> | undefined
    try {
      const a = db.adapter('claim-a')
      const statements = traceStatements(a)
      await a.start()
      expect(await a.fetch({ batch: 1 })).toEqual([])
      const { query, parameters } = statements.find(isClaim)!
      const [, second] = await createJobs(a, 3, 2)
      expect(await a.fetch({ batch: 1 })).toHaveLength(1)
      await db.installBeforeUpdateBarrier('claim-b')
      await db.hold()
      stale = observe(
        legacy.begin('isolation level read committed', (tx) =>
          tx.unsafe(query, parameters as never[]),
        ),
      )
      await db.waitingAtBarrier('claim-b')
      // A job that the paused claim's snapshot cannot see takes the last slot.
      const early = await insertEarlierJob(db.admin, second!)
      expect((await a.fetch({ batch: 1 })).map((job) => job.id)).toEqual([early])
      await db.release()
      expect((await stale).status).toBe('fulfilled')
      expect(await db.activeCount()).toBe(3)
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      // Release the barrier before awaiting the legacy claim or ending its session.
      await db.release().catch(() => undefined)
      await stale
      await legacy.end({ timeout: 5 })
      await db.cleanup()
    }
  }, 30_000)

  it('holds at most the group limit of handlers across two Clients with one fetch each', async () => {
    const db = await claimDatabase()
    const handlers = Promise.withResolvers<void>()
    const started: string[] = []
    const action = defineAction()({
      name: 'claim-held',
      input: z.object({ index: z.number() }),
      output: z.object({ index: z.number() }),
      groups: { groupKey: async () => 'claim-group', concurrency: async () => 2 },
      handler: async (ctx) => {
        started.push(ctx.jobId)
        await handlers.promise
        return { index: ctx.input.index }
      },
    })
    const client = (name: string) =>
      new Client({
        id: name,
        database: db.adapter(name),
        actions: { claimHeld: action },
        syncPattern: false,
        recoverJobsOnStart: false,
        recoverJobsInterval: 0,
        logger: 'silent',
      })
    const a = client('claim-a')
    const b = client('claim-b')
    try {
      await a.start()
      await b.start()
      for (let index = 0; index < 3; index++) await a.runAction('claimHeld', { index })
      expect(await a.fetch({ batchSize: 1 })).toHaveLength(1)
      await db.installBeforeUpdateBarrier('claim-b')
      await db.hold()
      const first = observe(b.fetch({ batchSize: 1 }))
      await db.waitingAtBarrier('claim-b')
      // A's claim waits for B's claim lock instead of claiming from the same snapshot.
      let settled = false
      const second = observe(a.fetch({ batchSize: 1 })).finally(() => {
        settled = true
      })
      await Bun.sleep(200)
      expect(settled).toBe(false)
      await db.release()
      expect(fulfilment(await first)).toHaveLength(1)
      // A's claim then sees B's claim and the group at its limit: no conflict.
      expect(fulfilment(await second)).toEqual([])
      await eventually(() => started.length >= 2)
      await Bun.sleep(50)
      expect(started).toHaveLength(2)
      expect(await db.activeCount()).toBe(2)
      handlers.resolve()
      await eventually(async () => (await db.activeCount()) === 0)
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      handlers.resolve()
      await a.stop().catch(() => undefined)
      await b.stop().catch(() => undefined)
      await db.cleanup()
    }
  }, 30_000)

  it('returns an empty claim, without an error or a retry, when the claim lock is not available', async () => {
    const db = await claimDatabase()
    const holder = postgres(db.url, { max: 1, connection: { statement_timeout: 10_000 } })
    // Test-owned gates live outside try so finally can always release them.
    const locked = Promise.withResolvers<void>()
    const unlock = Promise.withResolvers<void>()
    let holding: Promise<unknown> | undefined
    try {
      const a = db.adapter('claim-a')
      const entries: Array<Record<string, any>> = []
      a.setLogger(
        pino({ level: 'debug' }, { write: (line: string) => entries.push(JSON.parse(line)) }),
      )
      await a.start()
      const [id] = await createJobs(a, 1, 1)
      // A transaction that holds the claim lock and does not finish (a stuck claim).
      holding = holder.begin(async (tx) => {
        await tx`LOCK TABLE duron.claim_lock IN EXCLUSIVE MODE`
        locked.resolve()
        await unlock.promise
      })
      failGateWith(locked, holding)
      await locked.promise
      const begun = performance.now()
      expect(await a.fetch({ batch: 1 })).toEqual([])
      const waited = performance.now() - begun
      // lock_timeout is 1 s.
      expect(waited).toBeGreaterThanOrEqual(900)
      expect(waited).toBeLessThan(3_000)
      expect(entries.filter((entry) => entry['level'] >= 50)).toEqual([])
      expect(entries.filter((entry) => /claim conflict/.test(entry['msg']))).toEqual([])
      const timeouts = entries.filter((entry) =>
        /lock of the claim transaction was not available/.test(entry['msg']),
      )
      expect(timeouts.map((entry) => [entry['level'], entry['err']['code']])).toEqual([
        [20, '55P03'],
      ])
      expect(await db.activeCount()).toBe(0)
      unlock.resolve()
      await holding
      expect((await a.fetch({ batch: 1 })).map((job) => job.id)).toEqual([id!])
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      unlock.resolve()
      await holding?.catch(() => undefined)
      await holder.end({ timeout: 5 })
      await db.cleanup()
    }
  }, 30_000)

  it('ends a claim session that stalls with the claim lock held, so other claims continue', async () => {
    const db = await claimDatabase()
    const relay = new PruneRelay()
    const stalledAdapter = db.adapter('claim-a', 1, relay.port)
    // One session, so SHOW below reads the session that ran the claims.
    const b = db.adapter('claim-b', 1)
    let stalled: Promise<Settled<unknown>> | undefined
    try {
      await stalledAdapter.start()
      await b.start()
      const [id] = await createJobs(b, 1, 1)
      // A stalled claimant (paused process, lost network): the server grants claim-a the
      // claim lock, but claim-a never gets the reply, so it never sends its claim statement
      // or COMMIT.
      const pid = await withholdReplyFrom(relay, stalledAdapter, 'LOCK TABLE')
      stalled = observe(stalledAdapter.fetch({ batch: 1 }))
      await eventually(async () => {
        const [row] = await db.admin`SELECT state FROM pg_stat_activity WHERE pid = ${pid}`
        return row?.['state'] === 'idle in transaction'
      })
      const locked = performance.now()
      // Each claim waits 1 s for the lock (lock_timeout) and returns empty, until the server
      // ends the stalled session (idle_in_transaction_session_timeout 5 s) and frees the lock.
      let empty = 0
      let claimed: Array<{ id: string }> = []
      while (claimed.length === 0) {
        if (performance.now() - locked > 10_000) throw new Error('The claim lock stayed held')
        claimed = await b.fetch({ batch: 1 })
        if (claimed.length === 0) empty++
      }
      const waited = performance.now() - locked
      expect(claimed.map((job) => job.id)).toEqual([id!])
      expect(empty).toBeGreaterThanOrEqual(3)
      expect(waited).toBeGreaterThanOrEqual(4_500)
      expect(waited).toBeLessThan(7_000)
      // The server ended the stalled session with SQLSTATE 25P03 (the frame never reached
      // claim-a); its fetch fails with the closed connection and claimed nothing.
      await eventually(() =>
        relay.held.some(({ frame }) => frame[0] === 0x45 && frame.includes('25P03')),
      )
      expect(rejection(await stalled)).toBeDefined()
      expect(await db.activeCount()).toBe(1)
      // Both settings are LOCAL to the claim transactions: the session keeps its defaults.
      const [settings] = await driverOf(b)`
        SELECT current_setting('lock_timeout') AS lock,
          current_setting('idle_in_transaction_session_timeout') AS idle`
      expect(settings).toEqual({ lock: '0', idle: '0' })
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      relay.flush()
      await relay.close()
      await stalled
      await db.cleanup()
    }
  }, 30_000)

  it('keeps lower operator lock and idle timeouts in the claim transaction', async () => {
    const db = await claimDatabase()
    const url = new URL(db.url)
    const adapter = (name: string, connection: Record<string, string>) => {
      const instance = new PostgresAdapter({
        connection: {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: url.username,
          password: url.password,
          connection: { application_name: name, ...connection },
        },
      })
      instance.setId(name)
      return instance
    }
    const lower = adapter('claim-lower', {
      lock_timeout: '300',
      idle_in_transaction_session_timeout: '2000',
    })
    const higher = adapter('claim-higher', {
      lock_timeout: '10000',
      idle_in_transaction_session_timeout: '60000',
    })
    try {
      for (const [instance, lock, idle] of [
        [lower, '300ms', '2000ms'],
        [higher, '1s', '5s'],
      ] as const) {
        const statements = traceStatements(instance)
        await instance.start()
        expect(await instance.fetch({ batch: 1 })).toEqual([])
        expect(await instance.fetch({ batch: 1 })).toEqual([])
        const settings = statements
          .map((statement) => statement.query.trim())
          .filter((query) => query.startsWith('SET LOCAL'))
        // Each claim sets the lower of the session's value and Duron's bound.
        const claim = [
          `SET LOCAL lock_timeout = '${lock}'`,
          `SET LOCAL idle_in_transaction_session_timeout = '${idle}'`,
        ]
        expect(settings).toEqual([...claim, ...claim])
      }
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      await lower.stop().catch(() => undefined)
      await higher.stop().catch(() => undefined)
      await db.cleanup()
    }
  }, 30_000)

  it('does not pause Client discovery after a claim lock timeout', async () => {
    const db = await claimDatabase()
    const holder = postgres(db.url, { max: 1, connection: { statement_timeout: 10_000 } })
    const locked = Promise.withResolvers<void>()
    const unlock = Promise.withResolvers<void>()
    let holding: Promise<unknown> | undefined
    const entries: Array<Record<string, any>> = []
    const action = defineAction()({
      name: 'claim-timeout',
      input: z.object({ index: z.number() }),
      output: z.object({ index: z.number() }),
      handler: async (ctx) => ({ index: ctx.input.index }),
    })
    const client = new Client({
      id: 'claim-a',
      database: db.adapter('claim-a'),
      actions: { claimTimeout: action },
      syncPattern: false,
      // A failed claim would delay the next one by a full pullInterval.
      pullInterval: 60_000,
      recoverJobsOnStart: false,
      recoverJobsInterval: 0,
      logger: pino({ level: 'debug' }, { write: (line: string) => entries.push(JSON.parse(line)) }),
    })
    try {
      await client.start()
      const id = await client.runAction('claimTimeout', { index: 0 })
      holding = holder.begin(async (tx) => {
        await tx`LOCK TABLE duron.claim_lock IN EXCLUSIVE MODE`
        locked.resolve()
        await unlock.promise
      })
      failGateWith(locked, holding)
      await locked.promise
      expect(await client.fetch({ batchSize: 1 })).toEqual([])
      unlock.resolve()
      await holding
      const begun = performance.now()
      expect((await client.fetch({ batchSize: 1 })).map((job) => job.id)).toEqual([id])
      expect(performance.now() - begun).toBeLessThan(1_000)
      expect(entries.filter((entry) => entry['level'] >= 50)).toEqual([])
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      unlock.resolve()
      await holding?.catch(() => undefined)
      await holder.end({ timeout: 5 })
      await client.stop().catch(() => undefined)
      await db.cleanup()
    }
  }, 30_000)

  it('claims every job exactly once across concurrent claimers without claim conflicts', async () => {
    const db = await claimDatabase()
    try {
      const claimers = ['claim-a', 'claim-b', 'claim-c', 'claim-d'].map((name) => {
        const adapter = db.adapter(name)
        return { adapter, logs: captureLogs(adapter) }
      })
      for (const { adapter } of claimers) await adapter.start()
      const conflicts = () => claimers.flatMap(({ logs }) => logs.conflicts())
      const failures: unknown[] = []
      let active = 0
      // Without the claim lock, 1 to 14 rounds of this tight-loop contention produced a
      // retried 40001, and exhausted retries were seen in multi-worker bursts.
      for (let round = 0; round < 20; round++) {
        const ids = await createJobs(claimers[0]!.adapter, 30, 10_000)
        const claimed: string[] = []
        // Every claimer claims in a tight loop until a claim comes back empty.
        await Promise.all(
          claimers.map(async ({ adapter }) => {
            for (;;) {
              const jobs = await adapter.fetch({ batch: 2 }).catch((error: unknown) => {
                failures.push(error)
                return null
              })
              if (jobs === null) continue
              if (jobs.length === 0) return
              claimed.push(...jobs.map((job) => job.id))
            }
          }),
        )
        // Each job of the round is claimed exactly once.
        expect(claimed.toSorted()).toEqual(ids.toSorted())
        active += ids.length
        expect(await db.activeCount()).toBe(active)
      }
      // Claims wait for each other's claim lock: none conflicts, none fails.
      expect(conflicts()).toEqual([])
      expect(failures).toEqual([])
      expect(claimers.flatMap(({ logs }) => logs.errors())).toEqual([])
    } catch (error) {
      db.recordFailure(error)
      throw error
    } finally {
      await db.cleanup()
    }
  }, 60_000)
})

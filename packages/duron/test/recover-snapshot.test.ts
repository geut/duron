import { describe, expect, it } from 'bun:test'

import type { SQL } from 'drizzle-orm'
import postgres from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { type Adapter, type AdapterFactory, pgliteFactory } from './adapters.js'
import { getPostgresConnection } from './docker.js'

// Recovery step membership (follow-up K-R). Each recovery phase (expired archival,
// then requeue) locks its jobs in a first statement and then runs the modifying
// statement on the locked IDs only, in one transaction. Under READ COMMITTED the
// second statement's snapshot therefore includes every step committed before the
// job lock. Native cases each use a fresh owned database and assert committed rows
// by ID. Controls: owned application_name-filtered advisory-lock triggers, a
// test-only barrier inside one recovery transaction, owned step-row locks and
// SELECT-only native observation. No connection close or session termination.

const KEY_RECOVERY = 91_401
const KEY_CREATOR = 91_402
const OBSERVE_MS = 2_000
const TEST_MS = 30_000
const OLD_CHECKSUM = 'old-checksum'
const NEW_CHECKSUM = 'new-checksum'

type Settled<T> = { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown }

function observe<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ status: 'fulfilled', value }),
    (reason: unknown) => ({ status: 'rejected', reason }),
  )
}

function fulfilment<T>(settled: Settled<T>): T {
  if (settled.status === 'rejected') {
    throw new Error('Expected fulfilment', { cause: settled.reason })
  }
  return settled.value
}

function rejection(settled: Settled<unknown>): unknown {
  expect(settled.status).toBe('rejected')
  return (settled as { reason: unknown }).reason
}

async function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
  const end = performance.now() + OBSERVE_MS
  while (!(await check())) {
    if (performance.now() >= end) throw new Error('Condition exceeded bounded observation')
    await Bun.sleep(5)
  }
}

async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} exceeded bounded observation`)),
          OBSERVE_MS,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// Evidence: with KR_EVIDENCE=1, every case prints the rows it asserts.
function record(label: string, value: unknown): void {
  if (process.env['KR_EVIDENCE'] !== '1') return
  // oxlint-disable-next-line no-console
  console.log(`[KR] ${label} ${JSON.stringify(value)}`)
}

type TransactionDb = {
  transaction: (work: (tx: any) => Promise<unknown>, config?: unknown) => Promise<unknown>
  dialect: { sqlToQuery: (query: SQL) => { sql: string; params: unknown[] } }
}

function dbOf(adapter: Adapter): TransactionDb {
  return (adapter as unknown as { db: TransactionDb }).db
}

type Gate = { reached: Promise<void>; release: () => void; fail: (error: Error) => void }

// Test-only barrier inside recovery's Nth transaction (1 = expired archival,
// 2 = requeue): pauses before its Nth statement (1 = job lock, 2 = modifying
// statement). fail() rejects inside the callback, so the transaction rolls back.
// The single-statement shape opens no transaction and never reaches it.
function gateRecovery(
  adapter: Adapter,
  pause: { transaction: 1 | 2; beforeStatement: 1 | 2 },
): Gate {
  const db = dbOf(adapter)
  const guarded = db.transaction
  const reached = Promise.withResolvers<void>()
  const open = Promise.withResolvers<void>()
  reached.promise.catch(() => undefined)
  open.promise.catch(() => undefined)
  let transactions = 0
  db.transaction = (work, config) => {
    if (++transactions < pause.transaction) return guarded.call(db, work, config)
    db.transaction = guarded
    const transaction = guarded.call(
      db,
      (tx: object) => {
        let statements = 0
        return work(
          new Proxy(tx, {
            get(object, property) {
              const value = Reflect.get(object, property, object)
              if (property !== 'execute') {
                return typeof value === 'function' ? value.bind(object) : value
              }
              return async (...args: unknown[]) => {
                if (++statements === pause.beforeStatement) {
                  reached.resolve()
                  await open.promise
                }
                return await value.apply(object, args)
              }
            },
          }),
        )
      },
      config,
    )
    const endedEarly = () => reached.reject(new Error('Transaction ended before the barrier'))
    transaction.then(endedEarly, endedEarly)
    return transaction
  }
  return {
    reached: reached.promise,
    release: () => {
      db.transaction = guarded
      open.resolve()
    },
    fail: (error) => {
      db.transaction = guarded
      open.reject(error)
    },
  }
}

type RecordedStatement = { transaction: number; sql: string; params: unknown[] }

// Records the SQL text and parameters of every transaction statement issued
// during one call (static binding evidence); the statements still run unchanged.
async function recordTransactions<T>(
  adapter: Adapter,
  call: () => Promise<T>,
): Promise<{ result: T; statements: RecordedStatement[] }> {
  const db = dbOf(adapter)
  const guarded = db.transaction
  const statements: RecordedStatement[] = []
  let transactions = 0
  db.transaction = (work, config) => {
    const transaction = ++transactions
    return guarded.call(
      db,
      (tx: object) =>
        work(
          new Proxy(tx, {
            get(object, property) {
              const value = Reflect.get(object, property, object)
              if (property !== 'execute') {
                return typeof value === 'function' ? value.bind(object) : value
              }
              return (query: SQL) => {
                const { sql, params } = db.dialect.sqlToQuery(query)
                statements.push({ transaction, sql, params })
                return value.call(object, query)
              }
            },
          }),
        ),
      config,
    )
  }
  try {
    return { result: await call(), statements }
  } finally {
    db.transaction = guarded
  }
}

function arrays(statement: RecordedStatement): unknown[] {
  return statement.params.filter((param) => Array.isArray(param))
}

function errorMessages(error: unknown): string {
  const messages: string[] = []
  let cause = error as { message?: unknown; cause?: unknown } | null | undefined
  for (let depth = 0; cause && depth < 5; depth++) {
    messages.push(String(cause.message))
    cause = cause.cause as typeof cause
  }
  return messages.join(' <- ')
}

type StepRow = { id: string; status: string }

async function recoveryDatabase() {
  const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
    containerName: 'duron-postgres-test',
    port: 5440,
  })
  const url = new URL(CONNECTION_URL)
  const name = url.pathname.slice(1)
  const session = (applicationName: string) =>
    postgres(CONNECTION_URL, {
      max: 1,
      onnotice: () => undefined,
      connection: { application_name: applicationName, statement_timeout: 5_000 },
    })
  const admin = session('kr-admin')
  const barrier = session('kr-barrier')
  const locker = session('kr-locker')
  const adapters: PostgresAdapter[] = []
  const inFlight: Promise<unknown>[] = []
  let lockHolder: { release: () => void; done: Promise<unknown> } | null = null
  const heldKeys = new Set<number>()

  const lockWaitBlockers = async (applicationName: string): Promise<string[] | null> => {
    const rows = await admin`
      SELECT ARRAY(
        SELECT b.application_name FROM pg_stat_activity b
        WHERE b.pid = ANY(pg_blocking_pids(a.pid))
      ) AS blockers
      FROM pg_stat_activity a
      WHERE a.datname = current_database() AND a.application_name = ${applicationName}
        AND a.wait_event_type = 'Lock'`
    return rows.length > 0 ? (rows.flatMap((row) => row['blockers']) as string[]) : null
  }
  const atAdvisory = async (applicationName: string): Promise<boolean> => {
    const rows = await admin`
      SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'advisory' AND NOT l.granted AND a.application_name = ${applicationName}`
    return rows.length > 0
  }

  return {
    admin,
    async adapter(id: string) {
      const instance = new PostgresAdapter({
        connection: {
          host: url.hostname,
          port: Number(url.port),
          database: name,
          user: url.username,
          password: url.password,
          connection: { application_name: id, statement_timeout: 10_000 },
        },
      })
      instance.setId(id)
      adapters.push(instance)
      await instance.start()
      return instance
    },
    // Observes a call without rejecting; cleanup awaits it after every gate is released.
    observe<T>(promise: Promise<T>): Promise<Settled<T>> {
      const settled = observe(promise)
      inFlight.push(settled)
      return settled
    },
    // Native row-lock wait evidence (pg_blocking_pids), or settlement, whichever is first.
    async settledOrWaiting(
      pending: Promise<Settled<unknown>>,
      applicationName: string,
    ): Promise<{ outcome: 'settled' } | { outcome: 'waiting'; blockers: string[] }> {
      let settled = false
      void pending.then(() => (settled = true))
      let blockers: string[] | null = null
      await eventually(async () => {
        if (settled) return true
        blockers = await lockWaitBlockers(applicationName)
        return blockers !== null
      })
      return settled ? { outcome: 'settled' } : { outcome: 'waiting', blockers: blockers! }
    },
    async settledOrAtAdvisory(
      pending: Promise<Settled<unknown>>,
      applicationName: string,
    ): Promise<'settled' | 'advisory'> {
      let settled = false
      void pending.then(() => (settled = true))
      await eventually(async () => settled || (await atAdvisory(applicationName)))
      return settled ? 'settled' : 'advisory'
    },
    async waitingAtAdvisory(applicationName: string): Promise<void> {
      await eventually(() => atAdvisory(applicationName))
    },
    // First pause reached: the recovery transaction barrier or an advisory trigger.
    async firstPause(gate: Gate, applicationName: string): Promise<'barrier' | 'advisory'> {
      let barrierReached = false
      void gate.reached.then(
        () => (barrierReached = true),
        () => undefined,
      )
      await eventually(async () => barrierReached || (await atAdvisory(applicationName)))
      return barrierReached ? 'barrier' : 'advisory'
    },
    async untilExpired(jobId: string): Promise<void> {
      await eventually(async () => {
        const rows = await admin`
          SELECT expires_at <= now() AS expired FROM duron.jobs_active WHERE id = ${jobId}`
        return rows[0]?.['expired'] === true
      })
    },
    async job(jobId: string) {
      const active = await admin`
        SELECT status, client_id, started_at, expires_at, finished_at, output, error
        FROM duron.jobs_active WHERE id = ${jobId}`
      const archive = await admin`
        SELECT status, client_id, error, finished_at::text AS finished_at,
          updated_at::text AS updated_at
        FROM duron.jobs_archive WHERE id = ${jobId}`
      return { active: active[0] ?? null, archive: archive[0] ?? null }
    },
    async steps(jobId: string): Promise<{ active: StepRow[]; archive: StepRow[] }> {
      const active = await admin<StepRow[]>`
        SELECT id, status FROM duron.job_steps_active WHERE job_id = ${jobId} ORDER BY id`
      const archive = await admin<StepRow[]>`
        SELECT id, status FROM duron.job_steps_archive WHERE job_id = ${jobId} ORDER BY id`
      return { active: [...active], archive: [...archive] }
    },
    // Owned row lock on one step, held in an owned session until released.
    async lockStepRow(stepId: string): Promise<void> {
      const locked = Promise.withResolvers<void>()
      const open = Promise.withResolvers<void>()
      const done = locker
        .begin(async (sql) => {
          await sql`SELECT id FROM duron.job_steps_active WHERE id = ${stepId} FOR UPDATE`
          locked.resolve()
          await open.promise
        })
        .catch((error: unknown) => locked.reject(error))
      lockHolder = { release: () => open.resolve(), done }
      await locked.promise
    },
    async releaseStepRow(): Promise<void> {
      const holder = lockHolder
      lockHolder = null
      if (!holder) return
      holder.release()
      await holder.done
    },
    // Owned test-only trigger: the named session's statement (or row) waits on an
    // advisory lock held by the barrier session. Statement triggers fire after the
    // statement snapshot exists and before the statement takes any row lock.
    async installBarrier(options: {
      name: string
      table: 'jobs_active' | 'jobs_archive' | 'job_steps_active'
      event: 'INSERT' | 'UPDATE'
      level: 'STATEMENT' | 'ROW'
      applicationName: string
      key: number
      stepName?: string
    }): Promise<void> {
      const stepFilter = options.stepName ? ` AND NEW.name = '${options.stepName}'` : ''
      const result = options.level === 'ROW' ? 'NEW' : 'NULL'
      await admin.unsafe(`
        CREATE FUNCTION duron.${options.name}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF current_setting('application_name') = '${options.applicationName}'${stepFilter} THEN
            PERFORM pg_advisory_xact_lock(${options.key});
          END IF;
          RETURN ${result};
        END $$;
        CREATE TRIGGER ${options.name} BEFORE ${options.event} ON duron.${options.table}
          FOR EACH ${options.level} EXECUTE FUNCTION duron.${options.name}();
      `)
    },
    async hold(key: number): Promise<void> {
      await barrier`SELECT pg_advisory_lock(${key})`
      heldKeys.add(key)
    },
    // Idempotent: releases a key only while the barrier session holds it.
    async release(key: number): Promise<void> {
      if (!heldKeys.delete(key)) return
      await barrier`SELECT pg_advisory_unlock(${key})`
    },
    // Drop only after fresh evidence of zero other sessions; otherwise retain and fail.
    async cleanup(): Promise<void> {
      try {
        lockHolder?.release()
        await lockHolder?.done
        heldKeys.clear()
        await barrier`SELECT pg_advisory_unlock_all()`.catch(() => undefined)
        const drained = await Promise.race([
          Promise.all(inFlight).then(() => true),
          Bun.sleep(5_000).then(() => false),
        ])
        if (!drained) throw new Error('Observed calls did not settle after release')
        for (const instance of adapters) await instance.stop().catch(() => undefined)
        await barrier.end({ timeout: 5 })
        await locker.end({ timeout: 5 })
        await eventually(async () => {
          const rows = await admin`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()`
          return rows[0]!['count'] === 0
        })
      } catch (error) {
        throw new Error(`Retained owned database ${name}`, { cause: error })
      } finally {
        await admin.end({ timeout: 5 })
      }
      await deleteDb()
    },
  }
}

type RecoveryDatabase = Awaited<ReturnType<typeof recoveryDatabase>>

// Keeps the primary test failure when cleanup also fails (and retains the database).
async function withDatabase(test: (db: RecoveryDatabase) => Promise<void>): Promise<void> {
  const db = await recoveryDatabase()
  let failed = false
  let failure: unknown
  try {
    await test(db)
  } catch (error) {
    failed = true
    failure = error
  }
  try {
    await db.cleanup()
  } catch (cleanupError) {
    if (!failed) throw cleanupError
    // oxlint-disable-next-line preserve-caught-error
    throw new AggregateError([failure, cleanupError], 'Test failed and cleanup failed')
  }
  if (failed) throw failure
}

let jobCounter = 0

async function createJob(
  adapter: Adapter,
  options: { timeoutMs?: number; checksum?: string } = {},
): Promise<string> {
  const index = ++jobCounter
  return (await adapter.createJob({
    queue: 'recover-snapshot',
    groupKey: `recover-snapshot-${index}-${crypto.randomUUID()}`,
    input: { index },
    timeoutMs: options.timeoutMs ?? 60_000,
    checksum: options.checksum ?? OLD_CHECKSUM,
    concurrencyLimit: 100,
    concurrencyStepLimit: 10,
  }))!
}

function createStep(adapter: Adapter, jobId: string, name: string) {
  return adapter.createOrRecoverJobStep({ jobId, name, timeoutMs: 60_000, retriesLimit: 0 })
}

// Worker W claims a job and creates an active step s1.
async function claimedJobWithStep(w: Adapter, timeoutMs = 60_000) {
  const jobId = await createJob(w, { timeoutMs })
  expect((await w.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
  const s1 = (await createStep(w, jobId, 's1'))!
  expect(s1).not.toBeNull()
  return { jobId, s1: s1.id }
}

// Requeue and expired archival lock the job and then block on an owned step-row
// lock (the requeue step DELETE / the archival cascade), so they hold the job.
async function recoveryHoldingJob(db: RecoveryDatabase, r: Adapter, s1: string) {
  await db.lockStepRow(s1)
  const recovery = db.observe(r.recoverJobs({ checksums: [NEW_CHECKSUM] }))
  expect(await db.settledOrWaiting(recovery, 'r')).toEqual({
    outcome: 'waiting',
    blockers: ['kr-locker'],
  })
  return { recovery }
}

const native = process.env['POSTGRES_TEST'] === 'true' ? describe : describe.skip

native('Native PostgreSQL recovery step membership', () => {
  describe('requeue with a discarded checksum (KR1/KR1b)', () => {
    it(
      'KR1: a step created after the requeue selects the job never survives the requeue',
      async () => {
        await withDatabase(async (db) => {
          const w = await db.adapter('w')
          const r = await db.adapter('r')
          const { jobId, s1 } = await claimedJobWithStep(w)
          // Single-statement shape: pauses after its snapshot, before its job lock.
          // Lock-first shape: pauses inside the modifying statement, after the lock.
          await db.installBarrier({
            name: 'kr_requeue_barrier',
            table: 'jobs_active',
            event: 'UPDATE',
            level: 'STATEMENT',
            applicationName: 'r',
            key: KEY_RECOVERY,
          })
          await db.hold(KEY_RECOVERY)
          try {
            const recovery = db.observe(r.recoverJobs({ checksums: [NEW_CHECKSUM] }))
            await db.waitingAtAdvisory('r')
            const creation = db.observe(createStep(w, jobId, 's2'))
            const creator = await db.settledOrWaiting(creation, 'w')
            await db.release(KEY_RECOVERY)
            const recovered = fulfilment(await recovery)
            const created = fulfilment(await creation)
            const steps = await db.steps(jobId)
            const job = await db.job(jobId)
            record('KR1', { s1, created: created?.id ?? null, creator, recovered, steps, job })
            // Storage by row ID first: a returned step must not survive the discard.
            if (created) expect(steps.active.map((step) => step.id)).not.toContain(created.id)
            expect(steps).toEqual({ active: [], archive: [] })
            expect(recovered).toBe(1)
            expect(job.active).toMatchObject({ status: 'created', client_id: 'w' })
            expect(created).toBeNull()
            expect(creator).toEqual({ outcome: 'waiting', blockers: ['r'] })
          } finally {
            await db.release(KEY_RECOVERY)
          }
        })
      },
      TEST_MS,
    )

    for (const writer of ['completeJobStep', 'failJobStep'] as const) {
      it(
        `KR1b: the next run never recovers a ${writer === 'completeJobStep' ? 'completed' : 'failed'} step from the discarded execution`,
        async () => {
          await withDatabase(async (db) => {
            const w = await db.adapter('w')
            const r = await db.adapter('r')
            const { jobId } = await claimedJobWithStep(w)
            await db.installBarrier({
              name: 'kr_requeue_barrier',
              table: 'jobs_active',
              event: 'UPDATE',
              level: 'STATEMENT',
              applicationName: 'r',
              key: KEY_RECOVERY,
            })
            await db.hold(KEY_RECOVERY)
            let stale: { id: string } | null = null
            let staleWrite: boolean | null = null
            try {
              const recovery = db.observe(r.recoverJobs({ checksums: [NEW_CHECKSUM] }))
              await db.waitingAtAdvisory('r')
              const creation = db.observe(createStep(w, jobId, 's2'))
              const creator = await db.settledOrWaiting(creation, 'w')
              if (creator.outcome === 'settled') {
                // The stale execution finishes its step while the job is still active.
                stale = fulfilment(await creation)
                if (stale) {
                  staleWrite =
                    writer === 'completeJobStep'
                      ? await w.completeJobStep({ stepId: stale.id, output: { stale: true } })
                      : await w.failJobStep({ stepId: stale.id, error: { message: 'stale' } })
                }
              }
              await db.release(KEY_RECOVERY)
              expect(fulfilment(await recovery)).toBe(1)
              stale ??= fulfilment(await creation)
              // The next execution of the requeued job asks for the same step.
              expect((await w.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
              const again = await createStep(w, jobId, 's2')
              record('KR1b', { writer, creator, stale: stale?.id ?? null, staleWrite, again })
              expect(again).toMatchObject({ isNew: true, status: 'active', output: null })
              expect(again?.id).not.toBe(stale?.id)
              expect(stale).toBeNull()
              expect(creator).toEqual({ outcome: 'waiting', blockers: ['r'] })
            } finally {
              await db.release(KEY_RECOVERY)
            }
          })
        },
        TEST_MS,
      )
    }
  })

  it(
    'KR2: a retained checksum keeps every step a creator committed or returned (preserved)',
    async () => {
      await withDatabase(async (db) => {
        const w = await db.adapter('w')
        const r = await db.adapter('r')
        const { jobId, s1 } = await claimedJobWithStep(w)
        await db.installBarrier({
          name: 'kr_requeue_barrier',
          table: 'jobs_active',
          event: 'UPDATE',
          level: 'STATEMENT',
          applicationName: 'r',
          key: KEY_RECOVERY,
        })
        await db.hold(KEY_RECOVERY)
        try {
          const recovery = db.observe(r.recoverJobs({ checksums: [OLD_CHECKSUM] }))
          await db.waitingAtAdvisory('r')
          const creation = db.observe(createStep(w, jobId, 's2'))
          const creator = await db.settledOrWaiting(creation, 'w')
          await db.release(KEY_RECOVERY)
          const recovered = fulfilment(await recovery)
          const created = fulfilment(await creation)
          const steps = await db.steps(jobId)
          record('KR2', { s1, created: created?.id ?? null, creator, recovered, steps })
          const expected = [s1, ...(created ? [created.id] : [])].toSorted()
          expect(steps.active.map((step) => step.id)).toEqual(expected)
          expect(steps.archive).toEqual([])
          expect(recovered).toBe(1)
          expect((await db.job(jobId)).active).toMatchObject({ status: 'created', client_id: 'w' })
        } finally {
          await db.release(KEY_RECOVERY)
        }
      })
    },
    TEST_MS,
  )

  describe('expired archival (KR3)', () => {
    it(
      'KR3a: a creator holding the job at the lock makes archival skip it; the next pass archives its step',
      async () => {
        await withDatabase(async (db) => {
          const w = await db.adapter('w')
          const r = await db.adapter('r')
          const { jobId, s1 } = await claimedJobWithStep(w, 1_500)
          // The creator passes its job check (KEY SHARE) and then waits in its row insert.
          await db.installBarrier({
            name: 'kr_creator_barrier',
            table: 'job_steps_active',
            event: 'INSERT',
            level: 'ROW',
            applicationName: 'w',
            key: KEY_CREATOR,
            stepName: 's-late',
          })
          await db.installBarrier({
            name: 'kr_archive_barrier',
            table: 'jobs_archive',
            event: 'INSERT',
            level: 'STATEMENT',
            applicationName: 'r',
            key: KEY_RECOVERY,
          })
          await db.hold(KEY_CREATOR)
          await db.hold(KEY_RECOVERY)
          try {
            const creation = db.observe(createStep(w, jobId, 's-late'))
            await db.waitingAtAdvisory('w')
            await db.untilExpired(jobId)
            const firstRecovery = db.observe(r.recoverJobs({ checksums: [OLD_CHECKSUM] }))
            const firstOutcome = await db.settledOrAtAdvisory(firstRecovery, 'r')
            await db.release(KEY_CREATOR)
            const created = fulfilment(await creation)
            await db.release(KEY_RECOVERY)
            const firstPass = fulfilment(await firstRecovery)
            const stillActive = (await db.job(jobId)).active !== null
            const secondPass = stillActive
              ? fulfilment(await db.observe(r.recoverJobs({ checksums: [OLD_CHECKSUM] })))
              : 0
            const steps = await db.steps(jobId)
            const job = await db.job(jobId)
            record('KR3a', {
              s1,
              created: created?.id ?? null,
              firstOutcome,
              firstPass,
              secondPass,
              steps,
              job,
            })
            // Storage by row ID first: the returned step is in one of the two stores.
            expect(created).not.toBeNull()
            const stored = [...steps.active, ...steps.archive].map((step) => step.id)
            expect(stored).toContain(created!.id)
            expect(steps.active).toEqual([])
            expect(steps.archive.map((step) => step.id)).toEqual([s1, created!.id].toSorted())
            expect(job.active).toBeNull()
            expect(job.archive).toMatchObject({
              status: 'failed',
              error: { message: 'Job expired after exceeding timeout' },
            })
            expect(firstPass + secondPass).toBe(1)
            // Branch: the first pass skipped the job held by the creator.
            expect({ firstOutcome, firstPass, secondPass }).toEqual({
              firstOutcome: 'settled',
              firstPass: 0,
              secondPass: 1,
            })
          } finally {
            await db.release(KEY_CREATOR)
            await db.release(KEY_RECOVERY)
          }
        })
      },
      TEST_MS,
    )

    it(
      'KR3b: a creator reaching its job check after the archival lock waits and returns null',
      async () => {
        await withDatabase(async (db) => {
          const w = await db.adapter('w')
          const r = await db.adapter('r')
          const { jobId, s1 } = await claimedJobWithStep(w, 1_500)
          // The creator's statement fixes now() before expiry, then waits before its job check.
          await db.installBarrier({
            name: 'kr_creator_barrier',
            table: 'job_steps_active',
            event: 'INSERT',
            level: 'STATEMENT',
            applicationName: 'w',
            key: KEY_CREATOR,
          })
          await db.installBarrier({
            name: 'kr_archive_barrier',
            table: 'jobs_archive',
            event: 'INSERT',
            level: 'STATEMENT',
            applicationName: 'r',
            key: KEY_RECOVERY,
          })
          await db.hold(KEY_CREATOR)
          await db.hold(KEY_RECOVERY)
          try {
            const creation = db.observe(createStep(w, jobId, 's-late'))
            await db.waitingAtAdvisory('w')
            await db.untilExpired(jobId)
            const recovery = db.observe(r.recoverJobs({ checksums: [OLD_CHECKSUM] }))
            await db.waitingAtAdvisory('r')
            await db.release(KEY_CREATOR)
            const creator = await db.settledOrWaiting(creation, 'w')
            await db.release(KEY_RECOVERY)
            const recovered = fulfilment(await recovery)
            const created = fulfilment(await creation)
            const steps = await db.steps(jobId)
            const job = await db.job(jobId)
            record('KR3b', { s1, created: created?.id ?? null, creator, recovered, steps, job })
            if (created) {
              const stored = [...steps.active, ...steps.archive].map((step) => step.id)
              expect(stored).toContain(created.id)
            }
            expect(steps).toEqual({ active: [], archive: [{ id: s1, status: 'active' }] })
            expect(job.archive?.['status']).toBe('failed')
            expect(recovered).toBe(1)
            expect(created).toBeNull()
            expect(creator).toEqual({ outcome: 'waiting', blockers: ['r'] })
          } finally {
            await db.release(KEY_CREATOR)
            await db.release(KEY_RECOVERY)
          }
        })
      },
      TEST_MS,
    )

    // S2 freshness, not a latest-version guarantee. completeJobStep is not used:
    // its expiry guard rejects every write on an expired job.
    const writers = [
      {
        name: 'failJobStep',
        write: (w: Adapter, stepId: string) => w.failJobStep({ stepId, error: { message: 'x' } }),
        expected: { status: 'failed', retries_count: 0, delayed_ms: null },
      },
      {
        name: 'delayJobStep',
        write: (w: Adapter, stepId: string) =>
          w.delayJobStep({ stepId, delayMs: 1_234, error: { message: 'x' } }),
        expected: { status: 'active', retries_count: 1, delayed_ms: 1_234 },
      },
      {
        name: 'cancelJobStep',
        write: (w: Adapter, stepId: string) => w.cancelJobStep({ stepId }),
        expected: { status: 'cancelled', retries_count: 0, delayed_ms: null },
      },
    ]
    for (const writer of writers) {
      it(
        `KR3c: archival copies a ${writer.name} write committed after the job was selected`,
        async () => {
          await withDatabase(async (db) => {
            const w = await db.adapter('w')
            const r = await db.adapter('r')
            const { jobId, s1 } = await claimedJobWithStep(w, 500)
            // Single-statement shape: pauses after its snapshot, before its job lock.
            await db.installBarrier({
              name: 'kr_archive_barrier',
              table: 'jobs_archive',
              event: 'INSERT',
              level: 'STATEMENT',
              applicationName: 'r',
              key: KEY_RECOVERY,
            })
            await db.hold(KEY_RECOVERY)
            await db.untilExpired(jobId)
            // Lock-first shape: pauses after the archival job lock, before the copy.
            const gate = gateRecovery(r, { transaction: 1, beforeStatement: 2 })
            try {
              const recovery = db.observe(r.recoverJobs({ checksums: [OLD_CHECKSUM] }))
              const pause = await db.firstPause(gate, 'r')
              const written = fulfilment(await db.observe(writer.write(w, s1)))
              await db.release(KEY_RECOVERY)
              gate.release()
              const recovered = fulfilment(await recovery)
              const archived = await db.admin`
                SELECT id, status, retries_count, delayed_ms FROM duron.job_steps_archive
                WHERE job_id = ${jobId}`
              const steps = await db.steps(jobId)
              record('KR3c', { writer: writer.name, pause, written, recovered, archived })
              expect(written).toBe(true)
              expect(steps.active).toEqual([])
              expect([...archived]).toEqual([{ id: s1, ...writer.expected }])
              expect(recovered).toBe(1)
              expect(pause).toBe('barrier')
            } finally {
              gate.release()
              await db.release(KEY_RECOVERY)
            }
          })
        },
        TEST_MS,
      )
    }
  })

  it(
    'KR5: a creator holding the job makes requeue skip it; the next pass requeues and discards (preserved)',
    async () => {
      await withDatabase(async (db) => {
        const w = await db.adapter('w')
        const r = await db.adapter('r')
        const { jobId, s1 } = await claimedJobWithStep(w)
        await db.installBarrier({
          name: 'kr_creator_barrier',
          table: 'job_steps_active',
          event: 'INSERT',
          level: 'ROW',
          applicationName: 'w',
          key: KEY_CREATOR,
          stepName: 's2',
        })
        await db.hold(KEY_CREATOR)
        try {
          const creation = db.observe(createStep(w, jobId, 's2'))
          await db.waitingAtAdvisory('w')
          const firstPass = fulfilment(
            await db.observe(r.recoverJobs({ checksums: [NEW_CHECKSUM] })),
          )
          await db.release(KEY_CREATOR)
          const created = fulfilment(await creation)
          const secondPass = fulfilment(
            await db.observe(r.recoverJobs({ checksums: [NEW_CHECKSUM] })),
          )
          const steps = await db.steps(jobId)
          record('KR5', { s1, created: created?.id ?? null, firstPass, secondPass, steps })
          expect(created).not.toBeNull()
          expect(steps).toEqual({ active: [], archive: [] })
          expect({ firstPass, secondPass }).toEqual({ firstPass: 0, secondPass: 1 })
          expect((await db.job(jobId)).active).toMatchObject({ status: 'created', client_id: 'w' })
        } finally {
          await db.release(KEY_CREATOR)
        }
      })
    },
    TEST_MS,
  )

  it(
    'KR7: each phase uses its BEGIN-time now(); a job expiring before the requeue phase is deferred',
    async () => {
      await withDatabase(async (db) => {
        const w = await db.adapter('w')
        const r = await db.adapter('r')
        const expired = await createJob(w, { timeoutMs: 300 })
        const straddling = await createJob(w, { timeoutMs: 1_500 })
        expect((await w.fetch({ batch: 2 })).map((job) => job.id).toSorted()).toEqual(
          [expired, straddling].toSorted(),
        )
        const expiredStep = (await createStep(w, expired, 's1'))!
        const straddlingStep = (await createStep(w, straddling, 's1'))!
        await db.untilExpired(expired)
        // Pause the archival transaction after BEGIN, before its job lock.
        const gate = gateRecovery(r, { transaction: 1, beforeStatement: 1 })
        try {
          const recovery = db.observe(r.recoverJobs({ checksums: [OLD_CHECKSUM] }))
          await within(gate.reached, 'archival transaction barrier')
          const [begin] = await db.admin`
            SELECT xact_start::text AS xact_start FROM pg_stat_activity
            WHERE datname = current_database() AND application_name = 'r'
              AND xact_start IS NOT NULL`
          // The straddling job expires after archival's BEGIN and before requeue's.
          await db.untilExpired(straddling)
          gate.release()
          const firstPass = fulfilment(await recovery)
          const archivedJob = (await db.job(expired)).archive
          const [archivedStep] = await db.admin`
            SELECT job_finished_at::text AS job_finished_at FROM duron.job_steps_archive
            WHERE id = ${expiredStep.id}`
          const deferred = await db.job(straddling)
          const deferredSteps = await db.steps(straddling)
          record('KR7', { begin, firstPass, archivedJob, archivedStep, deferred, deferredSteps })
          expect(firstPass).toBe(1)
          expect(archivedJob).toMatchObject({
            status: 'failed',
            finished_at: begin!['xact_start'],
            updated_at: begin!['xact_start'],
          })
          expect(archivedStep).toEqual({ job_finished_at: begin!['xact_start'] })
          expect(deferred.archive).toBeNull()
          expect(deferred.active).toMatchObject({ status: 'active', client_id: 'w' })
          expect(deferredSteps).toEqual({
            active: [{ id: straddlingStep.id, status: 'active' }],
            archive: [],
          })
          // The next pass archives the deferred job.
          expect(fulfilment(await db.observe(r.recoverJobs({ checksums: [OLD_CHECKSUM] })))).toBe(1)
          expect((await db.job(straddling)).archive?.['status']).toBe('failed')
        } finally {
          gate.release()
        }
      })
    },
    TEST_MS,
  )

  it(
    'KR8: a stop before the modifying statement rolls the phase back and rejects recovery',
    async () => {
      await withDatabase(async (db) => {
        const w = await db.adapter('w')
        const r = await db.adapter('r')
        const { jobId, s1 } = await claimedJobWithStep(w, 300)
        await db.untilExpired(jobId)
        const probe = r as unknown as { _close: () => Promise<void> }
        const close = probe._close
        const closeFailure = new Error('injected before owned close')
        // Keep the connection usable: this is a lifecycle gate, not a socket fault.
        probe._close = async () => {
          throw closeFailure
        }
        const gate = gateRecovery(r, { transaction: 1, beforeStatement: 2 })
        try {
          const recovery = db.observe(r.recoverJobs({ checksums: [OLD_CHECKSUM] }))
          await within(gate.reached, 'archival modifying-statement barrier')
          const stopped = await r.stop().catch((error: unknown) => error)
          expect(stopped).toBeInstanceOf(AggregateError)
          expect((stopped as AggregateError).errors).toContain(closeFailure)
          gate.release()
          const error = errorMessages(rejection(await recovery))
          const job = await db.job(jobId)
          const steps = await db.steps(jobId)
          record('KR8', { error, job, steps })
          expect(error).toContain('ordinary work has drained')
          expect(job.archive).toBeNull()
          expect(job.active).toMatchObject({ status: 'active', client_id: 'w' })
          expect(steps).toEqual({ active: [{ id: s1, status: 'active' }], archive: [] })
          // The rolled-back phase released its job lock: another recovery archives the job.
          const r2 = await db.adapter('r2')
          expect(await r2.recoverJobs({ checksums: [OLD_CHECKSUM] })).toBe(1)
          expect((await db.steps(jobId)).archive).toEqual([{ id: s1, status: 'active' }])
          probe._close = close
          expect(await r.stop()).toBe(true)
        } finally {
          gate.release()
          probe._close = close
        }
      })
    },
    TEST_MS,
  )

  describe('competitors against a requeue holding the job (KR9, preserved)', () => {
    it(
      'KR9: a cancellation waits for the requeue and then cancels the requeued job',
      async () => {
        await withDatabase(async (db) => {
          const w = await db.adapter('w')
          const r = await db.adapter('r')
          const c = await db.adapter('c')
          const { jobId, s1 } = await claimedJobWithStep(w)
          try {
            const { recovery } = await recoveryHoldingJob(db, r, s1)
            const cancel = db.observe(c.cancelJob({ jobId }))
            const waited = await db.settledOrWaiting(cancel, 'c')
            await db.releaseStepRow()
            expect(fulfilment(await recovery)).toBe(1)
            expect(fulfilment(await cancel)).toBe(true)
            const job = await db.job(jobId)
            const steps = await db.steps(jobId)
            record('KR9-cancel', { waited, job, steps })
            expect(waited).toEqual({ outcome: 'waiting', blockers: ['r'] })
            expect(job.archive?.['status']).toBe('cancelled')
            expect(steps).toEqual({ active: [], archive: [] })
          } finally {
            await db.releaseStepRow()
          }
        })
      },
      TEST_MS,
    )

    it(
      'KR9: deleteJob, a second recovery and a claim do not wait and leave the held job alone',
      async () => {
        await withDatabase(async (db) => {
          const w = await db.adapter('w')
          const r = await db.adapter('r')
          const r2 = await db.adapter('r2')
          const d = await db.adapter('d')
          const f = await db.adapter('f')
          const { jobId, s1 } = await claimedJobWithStep(w)
          try {
            const { recovery } = await recoveryHoldingJob(db, r, s1)
            const deleted = fulfilment(await db.observe(d.deleteJob({ jobId })))
            const second = fulfilment(
              await db.observe(r2.recoverJobs({ checksums: [NEW_CHECKSUM] })),
            )
            const claimed = fulfilment(await db.observe(f.fetch({ batch: 1 })))
            await db.releaseStepRow()
            const recovered = fulfilment(await recovery)
            record('KR9-skip', {
              deleted,
              second,
              claimed: claimed.map((job) => job.id),
              recovered,
            })
            expect({ deleted, second, claimed, recovered }).toEqual({
              deleted: false,
              second: 0,
              claimed: [],
              recovered: 1,
            })
            expect(await db.steps(jobId)).toEqual({ active: [], archive: [] })
            expect((await f.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
          } finally {
            await db.releaseStepRow()
          }
        })
      },
      TEST_MS,
    )
  })
})

// Sequential selection, counts, fields and array binding on both SQL engines (KR6/KR10/KR11).
// No concurrency is claimed here; PGLite runs one transaction at a time.
const engines: AdapterFactory[] = [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true'
    ? [
        {
          name: 'postgres' as const,
          create: async () => {
            const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
              containerName: 'duron-postgres-test',
              port: 5440,
            })
            return {
              adapter: new PostgresAdapter({ connection: CONNECTION_URL }),
              deleteDb,
              connectionUrl: CONNECTION_URL,
            }
          },
        },
      ]
    : []),
]

for (const factory of engines) {
  describe(`Recovery selection and binding with ${factory.name}`, () => {
    async function withAdapter(test: (adapter: Adapter) => Promise<void>): Promise<void> {
      const instance = await factory.create()
      instance.adapter.setId('r')
      try {
        await instance.adapter.start()
        await test(instance.adapter)
      } finally {
        // A failed stop retains the database rather than dropping it.
        await instance.adapter.stop()
        await instance.deleteDb()
      }
    }

    async function claimAs(adapter: Adapter, owner: string, timeoutMs: number, checksum: string) {
      adapter.setId(owner)
      const jobId = await createJob(adapter, { timeoutMs, checksum })
      expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
      const step = (await createStep(adapter, jobId, 's1'))!
      return { jobId, stepId: step.id }
    }

    it(
      'KR6: keeps selection, counts, checksum retention and written fields',
      async () => {
        await withAdapter(async (adapter) => {
          const ownExpired = await claimAs(adapter, 'r', 300, OLD_CHECKSUM)
          const deadExpired = await claimAs(adapter, 'dead', 300, OLD_CHECKSUM)
          const ownDiscard = await claimAs(adapter, 'r', 60_000, OLD_CHECKSUM)
          const ownRetain = await claimAs(adapter, 'r', 60_000, 'kept')
          const deadDiscard = await claimAs(adapter, 'dead', 60_000, OLD_CHECKSUM)
          adapter.setId('alive')
          await adapter.heartbeat()
          const alive = await claimAs(adapter, 'alive', 60_000, OLD_CHECKSUM)
          const aliveExpired = await claimAs(adapter, 'alive', 300, OLD_CHECKSUM)
          const completed = await claimAs(adapter, 'r', 60_000, OLD_CHECKSUM)
          expect(await adapter.completeJob({ jobId: completed.jobId, output: { ok: 1 } })).toBe(
            true,
          )
          const created = await createJob(adapter)
          adapter.setId('r')
          await Bun.sleep(400)

          const recovered = await adapter.recoverJobs({ checksums: ['kept'] })

          const job = (id: string) => adapter.getJobById(id)
          const stepStatuses = async (jobId: string) =>
            (await adapter.getJobSteps({ jobId })).steps.map((step) => [step.id, step.status])
          const seeded = {
            ownExpired,
            deadExpired,
            ownDiscard,
            ownRetain,
            deadDiscard,
            alive,
            aliveExpired,
            completed,
          }
          const snapshot: Record<string, unknown> = { recovered }
          for (const [label, seed] of Object.entries(seeded)) {
            const value = await job(seed.jobId)
            snapshot[label] = {
              id: seed.jobId,
              status: value?.status,
              clientId: value?.clientId,
              error: value?.error,
              steps: await stepStatuses(seed.jobId),
            }
          }
          snapshot['created'] = { id: created, status: (await job(created))?.status }
          record(`KR6 ${factory.name}`, snapshot)
          expect(recovered).toBe(5)
          for (const archived of [ownExpired, deadExpired]) {
            const value = await job(archived.jobId)
            expect(value).toMatchObject({
              status: 'failed',
              error: { message: 'Job expired after exceeding timeout' },
              clientId: archived === ownExpired ? 'r' : 'dead',
            })
            expect(value?.finishedAt).not.toBeNull()
            expect(value?.finishedAt?.getTime()).toBe(value?.updatedAt?.getTime())
            expect(await stepStatuses(archived.jobId)).toEqual([[archived.stepId, 'active']])
          }
          for (const requeued of [ownDiscard, ownRetain, deadDiscard]) {
            expect(await job(requeued.jobId)).toMatchObject({
              status: 'created',
              clientId: requeued === deadDiscard ? 'dead' : 'r',
              startedAt: null,
              expiresAt: null,
              finishedAt: null,
              output: null,
              error: null,
            })
          }
          expect(await stepStatuses(ownDiscard.jobId)).toEqual([])
          expect(await stepStatuses(deadDiscard.jobId)).toEqual([])
          expect(await stepStatuses(ownRetain.jobId)).toEqual([[ownRetain.stepId, 'active']])
          for (const untouched of [alive, aliveExpired]) {
            expect(await job(untouched.jobId)).toMatchObject({
              status: 'active',
              clientId: 'alive',
            })
            expect(await stepStatuses(untouched.jobId)).toEqual([[untouched.stepId, 'active']])
          }
          expect(await job(completed.jobId)).toMatchObject({ status: 'completed', clientId: 'r' })
          expect(await job(created)).toMatchObject({ status: 'created' })
          expect(await adapter.recoverJobs({ checksums: ['kept'] })).toBe(0)
        })
      },
      TEST_MS,
    )

    it(
      'KR11: binds each phase ID set as one uuid[] parameter (none, one and many IDs)',
      async () => {
        await withAdapter(async (adapter) => {
          // None: each phase issues only its lock statement.
          const none = await recordTransactions(adapter, () =>
            adapter.recoverJobs({ checksums: [NEW_CHECKSUM] }),
          )
          expect(none.result).toBe(0)
          expect(none.statements.map((statement) => statement.transaction)).toEqual([1, 2])
          for (const statement of none.statements) {
            expect(statement.sql).toContain('FOR UPDATE OF j SKIP LOCKED')
            expect(statement.sql).not.toContain('ANY(')
          }

          // The first successful recovery above was this adapter's only own-id pass, so the
          // jobs below are claimed by a dead owner (no liveness row).
          // One requeued job.
          const one = await claimAs(adapter, 'dead', 60_000, OLD_CHECKSUM)
          adapter.setId('r')
          const single = await recordTransactions(adapter, () =>
            adapter.recoverJobs({ checksums: [NEW_CHECKSUM] }),
          )
          expect(single.result).toBe(1)
          expect(single.statements.map((statement) => statement.transaction)).toEqual([1, 2, 2])
          expect(single.statements[2]!.sql).toContain('::uuid[]')
          expect(arrays(single.statements[2]!)).toEqual([[one.jobId]])
          expect(await adapter.getJobSteps({ jobId: one.jobId })).toMatchObject({ steps: [] })

          // Many: expired archival and requeue each bind all their IDs in one parameter.
          const expiring: string[] = []
          const running: string[] = []
          for (let index = 0; index < 3; index++) {
            expiring.push(await createJob(adapter, { timeoutMs: 300 }))
          }
          for (let index = 0; index < 30; index++) running.push(await createJob(adapter))
          // The earlier requeued job is claimable again too.
          adapter.setId('dead')
          expect(await adapter.fetch({ batch: 100 })).toHaveLength(34)
          adapter.setId('r')
          await Bun.sleep(400)
          const many = await recordTransactions(adapter, () =>
            adapter.recoverJobs({ checksums: [NEW_CHECKSUM] }),
          )
          expect(many.result).toBe(34)
          const [, archival, , requeue] = many.statements
          const [archivalIds] = arrays(archival!) as string[][]
          const [requeueIds] = arrays(requeue!) as string[][]
          record(`KR11 ${factory.name}`, {
            transactions: many.statements.map((statement) => statement.transaction),
            archivalParams: archival!.params.length,
            requeueParams: requeue!.params.length,
            archivalIds: archivalIds?.length,
            requeueIds: requeueIds?.length,
          })
          expect(many.statements.map((statement) => statement.transaction)).toEqual([1, 1, 2, 2])
          expect(arrays(archival!)).toHaveLength(1)
          expect(arrays(requeue!)).toHaveLength(1)
          expect(archivalIds!.toSorted()).toEqual(expiring.toSorted())
          expect(requeueIds!.toSorted()).toEqual([...running, one.jobId].toSorted())
          expect(requeue!.params.length).toBeLessThan(30)
          for (const id of expiring) {
            expect((await adapter.getJobById(id))?.status).toBe('failed')
          }
        })
      },
      TEST_MS,
    )
  })
}

import { describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'
import pino from 'pino'
import postgres from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { type Adapter, type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'
import { getPostgresConnection } from './docker.js'

// ============================================================================
// cancel-storage
// ============================================================================
{
  // Native PostgreSQL cancellation/storage regressions (issue 12a). Public Adapter
  // results are decisive. Supplements, each in a fresh owned database only:
  // a one-shot test-only statement barrier inside one adapter transaction,
  // SELECT-only native observation of lock waits and committed rows by ID,
  // owned step-row locks that hold real recovery statements, and owned
  // application_name-filtered advisory-lock triggers.

  const BARRIER_KEY = 91_201
  const OBSERVE_MS = 2_000
  const TEST_MS = 30_000

  type Settled<T> = { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown }

  function observe<T>(promise: Promise<T>): Promise<Settled<T>> {
    return promise.then(
      (value) => ({ status: 'fulfilled', value }),
      (reason: unknown) => ({ status: 'rejected', reason }),
    )
  }

  function sqlState(error: unknown): unknown {
    let cause = error as { code?: unknown; cause?: unknown } | null | undefined
    for (let depth = 0; cause && depth < 5; depth++) {
      if (typeof cause.code === 'string') return cause.code
      cause = cause.cause as typeof cause
    }
    return undefined
  }

  function fulfilment<T>(settled: Settled<T>): T {
    if (settled.status === 'rejected') {
      throw new Error(`Expected fulfilment, got SQLSTATE ${String(sqlState(settled.reason))}`, {
        cause: settled.reason,
      })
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

  type Gate = { reached: Promise<void>; release: () => void; fail: (error: Error) => void }
  type StatementStarter = 'select' | 'insert' | 'update' | 'delete' | 'execute'
  type StatementPause = { beforeStatement: number; starter: StatementStarter }

  // Statement roles inside the built-in terminators; statement 1 is the job-row lock.
  // The job-row archive copy is a raw INSERT ... SELECT, so its builder kind is execute.
  const CANCEL_AFTER_LOCK: StatementPause = { beforeStatement: 2, starter: 'update' }
  const CANCEL_AFTER_STEP_UPDATE: StatementPause = { beforeStatement: 3, starter: 'execute' }
  const CANCEL_AFTER_STEP_ARCHIVE: StatementPause = { beforeStatement: 5, starter: 'delete' }
  const TERMINATE_AFTER_LOCK: StatementPause = { beforeStatement: 2, starter: 'execute' }

  // Test-only barrier: pauses the adapter's next transaction before the given
  // statement (checked by its builder kind), or before COMMIT. fail() rejects
  // inside the callback, so the transaction really rolls back. `reached` rejects
  // if the transaction ends without reaching the barrier. Callers release in finally.
  function gateNextTransaction(adapter: PostgresAdapter, pause: StatementPause | 'commit'): Gate {
    const db = (adapter as unknown as { db: { transaction: (...args: any[]) => Promise<unknown> } })
      .db
    const guarded = db.transaction
    const reached = Promise.withResolvers<void>()
    const open = Promise.withResolvers<void>()
    open.promise.catch(() => undefined)
    reached.promise.catch(() => undefined)
    const hold = async () => {
      reached.resolve()
      await open.promise
    }
    const endedEarly = () => reached.reject(new Error('Transaction ended before the barrier'))
    db.transaction = (work: (tx: unknown) => Promise<unknown>, config: unknown) => {
      db.transaction = guarded
      const transaction = guarded.call(
        db,
        async (tx: object) => {
          if (pause === 'commit') {
            const result = await work(tx)
            await hold()
            return result
          }
          return work(pauseBeforeStatement(tx, pause, hold, (error) => reached.reject(error)))
        },
        config,
      )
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

  const STATEMENT_STARTERS = new Set(['select', 'insert', 'update', 'delete', 'execute'])

  function pauseBeforeStatement(
    tx: object,
    pause: StatementPause,
    hold: () => Promise<void>,
    mismatch: (error: Error) => void,
  ): object {
    let count = 0
    const chain = (builder: object, index: number, starter: string): object =>
      new Proxy(builder, {
        get(object, property) {
          if (property === 'then') {
            return (onFulfilled: never, onRejected: never) =>
              (async () => {
                if (index === pause.beforeStatement) {
                  if (starter === pause.starter) await hold()
                  else mismatch(new Error(`Statement ${index} is ${starter}, not ${pause.starter}`))
                }
                return await (object as PromiseLike<unknown>)
              })().then(onFulfilled, onRejected)
          }
          const value = Reflect.get(object, property, object)
          if (typeof value !== 'function') return value
          return (...args: unknown[]) => {
            const next = value.apply(object, args)
            return next && typeof next === 'object' ? chain(next, index, starter) : next
          }
        },
      })
    return new Proxy(tx, {
      get(object, property) {
        const value = Reflect.get(object, property, object)
        if (typeof property === 'string' && STATEMENT_STARTERS.has(property)) {
          return (...args: unknown[]) => chain(value.apply(object, args), ++count, property)
        }
        return typeof value === 'function' ? value.bind(object) : value
      },
    })
  }

  type StepRow = { id: string; status: string }

  async function cancelDatabase() {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    const url = new URL(CONNECTION_URL)
    const name = url.pathname.slice(1)
    const session = (applicationName: string, max = 1) =>
      postgres(CONNECTION_URL, {
        max,
        connection: { application_name: applicationName, statement_timeout: 5_000 },
      })
    const admin = session('cs-admin')
    const barrier = session('cs-barrier')
    const locker = session('cs-locker')
    const adapters: PostgresAdapter[] = []
    const inFlight: Promise<unknown>[] = []
    let lockHolder: { release: () => void; done: Promise<unknown> } | null = null

    const adapter = async (id: string) => {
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
    }

    return {
      admin,
      adapter,
      // Observes a call without rejecting and tracks it so cleanup awaits it after
      // every gate has been released.
      observe<T>(promise: Promise<T>): Promise<Settled<T>> {
        const settled = observe(promise)
        inFlight.push(settled)
        return settled
      },
      // SELECT-only: the named sessions' current lock waits and their blockers.
      async lockWaitBlockers(applicationName: string): Promise<string[] | null> {
        const rows = await admin`
        SELECT a.wait_event_type, ARRAY(
          SELECT b.application_name FROM pg_stat_activity b
          WHERE b.pid = ANY(pg_blocking_pids(a.pid))
        ) AS blockers
        FROM pg_stat_activity a
        WHERE a.datname = current_database() AND a.application_name = ${applicationName}
          AND a.wait_event_type = 'Lock'`
        return rows.length > 0 ? (rows.flatMap((row) => row['blockers']) as string[]) : null
      },
      // Resolves to the first of: the pending call settled, or its session waits on a lock.
      async settledOrWaiting(
        pending: Promise<Settled<unknown>>,
        applicationName: string,
      ): Promise<{ outcome: 'settled' } | { outcome: 'waiting'; blockers: string[] }> {
        let settled = false
        void pending.then(() => (settled = true))
        let blockers: string[] | null = null
        await eventually(async () => {
          if (settled) return true
          blockers = await this.lockWaitBlockers(applicationName)
          return blockers !== null
        })
        return settled ? { outcome: 'settled' } : { outcome: 'waiting', blockers: blockers! }
      },
      async waitingAtAdvisory(applicationName: string): Promise<void> {
        await eventually(async () => {
          const rows = await admin`
          SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE l.locktype = 'advisory' AND NOT l.granted AND a.application_name = ${applicationName}`
          return rows.length > 0
        })
      },
      async job(jobId: string) {
        const active =
          await admin`SELECT status, client_id, started_at FROM duron.jobs_active WHERE id = ${jobId}`
        const archive = await admin`
        SELECT status, client_id, started_at, finished_at, expires_at, error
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
          .begin(async (tx) => {
            await tx`SELECT id FROM duron.job_steps_active WHERE id = ${stepId} FOR UPDATE`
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
      // Owned test-only trigger: the named session's step INSERT waits on the barrier.
      async installStepInsertBarrier(applicationName: string, stepName: string): Promise<void> {
        await admin.unsafe(`
        CREATE FUNCTION duron.cs_step_insert_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF current_setting('application_name') = '${applicationName}' AND NEW.name = '${stepName}' THEN
            PERFORM pg_advisory_xact_lock(${BARRIER_KEY});
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER cs_step_insert_barrier BEFORE INSERT ON duron.job_steps_active
          FOR EACH ROW EXECUTE FUNCTION duron.cs_step_insert_barrier();
      `)
      },
      // Owned test-only trigger: the named session's claim UPDATE waits on the
      // barrier after its statement snapshot exists, before candidate locks.
      async installClaimBarrier(applicationName: string): Promise<void> {
        await admin.unsafe(`
        CREATE FUNCTION duron.cs_claim_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF current_setting('application_name') = '${applicationName}' THEN
            PERFORM pg_advisory_xact_lock(${BARRIER_KEY});
          END IF;
          RETURN NULL;
        END $$;
        CREATE TRIGGER cs_claim_barrier BEFORE UPDATE ON duron.jobs_active
          FOR EACH STATEMENT EXECUTE FUNCTION duron.cs_claim_barrier();
      `)
      },
      async hold(): Promise<void> {
        await barrier`SELECT pg_advisory_lock(${BARRIER_KEY})`
      },
      async release(): Promise<void> {
        await barrier`SELECT pg_advisory_unlock_all()`
      },
      // Drop only after fresh evidence of zero other sessions; otherwise retain and fail.
      async cleanup(): Promise<void> {
        try {
          lockHolder?.release()
          await lockHolder?.done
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
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`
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

  type CancelDatabase = Awaited<ReturnType<typeof cancelDatabase>>

  let jobCounter = 0

  async function createJob(adapter: PostgresAdapter, timeoutMs = 60_000): Promise<string> {
    const index = ++jobCounter
    return (await adapter.createJob({
      queue: 'cancel-action',
      groupKey: `cancel-group-${index}`,
      input: { index },
      timeoutMs,
      checksum: 'cancel-checksum',
      concurrencyLimit: 100,
      concurrencyStepLimit: 10,
    }))!
  }

  // Worker W claims a job and creates step s1 (left active unless completed).
  async function claimedJobWithStep(w: PostgresAdapter, timeoutMs = 60_000, completeStep = false) {
    const jobId = await createJob(w, timeoutMs)
    const claimed = await w.fetch({ batch: 1 })
    expect(claimed.map((job) => job.id)).toEqual([jobId])
    const s1 = (await createStep(w, jobId, 's1'))!
    expect(s1).not.toBeNull()
    if (completeStep)
      expect(await w.completeJobStep({ stepId: s1.id, output: { s1: 1 } })).toBe(true)
    return { jobId, s1: s1.id }
  }

  function createStep(adapter: PostgresAdapter, jobId: string, name: string) {
    return adapter.createOrRecoverJobStep({ jobId, name, timeoutMs: 60_000, retriesLimit: 0 })
  }

  // Keeps the primary test failure when cleanup also fails (and retains the database).
  async function withDatabase(test: (db: CancelDatabase) => Promise<void>): Promise<void> {
    const db = await cancelDatabase()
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
      // AggregateError keeps both the primary failure and the cleanup failure.
      // oxlint-disable-next-line preserve-caught-error
      throw new AggregateError([failure, cleanupError], 'Test failed and cleanup failed')
    }
    if (failed) throw failure
  }

  // Recovery's requeue/expired archival lock the job row and then block on an
  // owned step-row lock, so they hold the job while the stale call arrives.
  async function recoveryHoldingJob(db: CancelDatabase, r: PostgresAdapter, s1: string) {
    await db.lockStepRow(s1)
    const recovery = db.observe(r.recoverJobs({ checksums: ['other-checksum'] }))
    expect(await db.settledOrWaiting(recovery, 'r')).toEqual({
      outcome: 'waiting',
      blockers: ['cs-locker'],
    })
    // Wrapped so the async helper does not adopt (await) the held recovery.
    return { recovery }
  }

  const suite = process.env['POSTGRES_TEST'] === 'true' ? describe : describe.skip
  suite('Native PostgreSQL cancellation storage', () => {
    describe('step creation racing a cancellation (A/B/C)', () => {
      const cases = [
        { name: 'A: paused before COMMIT (after DELETE)', pause: 'commit' as const },
        { name: 'B: paused after the step status UPDATE', pause: CANCEL_AFTER_STEP_UPDATE },
        { name: 'C: paused after the step archive copy', pause: CANCEL_AFTER_STEP_ARCHIVE },
      ]
      for (const scenario of cases) {
        it(
          `rejects the racing creation with null and archives only committed steps (${scenario.name})`,
          async () => {
            await withDatabase(async (db) => {
              const w = await db.adapter('w')
              const c = await db.adapter('c')
              const { jobId, s1 } = await claimedJobWithStep(w, 60_000, true)
              const gate = gateNextTransaction(c, scenario.pause)
              try {
                const cancel = db.observe(c.cancelJob({ jobId }))
                await gate.reached
                const creation = db.observe(createStep(w, jobId, 's2'))
                const observed = await db.settledOrWaiting(creation, 'w')
                gate.release()
                const created = fulfilment(await creation)
                expect(fulfilment(await cancel)).toBe(true)
                // Storage by row ID first: any step the creator reports must be archived cancelled.
                const steps = await db.steps(jobId)
                expect(steps.active).toEqual([])
                if (created)
                  expect(steps.archive).toContainEqual({ id: created.id, status: 'cancelled' })
                expect(steps.archive).toEqual([{ id: s1, status: 'cancelled' }])
                expect(created).toBeNull()
                expect((await db.job(jobId)).archive?.['status']).toBe('cancelled')
                // Native supplement: the creator waited on the cancelling transaction.
                expect(observed).toEqual({ outcome: 'waiting', blockers: ['c'] })
              } finally {
                gate.release()
              }
            })
          },
          TEST_MS,
        )
      }
    })

    it(
      'G: makes a cancellation wait for a creator already holding the job, then archives its step cancelled',
      async () => {
        await withDatabase(async (db) => {
          const w = await db.adapter('w')
          const c = await db.adapter('c')
          const { jobId, s1 } = await claimedJobWithStep(w)
          await db.installStepInsertBarrier('w', 'gated')
          await db.hold()
          let creation: Promise<Settled<unknown>> | undefined
          let cancel: Promise<Settled<boolean>> | undefined
          try {
            creation = db.observe(createStep(w, jobId, 'gated'))
            await db.waitingAtAdvisory('w')
            cancel = db.observe(c.cancelJob({ jobId }))
            const observed = await db.settledOrWaiting(cancel, 'c')
            await db.release()
            const step = fulfilment(await creation) as { id: string } | null
            expect(step).not.toBeNull()
            expect(fulfilment(await cancel)).toBe(true)
            expect(observed).toEqual({ outcome: 'waiting', blockers: ['w'] })
            const steps = await db.steps(jobId)
            expect(steps.active).toEqual([])
            expect(steps.archive).toHaveLength(2)
            expect(steps.archive).toContainEqual({ id: s1, status: 'cancelled' })
            expect(steps.archive).toContainEqual({ id: step!.id, status: 'cancelled' })
          } finally {
            await db.release()
            await creation
            await cancel
          }
        })
      },
      TEST_MS,
    )

    describe('status writes racing a cancellation (H, preserved)', () => {
      it(
        'H1: a step completion before the step UPDATE succeeds and is then archived cancelled',
        async () => {
          await withDatabase(async (db) => {
            const w = await db.adapter('w')
            const c = await db.adapter('c')
            const { jobId, s1 } = await claimedJobWithStep(w)
            const gate = gateNextTransaction(c, CANCEL_AFTER_LOCK)
            try {
              const cancel = db.observe(c.cancelJob({ jobId }))
              await gate.reached
              expect(
                fulfilment(await db.observe(w.completeJobStep({ stepId: s1, output: 1 }))),
              ).toBe(true)
              gate.release()
              expect(fulfilment(await cancel)).toBe(true)
              expect(await db.steps(jobId)).toEqual({
                active: [],
                archive: [{ id: s1, status: 'cancelled' }],
              })
            } finally {
              gate.release()
            }
          })
        },
        TEST_MS,
      )

      it(
        'H2: a step completion after the step UPDATE waits and returns false',
        async () => {
          await withDatabase(async (db) => {
            const w = await db.adapter('w')
            const c = await db.adapter('c')
            const { jobId, s1 } = await claimedJobWithStep(w)
            const gate = gateNextTransaction(c, CANCEL_AFTER_STEP_UPDATE)
            try {
              const cancel = db.observe(c.cancelJob({ jobId }))
              await gate.reached
              const completion = db.observe(w.completeJobStep({ stepId: s1, output: 1 }))
              expect((await db.settledOrWaiting(completion, 'w')).outcome).toBe('waiting')
              gate.release()
              expect(fulfilment(await completion)).toBe(false)
              expect(fulfilment(await cancel)).toBe(true)
              expect(await db.steps(jobId)).toEqual({
                active: [],
                archive: [{ id: s1, status: 'cancelled' }],
              })
            } finally {
              gate.release()
            }
          })
        },
        TEST_MS,
      )
    })

    it(
      'RB: a rolled-back cancellation releases a waiting creator and status write without archiving',
      async () => {
        await withDatabase(async (db) => {
          const w = await db.adapter('w')
          const c = await db.adapter('c')
          const { jobId, s1 } = await claimedJobWithStep(w)
          const gate = gateNextTransaction(c, CANCEL_AFTER_STEP_UPDATE)
          try {
            const cancel = db.observe(c.cancelJob({ jobId }))
            await gate.reached
            const creation = db.observe(createStep(w, jobId, 's2'))
            expect(await db.settledOrWaiting(creation, 'w')).toEqual({
              outcome: 'waiting',
              blockers: ['c'],
            })
            const completion = db.observe(w.completeJobStep({ stepId: s1, output: 1 }))
            gate.fail(new Error('forced cancellation rollback'))
            expect((rejection(await cancel) as Error).message).toBe('forced cancellation rollback')
            const step = fulfilment(await creation) as { id: string } | null
            expect(step).not.toBeNull()
            expect(fulfilment(await completion)).toBe(true)
            const job = await db.job(jobId)
            expect(job.archive).toBeNull()
            expect(job.active?.['status']).toBe('active')
            expect((await db.steps(jobId)).archive).toEqual([])
          } finally {
            gate.release()
          }
        })
      },
      TEST_MS,
    )

    describe('competing terminators (I/I2)', () => {
      const terminators = [
        {
          name: 'completeJob',
          run: (w: PostgresAdapter, jobId: string) => w.completeJob({ jobId, output: { ok: 1 } }),
        },
        {
          name: 'failJob',
          run: (w: PostgresAdapter, jobId: string) => w.failJob({ jobId, error: { message: 'x' } }),
        },
      ]
      for (const terminator of terminators) {
        for (const [label, pause] of [
          ['after its job lock', CANCEL_AFTER_LOCK],
          ['after its step UPDATE', CANCEL_AFTER_STEP_UPDATE],
        ] as const) {
          it(
            `I: a cancellation holding the job makes ${terminator.name} wait and return false (cancellation paused ${label})`,
            async () => {
              await withDatabase(async (db) => {
                const w = await db.adapter('w')
                const c = await db.adapter('c')
                const { jobId, s1 } = await claimedJobWithStep(w)
                const gate = gateNextTransaction(c, pause)
                try {
                  const cancel = db.observe(c.cancelJob({ jobId }))
                  await gate.reached
                  const loser = db.observe(terminator.run(w, jobId))
                  await db.settledOrWaiting(loser, 'w')
                  gate.release()
                  expect(fulfilment(await cancel)).toBe(true)
                  expect(fulfilment(await loser)).toBe(false)
                  expect((await db.job(jobId)).archive?.['status']).toBe('cancelled')
                  expect(await db.steps(jobId)).toEqual({
                    active: [],
                    archive: [{ id: s1, status: 'cancelled' }],
                  })
                } finally {
                  gate.release()
                }
              })
            },
            TEST_MS,
          )
        }
      }

      it(
        'I: a completion holding the job makes the cancellation wait and return false',
        async () => {
          await withDatabase(async (db) => {
            const w = await db.adapter('w')
            const c = await db.adapter('c')
            const { jobId, s1 } = await claimedJobWithStep(w, 60_000, true)
            const gate = gateNextTransaction(w, TERMINATE_AFTER_LOCK)
            try {
              const completion = db.observe(w.completeJob({ jobId, output: { ok: 1 } }))
              await gate.reached
              const cancel = db.observe(c.cancelJob({ jobId }))
              await db.settledOrWaiting(cancel, 'c')
              gate.release()
              expect(fulfilment(await completion)).toBe(true)
              expect(fulfilment(await cancel)).toBe(false)
              expect((await db.job(jobId)).archive?.['status']).toBe('completed')
              expect(await db.steps(jobId)).toEqual({
                active: [],
                archive: [{ id: s1, status: 'completed' }],
              })
            } finally {
              gate.release()
            }
          })
        },
        TEST_MS,
      )

      it(
        'I2: a second cancellation waits and returns false',
        async () => {
          await withDatabase(async (db) => {
            const w = await db.adapter('w')
            const c = await db.adapter('c')
            const c2 = await db.adapter('c2')
            const { jobId } = await claimedJobWithStep(w)
            const gate = gateNextTransaction(c, CANCEL_AFTER_LOCK)
            try {
              const first = db.observe(c.cancelJob({ jobId }))
              await gate.reached
              const second = db.observe(c2.cancelJob({ jobId }))
              await db.settledOrWaiting(second, 'c2')
              gate.release()
              expect(fulfilment(await first)).toBe(true)
              expect(fulfilment(await second)).toBe(false)
              expect((await db.job(jobId)).archive?.['status']).toBe('cancelled')
            } finally {
              gate.release()
            }
          })
        },
        TEST_MS,
      )

      it(
        'I2: deleting a created job held by a cancellation waits and returns false',
        async () => {
          await withDatabase(async (db) => {
            const c = await db.adapter('c')
            const d = await db.adapter('d')
            const jobId = await createJob(c)
            const gate = gateNextTransaction(c, CANCEL_AFTER_LOCK)
            try {
              const cancel = db.observe(c.cancelJob({ jobId }))
              await gate.reached
              const deletion = db.observe(d.deleteJob({ jobId }))
              await db.settledOrWaiting(deletion, 'd')
              gate.release()
              expect(fulfilment(await cancel)).toBe(true)
              expect(fulfilment(await deletion)).toBe(false)
              expect((await db.job(jobId)).archive?.['status']).toBe('cancelled')
            } finally {
              gate.release()
            }
          })
        },
        TEST_MS,
      )
    })

    describe('SERIALIZABLE claims (J)', () => {
      it(
        'J1: a claim skips a created job held by a cancellation',
        async () => {
          await withDatabase(async (db) => {
            const c = await db.adapter('c')
            const f = await db.adapter('f')
            const jobId = await createJob(c)
            const gate = gateNextTransaction(c, CANCEL_AFTER_LOCK)
            try {
              const cancel = db.observe(c.cancelJob({ jobId }))
              await gate.reached
              expect(fulfilment(await db.observe(f.fetch({ batch: 1 })))).toEqual([])
              gate.release()
              expect(fulfilment(await cancel)).toBe(true)
              const job = await db.job(jobId)
              expect(job.active).toBeNull()
              expect(job.archive?.['status']).toBe('cancelled')
            } finally {
              gate.release()
            }
          })
        },
        TEST_MS,
      )

      it(
        'J2: a cancellation waits for an uncommitted claim and archives the latest claimed row',
        async () => {
          await withDatabase(async (db) => {
            const c = await db.adapter('c')
            const f = await db.adapter('f')
            const jobId = await createJob(c)
            const gate = gateNextTransaction(f, 'commit')
            try {
              const claim = db.observe(f.fetch({ batch: 1 }))
              await gate.reached
              const cancel = db.observe(c.cancelJob({ jobId }))
              await db.settledOrWaiting(cancel, 'c')
              gate.release()
              expect(fulfilment(await claim).map((job) => job.id)).toEqual([jobId])
              expect(fulfilment(await cancel)).toBe(true)
              const job = await db.job(jobId)
              expect(job.archive?.['status']).toBe('cancelled')
              expect(job.archive?.['client_id']).toBe('f')
              expect(job.archive?.['started_at']).not.toBeNull()
            } finally {
              gate.release()
            }
          })
        },
        TEST_MS,
      )

      it(
        'J3: a claim whose snapshot predates a committed cancellation conflicts (40001), retries and publishes nothing',
        async () => {
          await withDatabase(async (db) => {
            const c = await db.adapter('c')
            const f = await db.adapter('f')
            const conflicts: Array<Record<string, any>> = []
            f.setLogger(
              pino(
                { level: 'debug' },
                { write: (line: string) => conflicts.push(JSON.parse(line)) },
              ),
            )
            const jobId = await createJob(c)
            await db.installClaimBarrier('f')
            await db.hold()
            let claim: Promise<Settled<unknown>> | undefined
            try {
              claim = db.observe(f.fetch({ batch: 1 }))
              await db.waitingAtAdvisory('f')
              expect(fulfilment(await db.observe(c.cancelJob({ jobId })))).toBe(true)
              await db.release()
              // The stale attempt rolls back with 40001; the retry no longer sees the job.
              expect(fulfilment(await claim)).toEqual([])
              expect(
                conflicts
                  .filter((e) => /claim conflict/.test(e['msg']))
                  .map((e) => e['err']['code']),
              ).toEqual(['40001'])
              const job = await db.job(jobId)
              expect(job.active).toBeNull()
              expect(job.archive?.['status']).toBe('cancelled')
            } finally {
              await db.release()
              await claim
            }
          })
        },
        TEST_MS,
      )
    })

    it(
      'L: a bounded natural sample of creators, status writes and terminators keeps storage consistent',
      async () => {
        await withDatabase(async (db) => {
          const w = await db.adapter('w')
          const c = await db.adapter('c')
          for (let iteration = 0; iteration < 10; iteration++) {
            const { jobId, s1 } = await claimedJobWithStep(w)
            const creators = Array.from({ length: 6 }, (_, index) =>
              db.observe(createStep(w, jobId, `l-${index}`)),
            )
            const writes = [
              db.observe(w.completeJobStep({ stepId: s1, output: 1 })),
              db.observe(w.completeJob({ jobId, output: { iteration } })),
            ]
            const cancel = db.observe(c.cancelJob({ jobId }))
            const created = (await Promise.all(creators)).map(fulfilment)
            const [, completion] = (await Promise.all(writes)).map(fulfilment)
            const cancelled = fulfilment(await cancel)
            expect([completion, cancelled].filter(Boolean)).toHaveLength(1)
            const job = await db.job(jobId)
            expect(job.active).toBeNull()
            expect(job.archive?.['status']).toBe(cancelled ? 'cancelled' : 'completed')
            const steps = await db.steps(jobId)
            expect(steps.active).toEqual([])
            const archived = new Set(steps.archive.map((step) => step.id))
            for (const step of created) if (step) expect(archived.has(step.id)).toBe(true)
            if (cancelled) {
              expect(steps.archive.every((step) => step.status === 'cancelled')).toBe(true)
            }
          }
        })
      },
      TEST_MS,
    )

    describe('latest-locked-row rechecks against recovery (R1/R2/R3/R3b)', () => {
      it(
        'R1: a stale creator waiting on an unexpired requeue returns null',
        async () => {
          await withDatabase(async (db) => {
            const w = await db.adapter('w')
            const r = await db.adapter('r')
            const { jobId, s1 } = await claimedJobWithStep(w)
            try {
              const { recovery } = await recoveryHoldingJob(db, r, s1)
              const creation = db.observe(createStep(w, jobId, 's2'))
              expect(await db.settledOrWaiting(creation, 'w')).toEqual({
                outcome: 'waiting',
                blockers: ['r'],
              })
              await db.releaseStepRow()
              expect(fulfilment(await recovery)).toBe(1)
              const created = fulfilment(await creation)
              expect((await db.job(jobId)).active?.['status']).toBe('created')
              expect(await db.steps(jobId)).toEqual({ active: [], archive: [] })
              expect(created).toBeNull()
            } finally {
              await db.releaseStepRow()
            }
          })
        },
        TEST_MS,
      )

      for (const terminator of ['completeJob', 'failJob'] as const) {
        it(
          `R3: a stale ${terminator} waiting on an unexpired requeue returns false and the job can run again`,
          async () => {
            await withDatabase(async (db) => {
              const w = await db.adapter('w')
              const r = await db.adapter('r')
              const { jobId, s1 } = await claimedJobWithStep(w)
              try {
                const { recovery } = await recoveryHoldingJob(db, r, s1)
                const stale = db.observe(
                  terminator === 'completeJob'
                    ? w.completeJob({ jobId, output: 1 })
                    : w.failJob({ jobId, error: { message: 'late' } }),
                )
                expect((await db.settledOrWaiting(stale, 'w')).outcome).toBe('waiting')
                await db.releaseStepRow()
                expect(fulfilment(await recovery)).toBe(1)
                expect(fulfilment(await stale)).toBe(false)
                const job = await db.job(jobId)
                expect(job.archive).toBeNull()
                expect(job.active?.['status']).toBe('created')
                expect((await r.fetch({ batch: 1 })).map((claimed) => claimed.id)).toEqual([jobId])
              } finally {
                await db.releaseStepRow()
              }
            })
          },
          TEST_MS,
        )
      }

      it(
        'R3: a completion that locks first wins and recovery skips the job',
        async () => {
          await withDatabase(async (db) => {
            const w = await db.adapter('w')
            const r = await db.adapter('r')
            const { jobId } = await claimedJobWithStep(w)
            const gate = gateNextTransaction(w, TERMINATE_AFTER_LOCK)
            try {
              const completion = db.observe(w.completeJob({ jobId, output: 1 }))
              await gate.reached
              expect(
                fulfilment(await db.observe(r.recoverJobs({ checksums: ['other-checksum'] }))),
              ).toBe(0)
              gate.release()
              expect(fulfilment(await completion)).toBe(true)
              expect((await db.job(jobId)).archive?.['status']).toBe('completed')
            } finally {
              gate.release()
            }
          })
        },
        TEST_MS,
      )

      it(
        'R3b: a stale failJob waiting on expired archival returns false',
        async () => {
          await withDatabase(async (db) => {
            const w = await db.adapter('w')
            const r = await db.adapter('r')
            const { jobId, s1 } = await claimedJobWithStep(w, 500)
            await Bun.sleep(600)
            try {
              const { recovery } = await recoveryHoldingJob(db, r, s1)
              const stale = db.observe(w.failJob({ jobId, error: { message: 'late' } }))
              expect((await db.settledOrWaiting(stale, 'w')).outcome).toBe('waiting')
              await db.releaseStepRow()
              expect(fulfilment(await recovery)).toBe(1)
              expect(fulfilment(await stale)).toBe(false)
              const job = await db.job(jobId)
              expect(job.archive?.['status']).toBe('failed')
              expect(job.archive?.['error']).toEqual({
                message: 'Job expired after exceeding timeout',
              })
            } finally {
              await db.releaseStepRow()
            }
          })
        },
        TEST_MS,
      )

      it(
        'R3b: a failJob that locks an expired job first wins and expired archival skips it',
        async () => {
          await withDatabase(async (db) => {
            const w = await db.adapter('w')
            const r = await db.adapter('r')
            const { jobId } = await claimedJobWithStep(w, 500)
            await Bun.sleep(600)
            const gate = gateNextTransaction(w, TERMINATE_AFTER_LOCK)
            try {
              const failure = db.observe(w.failJob({ jobId, error: { message: 'first' } }))
              await gate.reached
              expect(
                fulfilment(await db.observe(r.recoverJobs({ checksums: ['other-checksum'] }))),
              ).toBe(0)
              gate.release()
              expect(fulfilment(await failure)).toBe(true)
              const job = await db.job(jobId)
              expect(job.archive?.['status']).toBe('failed')
              expect(job.archive?.['error']).toEqual({ message: 'first' })
            } finally {
              gate.release()
            }
          })
        },
        TEST_MS,
      )

      it(
        'R2: a completion that waits past expiry rechecks against its frozen BEGIN-time now()',
        async () => {
          await withDatabase(async (db) => {
            const w = await db.adapter('w')
            const c = await db.adapter('c')
            const { jobId } = await claimedJobWithStep(w, 1_000)
            const gate = gateNextTransaction(c, CANCEL_AFTER_LOCK)
            try {
              const cancel = db.observe(c.cancelJob({ jobId }))
              await gate.reached
              const completion = db.observe(w.completeJob({ jobId, output: 1 }))
              expect(await db.settledOrWaiting(completion, 'w')).toEqual({
                outcome: 'waiting',
                blockers: ['c'],
              })
              await Bun.sleep(1_100)
              gate.fail(new Error('forced cancellation rollback'))
              rejection(await cancel)
              // Characterization: the recheck uses the pre-wait reference, and the
              // archived finish time is the pre-wait JavaScript timestamp.
              expect(fulfilment(await completion)).toBe(true)
              const job = await db.job(jobId)
              expect(job.archive?.['status']).toBe('completed')
              expect((job.archive!['finished_at'] as Date).getTime()).toBeLessThan(
                (job.archive!['expires_at'] as Date).getTime(),
              )
            } finally {
              gate.release()
            }
          })
        },
        TEST_MS,
      )
    })
  })
}

// ============================================================================
// cancel-storage-shared
// ============================================================================
{
  // Sequential cancellation-storage behaviour on both SQL engines (issue 12a).
  // No concurrency is claimed here; PGLite runs one statement at a time.
  // Public Adapter results and step lists are decisive. The one SQL seed is
  // labelled at its use.

  async function createClaimedJob(adapter: Adapter): Promise<string> {
    const jobId = (await adapter.createJob({
      queue: 'cancel-shared',
      groupKey: crypto.randomUUID(),
      input: {},
      timeoutMs: 60_000,
      checksum: 'cancel-shared',
      concurrencyLimit: 10,
      concurrencyStepLimit: 10,
    }))!
    expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
    return jobId
  }

  async function createStep(adapter: Adapter, jobId: string, name: string) {
    return adapter.createOrRecoverJobStep({ jobId, name, timeoutMs: 60_000, retriesLimit: 0 })
  }

  async function stepStatuses(adapter: Adapter, jobId: string): Promise<Record<string, string>> {
    const { steps } = await adapter.getJobSteps({ jobId })
    return Object.fromEntries(steps.map((step) => [step.id, step.status]))
  }

  function runCancelStorageTests(factory: AdapterFactory) {
    async function withAdapter(test: (adapter: Adapter) => Promise<void>): Promise<void> {
      const instance = await factory.create()
      instance.adapter.setId('cancel-shared')
      try {
        await instance.adapter.start()
        await test(instance.adapter)
      } finally {
        // A failed stop retains the database rather than dropping it.
        await instance.adapter.stop()
        await instance.deleteDb()
      }
    }

    describe(`Cancellation storage with ${factory.name}`, () => {
      it('archives every step cancelled and rejects later writes with the existing results', async () => {
        await withAdapter(async (adapter) => {
          const jobId = await createClaimedJob(adapter)
          const s1 = (await createStep(adapter, jobId, 's1'))!
          const s2 = (await createStep(adapter, jobId, 's2'))!
          expect(await adapter.completeJobStep({ stepId: s1.id, output: 1 })).toBe(true)

          expect(await adapter.cancelJob({ jobId })).toBe(true)

          expect((await adapter.getJobById(jobId))?.status).toBe('cancelled')
          expect(await stepStatuses(adapter, jobId)).toEqual({
            [s1.id]: 'cancelled',
            [s2.id]: 'cancelled',
          })
          expect(await createStep(adapter, jobId, 's3')).toBeNull()
          expect(await adapter.completeJobStep({ stepId: s2.id, output: 1 })).toBe(false)
          expect(await adapter.failJobStep({ stepId: s2.id, error: { message: 'x' } })).toBe(false)
          expect(
            await adapter.delayJobStep({ stepId: s2.id, delayMs: 10, error: { message: 'x' } }),
          ).toBe(false)
          expect(await adapter.cancelJobStep({ stepId: s2.id })).toBe(false)
          expect(await adapter.cancelJob({ jobId })).toBe(false)
          expect(await adapter.completeJob({ jobId, output: 1 })).toBe(false)
          expect(await adapter.failJob({ jobId, error: { message: 'x' } })).toBe(false)
        })
      })

      it('keeps terminator guards: complete needs this owner, cancel accepts created jobs', async () => {
        await withAdapter(async (adapter) => {
          const created = (await adapter.createJob({
            queue: 'cancel-shared',
            groupKey: crypto.randomUUID(),
            input: {},
            timeoutMs: 60_000,
            checksum: 'cancel-shared',
            concurrencyLimit: 10,
            concurrencyStepLimit: 10,
          }))!
          expect(await adapter.completeJob({ jobId: created, output: 1 })).toBe(false)
          expect(await adapter.failJob({ jobId: created, error: {} })).toBe(false)
          expect(await adapter.cancelJob({ jobId: created })).toBe(true)
          expect(await adapter.deleteJob({ jobId: created })).toBe(false)

          const claimed = await createClaimedJob(adapter)
          adapter.setId('another-owner')
          expect(await adapter.completeJob({ jobId: claimed, output: 1 })).toBe(false)
          expect(await adapter.failJob({ jobId: claimed, error: {} })).toBe(false)
          adapter.setId('cancel-shared')
          expect(await adapter.completeJob({ jobId: claimed, output: 1 })).toBe(true)
        })
      })

      it('TT: after successful time travel and a new claim, stale writes keep their unfenced results', async () => {
        await withAdapter(async (adapter) => {
          const jobId = await createClaimedJob(adapter)
          const s1 = (await createStep(adapter, jobId, 's1'))!
          expect(await adapter.completeJobStep({ stepId: s1.id, output: 1 })).toBe(true)
          const s2 = (await createStep(adapter, jobId, 's2'))!
          expect(await adapter.completeJobStep({ stepId: s2.id, output: 2 })).toBe(true)
          expect(await adapter.completeJob({ jobId, output: 'done' })).toBe(true)

          expect(await adapter.timeTravelJob({ jobId, stepId: s2.id })).toBe(true)
          expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])

          // A stale handler of the earlier execution uses its old job and step IDs.
          expect(await createStep(adapter, jobId, 'stale-new')).not.toBeNull()
          expect(await adapter.completeJobStep({ stepId: s2.id, output: 'stale' })).toBe(true)
          expect(await adapter.completeJobStep({ stepId: s1.id, output: 'stale' })).toBe(false)
        })
      })

      it('TT-false: a false time travel rolls back and leaves the cancelled job and its legacy active step archived', async () => {
        await withAdapter(async (adapter) => {
          const jobId = await createClaimedJob(adapter)
          const s1 = (await createStep(adapter, jobId, 's1'))!
          expect(await adapter.cancelJob({ jobId })).toBe(true)
          // Seeded SQL (labelled): legacy archive data with an active step under a
          // cancelled job, as written by pre-12a code or a bypassing writer.
          const db = (adapter as unknown as { db: { execute: (query: SQL) => Promise<unknown> } })
            .db
          await db.execute(
            sql`UPDATE duron.job_steps_archive SET status = 'active' WHERE id = ${s1.id}`,
          )

          expect(await adapter.timeTravelJob({ jobId, stepId: crypto.randomUUID() })).toBe(false)

          // Nothing was restored: the job and its step stay archived and read-only.
          expect((await adapter.getJobById(jobId))?.status).toBe('cancelled')
          expect(await stepStatuses(adapter, jobId)).toEqual({ [s1.id]: 'active' })
          expect(await createStep(adapter, jobId, 's2')).toBeNull()
          expect(await adapter.completeJobStep({ stepId: s1.id, output: 1 })).toBe(false)
          expect(await adapter.cancelJobStep({ stepId: s1.id })).toBe(false)
          // A time travel to an existing step still restores it.
          expect(await adapter.timeTravelJob({ jobId, stepId: s1.id })).toBe(true)
          expect((await adapter.getJobById(jobId))?.status).toBe('created')
        })
      })
    })
  }

  runCancelStorageTests(pgliteFactory)
  // oxlint-disable-next-line useLiteralKeys
  if (process.env['POSTGRES_TEST'] === 'true') {
    runCancelStorageTests(postgresFactory)
  }
}

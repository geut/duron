import { describe, expect, it, spyOn } from 'bun:test'

import type { PGlite } from '@electric-sql/pglite'
import { type SQL, sql } from 'drizzle-orm'
import postgres from 'postgres'

import { defineAction } from '../src/action.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'
import { WaitReadFailedError, WaitReadTimeoutError } from '../src/errors.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'
import { getPostgresConnection } from './docker.js'
import { PruneRelay } from './prune-relay.js'

// ============================================================================
// wait-cancellation
// ============================================================================
{
  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Wait cancellation with ${factory.name}`, () => {
      for (const stage of ['status', 'detail'] as const) {
        for (const boundary of ['timeout', 'abort', 'stop'] as const) {
          it(`keeps ${boundary} reachable during ${stage} and omits obsolete next stages`, async () => {
            const instance = await factory.create()
            const adapter = instance.adapter as Adapter & {
              _notify: (event: string, data: unknown) => Promise<void>
            }
            const client = new Client({ database: adapter, syncPattern: false, logger: 'silent' })
            const entered = Promise.withResolvers<void>()
            const release = Promise.withResolvers<void>()
            const abort = new AbortController()
            const notify = adapter._notify.bind(adapter)
            adapter._notify = async (event, data) => {
              if (event !== 'job-status-changed') await notify(event, data)
            }
            const status = adapter.getJobStatus.bind(adapter)
            const detail = adapter.getJobById.bind(adapter)
            let detailCalls = 0
            let settlements = 0
            adapter.getJobStatus = async (id) => {
              const result = await status(id)
              if (stage === 'status') {
                entered.resolve()
                await release.promise
              }
              return result
            }
            adapter.getJobById = async (id) => {
              detailCalls++
              const result = await detail(id)
              if (stage === 'detail') {
                entered.resolve()
                await release.promise
              }
              return result
            }
            let stopping: Promise<boolean> | undefined
            try {
              await client.start()
              const id = (await adapter.createJob({
                queue: 'cancellation',
                groupKey: 'cancellation',
                input: {},
                timeoutMs: 30000,
                checksum: 'cancellation',
                concurrencyLimit: 1,
                concurrencyStepLimit: 1,
              }))!
              await adapter.cancelJob({ jobId: id })
              const waiting = client
                .waitForJob(id, {
                  signal: abort.signal,
                  timeout: boundary === 'timeout' ? 80 : 2000,
                })
                .then((result) => {
                  settlements++
                  return result
                })
              await entered.promise
              if (boundary === 'abort') abort.abort()
              if (boundary === 'stop') stopping = client.stop()
              expect(await waiting).toBeNull()
              expect(settlements).toBe(1)
              release.resolve()
              await (stopping ?? client.stop())
              expect(settlements).toBe(1)
              expect(detailCalls).toBe(stage === 'detail' ? 1 : 0)
            } finally {
              abort.abort()
              release.resolve()
              await stopping
              await client.stop()
              await instance.deleteDb()
            }
          })
        }
      }
    })
  }
}

// ============================================================================
// wait-capacity
// ============================================================================
{
  async function eventually(check: () => boolean, timeout = 2_000): Promise<void> {
    const end = performance.now() + timeout
    while (!check()) {
      if (performance.now() >= end)
        throw new Error('Wait capacity condition exceeded bounded observation')
      await Bun.sleep(2)
    }
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Wait capacity with ${factory.name}`, () => {
      it('rotates more than ten established IDs without repeatedly selecting the head', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        const client = new Client({
          database: adapter,
          syncPattern: false,
          pullInterval: 200,
          logger: 'silent',
        })
        const ids = Array.from({ length: 23 }, () => crypto.randomUUID())
        const reads: string[] = []
        const status = adapter.getJobStatus.bind(adapter)
        adapter.getJobStatus = async (id) => {
          reads.push(id)
          return status(id)
        }
        const abort = new AbortController()
        try {
          await client.start()
          const waits = ids.map((id) => client.waitForJob(id, { signal: abort.signal }))
          await eventually(() => reads.length >= 46)
          expect(reads.slice(0, 23)).toEqual(ids)
          expect(reads.slice(23, 46)).toEqual(ids)
          abort.abort()
          expect(await Promise.all(waits)).toEqual(ids.map(() => null))
          const afterAbort = reads.length
          await Bun.sleep(250)
          expect(reads).toHaveLength(afterAbort)
        } finally {
          abort.abort()
          await client.stop()
          await instance.deleteDb()
        }
      })

      it('retains four actual expired chains, excludes queue time, and isolates replacement cohorts', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        const client = new Client({
          database: adapter,
          syncPattern: false,
          pullInterval: 1000,
          waitReadTimeout: 60,
          logger: 'silent',
        })
        const ids: string[] = []
        const reads: string[] = []
        const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>())
        const status = adapter.getJobStatus.bind(adapter)
        const reports: unknown[] = []
        client.logger.error = (fields: unknown) => {
          reports.push(fields)
        }
        let active = 0
        let maximum = 0
        let fifthSettled = false
        try {
          await client.start()
          for (let index = 0; index < 5; index++) {
            const id = (await adapter.createJob({
              queue: 'capacity',
              groupKey: String(index),
              input: {},
              timeoutMs: 30000,
              checksum: 'capacity',
              concurrencyLimit: 1,
              concurrencyStepLimit: 1,
            }))!
            await adapter.cancelJob({ jobId: id })
            ids.push(id)
          }
          // Fault-injected public override: each underlying SQL read completes, then
          // its JavaScript reply is held. This is not a native execution-timeout test.
          adapter.getJobStatus = async (id) => {
            const call = reads.length
            reads.push(id)
            maximum = Math.max(maximum, ++active)
            try {
              const result = await status(id)
              await gates[call]?.promise
              return result
            } finally {
              active--
            }
          }
          const first = ids.slice(0, 4).map((id) => client.waitForJob(id, { timeout: 2000 }))
          const fifth = client.waitForJob(ids[4]!, { timeout: 2000 }).then((result) => {
            fifthSettled = true
            return result
          })
          await eventually(() => reads.length === 4)
          expect(await Promise.all(first)).toEqual([null, null, null, null])
          expect(fifthSettled).toBe(false)
          expect(reads).toEqual(ids.slice(0, 4))
          expect(reports).toHaveLength(4)
          const replacement = client.waitForJob(ids[0]!, { timeout: 500 })
          await Bun.sleep(20)
          expect(reads).toHaveLength(4)
          gates[0]!.resolve()
          expect(await fifth).toMatchObject({ id: ids[4], status: 'cancelled' })
          expect(await replacement).toMatchObject({ id: ids[0], status: 'cancelled' })
          expect(reads.slice(4)).toEqual([ids[4]!, ids[0]!])
          expect(maximum).toBe(4)
          expect(active).toBe(3)
        } finally {
          for (const gate of gates) gate.resolve()
          await client.stop()
          await instance.deleteDb()
        }
      })
    })
  }
}

// ============================================================================
// wait-options
// ============================================================================
{
  it('rejects invalid waitReadTimeout values without coercion or a disable value', async () => {
    // One Client per adapter: each constructed Client gets its own adapter.
    const adapters: Adapter[] = []
    const database = async () => {
      const { adapter } = await pgliteFactory.create()
      adapter.setId('wait-options')
      adapters.push(adapter)
      return adapter
    }
    try {
      expect(new Client({ database: await database() }).getConfig().waitReadTimeout).toBe(5000)
      for (const waitReadTimeout of [1, 5000, 2_147_483_647]) {
        expect(
          new Client({ database: await database(), waitReadTimeout }).getConfig().waitReadTimeout,
        ).toBe(waitReadTimeout)
      }
      // A rejected constructor does not bind its adapter, so these can share one.
      const rejected = await database()
      for (const waitReadTimeout of [
        0,
        -1,
        0.5,
        2_147_483_648,
        NaN,
        Infinity,
        '5000',
        null,
        false,
      ]) {
        expect(() => new Client({ database: rejected, waitReadTimeout } as never)).toThrow(
          /waitReadTimeout|Invalid|expected/i,
        )
      }
      expect(new Client({ database: rejected }).getConfig().waitReadTimeout).toBe(5000)
    } finally {
      for (const adapter of adapters) await adapter.stop()
    }
  }, 20_000)
}

// ============================================================================
// wait-pglite
// ============================================================================
{
  it('observes a real PGLite engine-queue wait without issuing the archive continuation after expiry', async () => {
    const instance = await pgliteFactory.create()
    const adapter = instance.adapter
    const client = new Client({
      database: adapter,
      syncPattern: false,
      waitReadTimeout: 40,
      logger: 'silent',
    })
    const engine = (adapter as unknown as { db: { $client: PGlite } }).db.$client
    const query = engine.query.bind(engine)
    const queries: string[] = []
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let holding: Promise<unknown> | undefined
    try {
      await client.start()
      holding = engine.transaction(async (tx) => {
        await tx.query('SELECT 1')
        entered.resolve()
        await release.promise
      })
      await entered.promise
      engine.query = ((...args: Parameters<PGlite['query']>) => {
        queries.push(args[0])
        return query(...args)
      }) as PGlite['query']
      expect(await client.waitForJob(crypto.randomUUID(), { timeout: 500 })).toBeNull()
      expect(queries.filter((text) => text.includes('jobs_active'))).toHaveLength(1)
      release.resolve()
      await holding
      await client.stop()
      expect(queries.filter((text) => text.includes('jobs_archive'))).toHaveLength(0)
      expect(engine.closed).toBe(true)
    } finally {
      release.resolve()
      await holding?.catch(() => undefined)
      await client.stop()
    }
  })

  it('discards an overdue PGLite result even when synchronous WASM delays the observer timer', async () => {
    const instance = await pgliteFactory.create()
    const adapter = instance.adapter
    const client = new Client({
      database: adapter,
      syncPattern: false,
      waitReadTimeout: 30,
      logger: 'silent',
    })
    const engine = (adapter as unknown as { db: { $client: PGlite } }).db.$client
    const detail = adapter.getJobById.bind(adapter)
    let returned = false
    // Labelled custom public override with real finite SQL execution. This is not
    // PostgreSQL cancellation parity or a PGLite production isolation guarantee.
    adapter.getJobById = async (id) => {
      const result = await detail(id)
      await engine.query('SELECT pg_sleep(0.08)')
      returned = true
      return result
    }
    try {
      await client.start()
      const id = (await adapter.createJob({
        queue: 'pglite-wait',
        groupKey: 'pglite-wait',
        input: {},
        timeoutMs: 30000,
        checksum: 'pglite-wait',
        concurrencyLimit: 1,
        concurrencyStepLimit: 1,
      }))!
      await adapter.cancelJob({ jobId: id })
      expect(await client.waitForJob(id, { timeout: 500 })).toBeNull()
      expect(returned).toBe(true)
    } finally {
      await client.stop()
      expect(engine.closed).toBe(true)
    }
  })
}

// ============================================================================
// wait-pool
// ============================================================================
{
  const suite = process.env['POSTGRES_TEST'] === 'true' ? describe : describe.skip
  suite('Native wait pool and inherited settings', () => {
    for (const scenario of ['pool queue', 'stricter inherited timeout'] as const) {
      it(
        scenario,
        async () => {
          const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
          const url = new URL(CONNECTION_URL)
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
            waitReadTimeout: scenario === 'pool queue' ? 60 : 300,
            logger: 'silent',
          })
          const driver = (adapter as unknown as { db: { $client: postgres.Sql } }).db.$client
          const admin = postgres(CONNECTION_URL, {
            max: 1,
            connection: { statement_timeout: 2000 },
          })
          const locked = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          const queries: string[] = []
          const reports: Array<{ fields: unknown; message: unknown }> = []
          client.logger.trace = (fields: unknown) => {
            queries.push((fields as { query: string }).query)
          }
          client.logger.error = (fields: unknown, message?: unknown) => {
            reports.push({ fields, message })
          }
          let holding: Promise<unknown> | undefined
          try {
            await client.start()
            if (scenario === 'stricter inherited timeout') await driver`SET statement_timeout = 30`
            const holder = scenario === 'pool queue' ? driver : admin
            holding = holder.begin(async (tx) => {
              if (scenario === 'stricter inherited timeout')
                await tx`LOCK TABLE duron.jobs_active IN ACCESS EXCLUSIVE MODE`
              else await tx`SELECT 1`
              locked.resolve()
              await release.promise
            })
            await locked.promise
            queries.length = 0
            expect(await client.waitForJob(crypto.randomUUID(), { timeout: 1000 })).toBeNull()
            if (scenario === 'pool queue') {
              expect(queries).toEqual([])
              expect(
                reports.filter((report) => report.message === '[Duron] Wait read expired'),
              ).toHaveLength(1)
            } else {
              expect(
                reports.filter((report) => report.message === '[Duron] Wait read expired'),
              ).toHaveLength(0)
              expect(
                reports.filter((report) => report.message === '[Duron] Wait read failed'),
              ).toHaveLength(1)
              expect(JSON.stringify(reports)).toContain('57014')
              expect((await driver`SHOW statement_timeout`)[0]!['statement_timeout']).toBe('30ms')
            }
            release.resolve()
            await holding
            await client.stop()
            if (scenario === 'pool queue') {
              // The already-queued BEGIN may execute late. No lookup may follow it.
              expect(queries.some((query) => query.includes('"jobs_active"'))).toBe(false)
              expect(queries.some((query) => query.trim() === 'rollback')).toBe(true)
            }
          } finally {
            release.resolve()
            await holding?.catch(() => undefined)
            await client.stop()
            const remaining =
              await admin`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`
            expect(remaining[0]!['count']).toBe(0)
            await admin.end({ timeout: 5 })
            await deleteDb()
          }
        },
        30_000,
      )
    }
  })
}

// ============================================================================
// wait-read-errors
// ============================================================================
{
  // runActionAndWait's first wait read can expire (waitReadTimeout) or fail while the job
  // exists. That must surface as a wait-read error, not as "Job not found".

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`runActionAndWait initial wait read with ${factory.name}`, () => {
      for (const fault of ['expires', 'fails'] as const) {
        it(`rejects with a wait-read error, not "Job not found", when the read ${fault}`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter
          const action = defineAction()({ name: 'slow-read', handler: async () => ({}) })
          const client = new Client({
            database: adapter,
            actions: { action },
            // Nothing claims the job: it stays created while the caller waits.
            syncPattern: false,
            recoverJobsOnStart: false,
            waitReadTimeout: 40,
            logger: 'silent',
          })
          const status = adapter.getJobStatus.bind(adapter)
          const release = Promise.withResolvers<void>()
          adapter.getJobStatus = async (id) => {
            if (fault === 'fails') throw new Error('injected status read failure')
            await release.promise
            return status(id)
          }
          try {
            expect(await client.start()).toBe(true)
            const error = await client.runActionAndWait('action', {}, { timeout: 10_000 }).then(
              () => null,
              (reason: unknown) => reason,
            )
            release.resolve()
            if (fault === 'expires') {
              expect(error).toBeInstanceOf(WaitReadTimeoutError)
              expect((error as Error).message).toContain('40ms')
            } else {
              expect(error).toBeInstanceOf(WaitReadFailedError)
              expect(((error as Error).cause as Error).message).toBe('injected status read failure')
            }
            expect((error as Error).message).not.toBe('Job not found')
            // The job exists: the caller's read gave up, the job did not disappear.
            const jobs = await adapter.getJobs({ filters: { actionName: 'slow-read' } })
            expect(jobs.total).toBe(1)
          } finally {
            release.resolve()
            await client.stop().catch(() => undefined)
            await instance.deleteDb()
          }
        }, 20_000)
      }
    })
  }

  describe('runActionAndWait while the Client stops', () => {
    it('rejects with the stop-gate refusal, not "Job not found"', async () => {
      const instance = await pgliteFactory.create()
      const action = defineAction()({ name: 'unclaimed', handler: async () => ({}) })
      const client = new Client({
        database: instance.adapter,
        actions: { action },
        syncPattern: false,
        recoverJobsOnStart: false,
        logger: 'silent',
      })
      try {
        expect(await client.start()).toBe(true)
        const waiting = client.runActionAndWait('action', {}).then(
          () => null,
          (error: unknown) => error,
        )
        // The job is created and the wait is pending (nothing claims the job).
        const end = performance.now() + 5_000
        while ((await instance.adapter.getJobs()).total === 0 && performance.now() < end) {
          await Bun.sleep(10)
        }
        await Bun.sleep(50)
        expect(await client.stop()).toBe(true)
        expect(((await waiting) as Error).message).toBe('Lifecycle is not accepting work')
      } finally {
        await client.stop().catch(() => undefined)
        await instance.deleteDb()
      }
    }, 20_000)
  })
}

// ============================================================================
// wait-reconciliation
// ============================================================================
{
  const jobOptions = {
    queue: 'wait-test',
    groupKey: 'wait-test',
    input: { requested: true },
    timeoutMs: 30_000,
    checksum: 'wait-test',
    concurrencyLimit: 1,
    concurrencyStepLimit: 1,
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Wait reconciliation with ${factory.name}`, () => {
      it('discovers real recovery-produced failure without an event or worker fetch (seeded expiry)', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as Adapter & {
          db: { execute: (query: SQL) => Promise<unknown> }
        }
        const client = new Client({
          database: adapter,
          syncPattern: false,
          pullInterval: 20,
          logger: 'silent',
        })
        const initial = Promise.withResolvers<void>()
        const status = adapter.getJobStatus.bind(adapter)
        adapter.getJobStatus = async (id) => {
          const result = await status(id)
          initial.resolve()
          return result
        }
        try {
          await client.start()
          const id = (await adapter.createJob(jobOptions))!
          expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([id])
          const fetch = spyOn(adapter, 'fetch')
          const events: unknown[] = []
          adapter.on('job-status-changed', (event) => events.push(event))
          const waiting = client.waitForJob(id, { timeout: 1000 })
          await initial.promise
          // Seed only ownership/expiry; actual recovery executes its native archival path.
          await adapter.db.execute(sql`UPDATE duron.jobs_active
          SET client_id = 'wait-dead-owner', expires_at = now() - interval '1 minute'
          WHERE id = ${id}`)
          expect(await adapter.recoverJobs({ checksums: ['wait-test'] })).toBe(1)
          expect(await waiting).toMatchObject({
            id,
            status: 'failed',
            error: { message: expect.any(String) },
          })
          expect(events).toEqual([])
          expect(fetch).not.toHaveBeenCalled()
          fetch.mockRestore()
        } finally {
          await client.stop()
          await instance.deleteDb()
        }
      })

      for (const terminal of ['completed', 'failed', 'cancelled'] as const) {
        it(`discovers retained ${terminal} detail after hint loss without actions or worker fetch`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter as Adapter & {
            _notify: (event: string, payload: unknown) => Promise<void>
          }
          const client = new Client({
            database: adapter,
            syncPattern: terminal === 'completed' ? 'hybrid' : false,
            pullInterval: 20,
            logger: 'silent',
          })
          const initial = Promise.withResolvers<void>()
          const status = adapter.getJobStatus.bind(adapter)
          adapter.getJobStatus = async (id) => {
            const result = await status(id)
            initial.resolve()
            return result
          }
          const fetch = spyOn(adapter, 'fetch')
          // Injected loss at the notification boundary; mutation and reads use real SQL.
          const notify = adapter._notify.bind(adapter)
          adapter._notify = async (event, payload) => {
            if (event !== 'job-status-changed') await notify(event, payload)
          }
          try {
            await client.start()
            const id = (await adapter.createJob(jobOptions))!
            // Explicit fixture claim, before observing the actionless Client's behavior.
            await adapter.fetch({ batch: 1 })
            fetch.mockClear()
            const waiting = client.waitForJob(id, { timeout: 500 })
            await initial.promise
            expect(
              terminal === 'completed'
                ? await adapter.completeJob({ jobId: id, output: { saved: true } })
                : terminal === 'failed'
                  ? await adapter.failJob({ jobId: id, error: { message: 'retained failure' } })
                  : await adapter.cancelJob({ jobId: id }),
            ).toBe(true)
            expect(await waiting).toEqual({
              id,
              actionName: 'wait-test',
              groupKey: 'wait-test',
              description: null,
              status: terminal,
              input: { requested: true },
              output: terminal === 'completed' ? { saved: true } : null,
              error: terminal === 'failed' ? { message: 'retained failure' } : null,
            })
            expect(fetch).not.toHaveBeenCalled()
          } finally {
            await client.stop()
            fetch.mockRestore()
            await instance.deleteDb()
          }
        })
      }
    })
  }
}

// ============================================================================
// wait-results
// ============================================================================
{
  const jobOptions = {
    queue: 'wait-results',
    groupKey: 'wait-results',
    input: {},
    timeoutMs: 30000,
    checksum: 'wait-results',
    concurrencyLimit: 1,
    concurrencyStepLimit: 1,
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Wait result rules with ${factory.name}`, () => {
      for (const fault of [
        'initial status rejection',
        'initial detail rejection',
        'missing detail',
      ] as const) {
        it(`returns null on ${fault} without leaking registration`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter
          const client = new Client({
            database: adapter,
            syncPattern: false,
            pullInterval: 20,
            logger: 'silent',
          })
          const failure = new Error(fault)
          let calls = 0
          try {
            await client.start()
            const id = (await adapter.createJob(jobOptions))!
            await adapter.cancelJob({ jobId: id })
            if (fault === 'initial status rejection')
              adapter.getJobStatus = async () => {
                calls++
                throw failure
              }
            else
              adapter.getJobById = async () => {
                calls++
                if (fault === 'initial detail rejection') throw failure
                return null
              }
            expect(await client.waitForJob(id, { timeout: 1000 })).toBeNull()
            const settledCalls = calls
            await Bun.sleep(50)
            expect(calls).toBe(settledCalls)
            expect(calls).toBe(1)
          } finally {
            await client.stop()
            await instance.deleteDb()
          }
        })
      }

      it('retries a failed hint detail through periodic status without another hint', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        const client = new Client({
          database: adapter,
          syncPattern: false,
          pullInterval: 30,
          logger: 'silent',
        })
        const status = adapter.getJobStatus.bind(adapter)
        const detail = adapter.getJobById.bind(adapter)
        const initial = Promise.withResolvers<void>()
        let details = 0
        adapter.getJobStatus = async (id) => {
          const value = await status(id)
          initial.resolve()
          return value
        }
        adapter.getJobById = async (id) => {
          if (++details === 1) throw new Error('injected hint detail failure')
          return detail(id)
        }
        try {
          await client.start()
          const id = (await adapter.createJob(jobOptions))!
          const waiting = client.waitForJob(id, { timeout: 1000 })
          await initial.promise
          await Bun.sleep(5)
          expect(await adapter.cancelJob({ jobId: id })).toBe(true)
          expect(await waiting).toMatchObject({ id, status: 'cancelled' })
          expect(details).toBe(2)
        } finally {
          await client.stop()
          await instance.deleteDb()
        }
      })
    })
  }
}

// ============================================================================
// wait-transport
// ============================================================================
{
  async function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
    const end = performance.now() + 2_000
    while (!(await check())) {
      if (performance.now() >= end)
        throw new Error('Wait transport condition exceeded bounded observation')
      await Bun.sleep(5)
    }
  }

  const suite = process.env['POSTGRES_TEST'] === 'true' ? describe : describe.skip
  suite('Owned native wait transport controls', () => {
    for (const phase of ['read error response', 'rollback response'] as const) {
      it(`retains actual capacity and drain accounting through withheld ${phase}`, async () => {
        const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
        // Reuse the existing diagnostic relay; only this new database's owned
        // adapter traffic traverses it. No cancellation packet or native cut.
        const relay = new PruneRelay()
        const url = new URL(CONNECTION_URL)
        const adapter = new PostgresAdapter({
          connection: {
            host: '127.0.0.1',
            port: relay.port,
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
          waitReadTimeout: 150,
          logger: 'silent',
        })
        const driver = (adapter as unknown as { db: { $client: postgres.Sql } }).db.$client
        const admin = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 2000 } })
        const blocker = postgres(CONNECTION_URL, {
          max: 1,
          connection: { statement_timeout: 2000 },
        })
        const locked = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const reports: Array<{ fields: unknown; message: unknown }> = []
        client.logger.error = (fields: unknown, message?: unknown) => {
          reports.push({ fields, message })
        }
        let holding: Promise<unknown> | undefined
        let stopping: Promise<boolean> | undefined
        let fifthSettled = false
        let stopped = false
        try {
          await client.start()
          const pid = Number((await driver`SELECT pg_backend_pid() AS pid`)[0]!['pid'])
          holding = blocker.begin(async (tx) => {
            await tx`LOCK TABLE duron.jobs_active IN ACCESS EXCLUSIVE MODE`
            locked.resolve()
            await release.promise
          })
          await locked.promise
          let sawError = false
          let withholding = false
          relay.hold = (tag, connection) => {
            if (connection.pid !== pid) return false
            if (tag === 'E') {
              sawError = true
              if (phase === 'read error response') withholding = true
            }
            if (sawError && tag === 'C' && phase === 'rollback response') withholding = true
            return withholding
          }
          const first = Array.from({ length: 4 }, () =>
            client.waitForJob(crypto.randomUUID(), { timeout: 2000 }),
          )
          const fifth = client.waitForJob(crypto.randomUUID(), { timeout: 2000 }).then((result) => {
            fifthSettled = true
            return result
          })
          expect(await Promise.all(first)).toEqual([null, null, null, null])
          await eventually(() => relay.held.length > 0)
          expect(fifthSettled).toBe(false)
          expect(
            reports.filter((report) => report.message === '[Duron] Wait read expired'),
          ).toHaveLength(4)
          expect(
            reports.filter((report) => report.message === '[Duron] Wait read failed'),
          ).toHaveLength(0)
          // First-use extended-query errors need the driver's Sync. Withholding
          // ErrorResponse leaves the server active/ClientRead, NOT executing SQL.
          // Rollback acknowledgement withholding instead leaves the server idle.
          expect(relay.held.some(({ frame }) => frame.toString().includes('57014'))).toBe(
            phase === 'read error response',
          )
          await eventually(async () => {
            const states =
              await admin`SELECT state,wait_event FROM pg_stat_activity WHERE pid=${pid}`
            return phase === 'rollback response'
              ? states[0]?.['state'] === 'idle'
              : states[0]?.['state'] === 'active' && states[0]?.['wait_event'] === 'ClientRead'
          })
          stopping = client.stop().then((result) => {
            stopped = true
            return result
          })
          expect(await fifth).toBeNull()
          await Bun.sleep(50)
          expect(stopped).toBe(false)
          relay.flush()
          release.resolve()
          await holding
          expect(await stopping).toBe(true)
          const lateErrors = reports.filter(
            (report) => report.message === '[Duron] Wait read failed',
          )
          expect(lateErrors).toHaveLength(1)
          expect(lateErrors[0]!.fields).toMatchObject({ late: true })
          expect(JSON.stringify(lateErrors)).toContain('57014')
          expect(relay.errors).toEqual([])
        } finally {
          relay.flush()
          release.resolve()
          await holding?.catch(() => undefined)
          await stopping?.catch(() => undefined)
          await client.stop()
          await blocker.end({ timeout: 5 })
          await relay.close()
          expect(relay.sockets).toBe(0)
          await eventually(
            async () =>
              Number(
                (
                  await admin`SELECT count(*) AS count FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`
                )[0]!['count'],
              ) === 0,
          )
          await admin.end({ timeout: 5 })
          await deleteDb()
        }
      }, 30_000)
    }
  })
}

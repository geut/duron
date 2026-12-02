import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sql } from 'drizzle-orm'
import { z } from 'zod'

import { defineAction } from '../src/action.js'
import type { Adapter } from '../src/adapters/adapter.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { getPostgresConnection } from './docker.js'

// A graceful stop returns the jobs it did not finish to the queue (released), instead of
// cancelling them. A database that outlives the stopped adapter (a PGlite data directory or a
// PostgreSQL database) lets a new adapter inspect the rows and run the released job again.

type Store = {
  name: 'pglite' | 'postgres'
  adapter: () => Adapter
  close: () => Promise<void>
}

async function pgliteStore(): Promise<Store> {
  const dir = await mkdtemp(join(tmpdir(), 'duron-release-'))
  return {
    name: 'pglite',
    adapter: () => new PGLiteAdapter({ connection: dir }),
    close: () => rm(dir, { recursive: true, force: true }),
  }
}

async function postgresStore(): Promise<Store> {
  const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
  return {
    name: 'postgres',
    adapter: () => new PostgresAdapter({ connection: CONNECTION_URL }),
    close: deleteDb,
  }
}

const stores = [
  { name: 'pglite', create: pgliteStore },
  ...(process.env['POSTGRES_TEST'] === 'true' ? [{ name: 'postgres', create: postgresStore }] : []),
]

function rowsOf(result: unknown): Array<Record<string, any>> {
  return Array.isArray(result) ? [...result] : (result as { rows: Array<Record<string, any>> }).rows
}

async function query(adapter: Adapter, statement: ReturnType<typeof sql>) {
  const db = (adapter as unknown as { db: { execute: (q: unknown) => Promise<unknown> } }).db
  return rowsOf(await db.execute(statement))
}

async function jobRow(adapter: Adapter, jobId: string) {
  const [active] = await query(
    adapter,
    sql`SELECT status, client_id, started_at, expires_at FROM duron.jobs_active WHERE id = ${jobId}`,
  )
  if (active) return active
  const [archived] = await query(
    adapter,
    sql`SELECT status, client_id, output FROM duron.jobs_archive WHERE id = ${jobId}`,
  )
  return archived
}

async function stepRows(adapter: Adapter, jobId: string) {
  const rows = await query(
    adapter,
    sql`SELECT name, status FROM duron.job_steps_active WHERE job_id = ${jobId}
        UNION ALL
        SELECT name, status FROM duron.job_steps_archive WHERE job_id = ${jobId}`,
  )
  return Object.fromEntries(rows.map((row) => [row['name'], row['status']]))
}

async function inspect(store: Store, jobId: string) {
  const reader = store.adapter()
  reader.setId('release-reader')
  await reader.start()
  try {
    return { job: (await jobRow(reader, jobId))?.['status'], steps: await stepRows(reader, jobId) }
  } finally {
    await reader.stop()
  }
}

async function until(check: () => boolean, ms = 5_000) {
  const end = performance.now() + ms
  while (!check()) {
    if (performance.now() > end) throw new Error('condition not reached')
    await Bun.sleep(5)
  }
}

function client(adapter: Adapter, actions: Record<string, any>, options: object = {}) {
  return new Client({
    database: adapter,
    actions,
    syncPattern: false,
    recoverJobsOnStart: false,
    recoverJobsInterval: 0,
    logger: 'silent',
    ...options,
  })
}

for (const { name, create: createStore } of stores) {
  describe(`Graceful stop releases unfinished jobs`, () => {
    it(`releases an aborted job, keeps its steps for the next run and runs it again (${name})`, async () => {
      const store = await createStore()
      const calls: Record<string, number> = { first: 0, second: 0 }
      const inSecond = Promise.withResolvers<void>()
      let honorAbort = true
      const action = defineAction()({
        name: 'two-steps',
        output: z.object({ done: z.boolean() }),
        handler: async (ctx) => {
          await ctx.step('first', async () => {
            calls['first']!++
            return {}
          })
          await ctx.step('second', async ({ signal }) => {
            calls['second']!++
            if (!honorAbort) return {}
            inSecond.resolve()
            await new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            })
          })
          return { done: true }
        },
      })
      try {
        const worker = client(store.adapter(), { action })
        await worker.start()
        const jobId = await worker.runAction('action', {})
        await worker.fetch()
        await inSecond.promise
        expect(await worker.stop()).toBe(true)

        const reader = store.adapter()
        reader.setId('release-reader')
        await reader.start()
        try {
          const row = await jobRow(reader, jobId)
          expect(row?.['status']).toBe('created')
          expect(row?.['client_id']).toBeNull()
          expect(row?.['started_at']).toBeNull()
          expect(row?.['expires_at']).toBeNull()
          // Like recovery: the completed step is kept, the aborted one stays active.
          expect(await stepRows(reader, jobId)).toEqual({ first: 'completed', second: 'active' })
        } finally {
          await reader.stop()
        }

        // The next worker runs it again: the completed step is reused.
        honorAbort = false
        const next = client(store.adapter(), { action })
        await next.start()
        try {
          expect((await next.fetch()).map((job) => job.id)).toEqual([jobId])
          const result = await next.waitForJob(jobId, { timeout: 5_000 })
          expect(result?.status).toBe('completed')
          expect(calls).toEqual({ first: 1, second: 2 })
        } finally {
          await next.stop()
        }
      } finally {
        await store.close()
      }
    }, 30_000)

    it(`completes a job whose handler still resolves after the abort (${name})`, async () => {
      const store = await createStore()
      const started = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const action = defineAction()({
        name: 'ignores-abort',
        output: z.object({ value: z.number() }),
        handler: async () => {
          started.resolve()
          await finish.promise
          return { value: 42 }
        },
      })
      try {
        const worker = client(store.adapter(), { action })
        await worker.start()
        const jobId = await worker.runAction('action', {})
        await worker.fetch()
        await started.promise
        const stopping = worker.stop()
        await Bun.sleep(50)
        finish.resolve()
        expect(await stopping).toBe(true)
        const reader = store.adapter()
        reader.setId('release-reader')
        await reader.start()
        try {
          const row = await jobRow(reader, jobId)
          expect(row?.['status']).toBe('completed')
          expect(row?.['output']).toEqual({ value: 42 })
        } finally {
          await reader.stop()
        }
      } finally {
        await store.close()
      }
    }, 30_000)

    it(`releases claimed jobs that did not start (${name})`, async () => {
      const store = await createStore()
      const started = Promise.withResolvers<void>()
      const action = defineAction()({
        name: 'slow',
        input: z.object({ index: z.number() }),
        handler: async (ctx) => {
          await ctx.step('wait', async ({ signal }) => {
            started.resolve()
            await new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            })
          })
          return {}
        },
      })
      try {
        const worker = client(store.adapter(), { action }, { actionConcurrencyLimit: 1 })
        await worker.start()
        const first = await worker.runAction('action', { index: 0 })
        const second = await worker.runAction('action', { index: 1 })
        expect(await worker.fetch({ batchSize: 2 })).toHaveLength(2)
        await started.promise
        expect(await worker.stop()).toBe(true)
        const reader = store.adapter()
        reader.setId('release-reader')
        await reader.start()
        try {
          expect((await jobRow(reader, first))?.['status']).toBe('created')
          expect((await jobRow(reader, second))?.['status']).toBe('created')
        } finally {
          await reader.stop()
        }
      } finally {
        await store.close()
      }
    }, 30_000)

    it(`still cancels a job that is explicitly cancelled while stopping (${name})`, async () => {
      const store = await createStore()
      const started = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const action = defineAction()({
        name: 'cancel-me',
        handler: async () => {
          started.resolve()
          await finish.promise
          throw new Error('ended by the test')
        },
      })
      try {
        const worker = client(store.adapter(), { action })
        await worker.start()
        const jobId = await worker.runAction('action', {})
        await worker.fetch()
        await started.promise
        // Admitted before stop begins: the cancellation reaches the job during the stop.
        const cancelling = worker.cancelJob(jobId)
        const stopping = worker.stop()
        expect(await cancelling).toBe(true)
        finish.resolve()
        expect(await stopping).toBe(true)
        const reader = store.adapter()
        reader.setId('release-reader')
        await reader.start()
        try {
          expect((await jobRow(reader, jobId))?.['status']).toBe('cancelled')
        } finally {
          await reader.stop()
        }
      } finally {
        await store.close()
      }
    }, 30_000)

    it(`bounds the drain by shutdownTimeout and leaves a job whose handler never settles active (${name})`, async () => {
      const store = await createStore()
      const started = Promise.withResolvers<void>()
      const action = defineAction()({
        name: 'stuck',
        handler: async () => {
          started.resolve()
          await new Promise(() => undefined)
          return {}
        },
      })
      try {
        const worker = client(store.adapter(), { action }, { shutdownTimeout: 200 })
        await worker.start()
        const jobId = await worker.runAction('action', {})
        await worker.fetch()
        await started.promise
        const begun = performance.now()
        const failure = await worker.stop().then(
          () => null,
          (error: unknown) => error,
        )
        const errors = failure instanceof AggregateError ? failure.errors : [failure]
        expect(errors.map(String)).toContain(
          'Error: Incomplete shutdown: admitted-work drain exceeded the shutdown timeout (200 ms)',
        )
        expect(performance.now() - begun).toBeLessThan(2_000)
        const reader = store.adapter()
        reader.setId('release-reader')
        await reader.start()
        try {
          // Not released: recovery requeues it once the worker's liveness is gone.
          expect((await jobRow(reader, jobId))?.['status']).toBe('active')
        } finally {
          await reader.stop()
        }
      } finally {
        await store.close()
      }
    }, 30_000)
  })

  describe(`Graceful stop keeps the outcome a job already has`, () => {
    it(`fails a job whose handler failed before the stop (${name})`, async () => {
      const store = await createStore()
      const failing = Promise.withResolvers<void>()
      const action = defineAction()({
        name: 'fails',
        handler: async (ctx) => {
          await Promise.all([
            ctx.step(
              'slow',
              async () => {
                await Bun.sleep(400)
                return {}
              },
              { parallel: true },
            ),
            ctx.step(
              'boom',
              async () => {
                await Bun.sleep(20)
                throw new Error('boom')
              },
              { parallel: true, retry: { limit: 0 } },
            ),
          ])
          return {}
        },
      })
      try {
        const adapter = store.adapter()
        // The job failed: its handler rejected. Hold the aborted sibling's write, so that the
        // job's fail write waits for the step drain while stop() begins.
        const failJobStep = adapter.failJobStep.bind(adapter)
        let calls = 0
        adapter.failJobStep = async (options) => {
          if (++calls === 2) {
            failing.resolve()
            await Bun.sleep(300)
          }
          return failJobStep(options)
        }
        const worker = client(adapter, { action })
        await worker.start()
        const jobId = await worker.runAction('action', {})
        await worker.fetch()
        await failing.promise
        expect(await worker.stop()).toBe(true)
        expect(await inspect(store, jobId)).toEqual({
          job: 'failed',
          steps: { boom: 'failed', slow: 'failed' },
        })
      } finally {
        await store.close()
      }
    }, 30_000)

    it(`fails a job whose handler resolves an invalid output during the stop (${name})`, async () => {
      const store = await createStore()
      const started = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const action = defineAction()({
        name: 'invalid-output',
        output: z.object({ value: z.number() }),
        handler: async () => {
          started.resolve()
          await finish.promise
          return { value: 'not a number' } as unknown as { value: number }
        },
      })
      try {
        const worker = client(store.adapter(), { action })
        await worker.start()
        const jobId = await worker.runAction('action', {})
        await worker.fetch()
        await started.promise
        const stopping = worker.stop()
        await Bun.sleep(50)
        finish.resolve()
        expect(await stopping).toBe(true)
        expect((await inspect(store, jobId)).job).toBe('failed')
      } finally {
        await store.close()
      }
    }, 30_000)

    it(`completes a job during the stop without leaving an active step (${name})`, async () => {
      const store = await createStore()
      const inStep = Promise.withResolvers<void>()
      const action = defineAction()({
        name: 'fallback',
        handler: async (ctx) => {
          await ctx.step('done', async () => ({}))
          try {
            await ctx.step('wait', async ({ signal }) => {
              inStep.resolve()
              await new Promise((_, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true })
              })
            })
          } catch {
            return { fallback: true }
          }
          return {}
        },
      })
      try {
        const worker = client(store.adapter(), { action })
        await worker.start()
        const jobId = await worker.runAction('action', {})
        await worker.fetch()
        await inStep.promise
        expect(await worker.stop()).toBe(true)
        expect(await inspect(store, jobId)).toEqual({
          job: 'completed',
          steps: { done: 'completed', wait: 'cancelled' },
        })
      } finally {
        await store.close()
      }
    }, 30_000)

    it(`writes no skipped step when the completion during the stop fails, so the released job runs again (${name})`, async () => {
      const store = await createStore()
      const inStep = Promise.withResolvers<void>()
      let run = 0
      const action = defineAction()({
        name: 'complete-fails',
        handler: async (ctx) => {
          run++
          await ctx.step('done', async () => ({}))
          try {
            await ctx.step('wait', async ({ signal }) => {
              if (run > 1) return {}
              inStep.resolve()
              await new Promise((_, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true })
              })
            })
          } catch (error) {
            // Only the first run (aborted by the stop) resolves anyway; a step stored as
            // cancelled must not make the next run land here.
            if (run > 1) throw error
          }
          return { run }
        },
      })
      try {
        // Inject a failure into the final job write: the archive insert of the completion.
        const setup = store.adapter()
        setup.setId('release-setup')
        await setup.start()
        await query(setup, sql`CREATE TABLE duron.inject_complete_failure (on_ boolean)`)
        await query(setup, sql`INSERT INTO duron.inject_complete_failure VALUES (true)`)
        await query(
          setup,
          sql.raw(`CREATE FUNCTION duron.inject_complete_failure() RETURNS trigger AS $$
            BEGIN
              IF EXISTS (SELECT 1 FROM duron.inject_complete_failure) THEN
                RAISE EXCEPTION 'injected completion failure';
              END IF;
              RETURN NEW;
            END $$ LANGUAGE plpgsql`),
        )
        await query(
          setup,
          sql`CREATE TRIGGER inject_complete_failure BEFORE INSERT ON duron.jobs_archive
              FOR EACH ROW EXECUTE FUNCTION duron.inject_complete_failure()`,
        )
        await setup.stop()

        const worker = client(store.adapter(), { action })
        await worker.start()
        const jobId = await worker.runAction('action', {})
        await worker.fetch()
        await inStep.promise
        expect(await worker.stop()).toBe(true)
        // The completion failed: the job is released and its steps keep their stored status.
        expect(await inspect(store, jobId)).toEqual({
          job: 'created',
          steps: { done: 'completed', wait: 'active' },
        })

        const reset = store.adapter()
        reset.setId('release-setup')
        await reset.start()
        await query(reset, sql`DELETE FROM duron.inject_complete_failure`)
        await reset.stop()

        const next = client(store.adapter(), { action })
        await next.start()
        try {
          expect((await next.fetch()).map((job) => job.id)).toEqual([jobId])
          const result = await next.waitForJob(jobId, { timeout: 5_000 })
          expect(result?.status).toBe('completed')
          expect(result?.output).toEqual({ run: 2 })
        } finally {
          await next.stop()
        }
        expect((await inspect(store, jobId)).steps).toEqual({
          done: 'completed',
          wait: 'completed',
        })
      } finally {
        await store.close()
      }
    }, 30_000)

    it(`cancels a job that is cancelled during the stop while its handler never settles (${name})`, async () => {
      const store = await createStore()
      const started = { stuck: false, canceller: false }
      let stuckId = ''
      let worker!: Client<any, any>
      const stuck = defineAction()({
        name: 'stuck',
        handler: async () => {
          started.stuck = true
          await new Promise(() => undefined)
          return {}
        },
      })
      const canceller = defineAction()({
        name: 'canceller',
        handler: async (ctx) => {
          // On the stop's abort, this step (an admitted operation) cancels the stuck job.
          await ctx.step('cancel-other', async ({ signal }) => {
            started.canceller = true
            await new Promise((_, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  // Later than the stuck job's release: it already waits for its handler.
                  void Bun.sleep(100)
                    .then(() => worker.cancelJob(stuckId))
                    .catch(() => undefined)
                    .finally(() => reject(signal.reason))
                },
                { once: true },
              )
            })
          })
          return {}
        },
      })
      try {
        worker = client(store.adapter(), { stuck, canceller }, { shutdownTimeout: 500 })
        await worker.start()
        stuckId = await worker.runAction('stuck', {})
        await worker.runAction('canceller', {})
        await worker.fetch({ batchSize: 2 })
        await until(() => started.stuck && started.canceller)
        const failure = await worker.stop().then(
          () => null,
          (error: unknown) => error,
        )
        // The handler never settles: the drain still exceeds its budget.
        expect(failure).not.toBeNull()
        expect((await inspect(store, stuckId)).job).toBe('cancelled')
      } finally {
        await store.close()
      }
    }, 30_000)

    it(`keeps the liveness of a stopping worker until its jobs are released (${name})`, async () => {
      const store = await createStore()
      const inStep = Promise.withResolvers<void>()
      let ended = false
      const action = defineAction()({
        name: 'slow-stop',
        handler: async (ctx) => {
          await ctx.step('work', async () => {
            inStep.resolve()
            // Ignores the abort: the drain lasts longer than the heartbeat timeout.
            await Bun.sleep(800)
            ended = true
            return {}
          })
          return {}
        },
      })
      try {
        const adapter = store.adapter()
        const worker = client(
          adapter,
          { action },
          { heartbeatInterval: 50, heartbeatTimeout: 200, shutdownTimeout: 3_000 },
        )
        await worker.start()
        const jobId = await worker.runAction('action', {})
        await worker.fetch()
        await inStep.promise
        const stopping = worker.stop()
        await Bun.sleep(500)
        // Recovery of another worker treats an owner as dead once last_seen_at is older than
        // the heartbeat timeout: the stopping worker keeps beating while it drains.
        const [row] = await query(
          adapter,
          sql`SELECT (extract(epoch FROM now() - last_seen_at) * 1000)::int AS age
              FROM duron.clients WHERE client_id = ${adapter.id}`,
        )
        expect(row?.['age']).toBeLessThan(200)
        expect(await stopping).toBe(true)
        expect(ended).toBe(true)
        const reader = store.adapter()
        reader.setId('release-reader')
        await reader.start()
        try {
          // Released once the step callback ended.
          expect(await stepRows(reader, jobId)).toEqual({ work: 'active' })
          expect((await jobRow(reader, jobId))?.['status']).toBe('created')
          // No beat after the drain: the stop removed the liveness row for good.
          await Bun.sleep(150)
          const rows = await query(
            reader,
            sql`SELECT client_id FROM duron.clients WHERE client_id = ${adapter.id}`,
          )
          expect(rows).toEqual([])
        } finally {
          await reader.stop()
        }
      } finally {
        await store.close()
      }
    }, 30_000)
  })
}

describe('shutdownTimeout option', () => {
  for (const value of [0, -1, 1.5, 2_147_483_648, Number.NaN, '100']) {
    it(`rejects ${String(value)}`, () => {
      expect(
        () =>
          new Client({
            database: new PGLiteAdapter({ connection: ':memory:' }),
            shutdownTimeout: value as number,
            logger: 'silent',
          }),
      ).toThrow()
    })
  }
})

if (process.env['POSTGRES_TEST'] === 'true') {
  describe('Graceful stop with several postgres workers', () => {
    it('lets another worker run a job that a stopped worker released', async () => {
      const store = await postgresStore()
      const firstRun = Promise.withResolvers<void>()
      const runs: string[] = []
      const action = defineAction()({
        name: 'handoff',
        handler: async (ctx) => {
          runs.push(ctx.jobId)
          if (runs.length === 1) {
            await ctx.step('wait', async ({ signal }) => {
              firstRun.resolve()
              await new Promise((_, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true })
              })
            })
          }
          return {}
        },
      })
      const options = { syncPattern: 'hybrid', pullInterval: 60_000 }
      const a = client(store.adapter(), { action }, options)
      const b = client(store.adapter(), { action }, { ...options, batchSize: 1 })
      try {
        await a.start()
        const jobId = await a.runAction('action', {})
        await firstRun.promise
        // B starts after A claimed the job: only the release's notification wakes it.
        await b.start()
        await Bun.sleep(100)
        const begun = performance.now()
        expect(await a.stop()).toBe(true)
        await until(() => runs.length === 2)
        expect(performance.now() - begun).toBeLessThan(2_000)
        expect(runs).toEqual([jobId, jobId])
        const result = await b.waitForJob(jobId, { timeout: 5_000 })
        expect(result?.status).toBe('completed')
      } finally {
        await a.stop().catch(() => undefined)
        await b.stop().catch(() => undefined)
        await store.close()
      }
    }, 30_000)

    it('does not let another worker run a job while a stopping worker still runs it (shutdownTimeout > heartbeatTimeout)', async () => {
      const store = await postgresStore()
      const inStep = Promise.withResolvers<void>()
      const events: string[] = []
      // Recovery treats a client whose last committed heartbeat is older than heartbeatTimeout
      // as dead, so the timeout must cover heartbeatInterval plus the slowest heartbeat write.
      // A loaded database (parallel test files) can delay a write by several hundred ms.
      const liveness = { heartbeatInterval: 100, heartbeatTimeout: 1_000 }
      // Longer than heartbeatTimeout plus B's recovery interval: without the heartbeats during
      // the drain, B would recover the job and run it about 1 s after the stop began.
      const drainMs = 2 * liveness.heartbeatTimeout
      const action = defineAction()({
        name: 'long-drain',
        handler: async (ctx) => {
          events.push('run')
          await ctx.step('work', async ({ signal }) => {
            if (events.length === 1) {
              inStep.resolve()
              // The drain starts with the stop, however long B takes to start.
              if (!signal.aborted) {
                await new Promise((resolve) => {
                  signal.addEventListener('abort', resolve, { once: true })
                })
              }
              // Ignores the abort: the drain lasts twice heartbeatTimeout.
              await Bun.sleep(drainMs)
            }
            events.push('step end')
            return {}
          })
          return {}
        },
      })
      const a = client(store.adapter(), { action }, { ...liveness, shutdownTimeout: 10_000 })
      const b = client(
        store.adapter(),
        { action },
        { ...liveness, syncPattern: 'pull', pullInterval: 50, recoverJobsInterval: 50 },
      )
      try {
        await a.start()
        const jobId = await a.runAction('action', {})
        await a.fetch()
        await inStep.promise
        // B starts after A claimed the job, and runs recovery every 50 ms.
        await b.start()
        expect(await a.stop()).toBe(true)
        // After the release, B claims and runs the job; a loaded database can make that slow.
        const result = await b.waitForJob(jobId, { timeout: 10_000 })
        expect(result?.status).toBe('completed')
        // B runs the job only after A released it, once A's step callback ended.
        expect(events).toEqual(['run', 'step end', 'run', 'step end'])
      } finally {
        await a.stop().catch(() => undefined)
        await b.stop().catch(() => undefined)
        await store.close()
      }
    }, 30_000)
  })
}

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
  })
}

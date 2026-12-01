import { describe, expect, it } from 'bun:test'

import { sql } from 'drizzle-orm'

import { defineAction } from '../src/action.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

// `await client.stop()` inside a handler or step: the drain must not wait for the caller's own
// handler/step (which waits for stop), so stop completes promptly and releases liveness. The
// calling job is aborted like every running job and writes its cancellation.

async function livenessRows(adapter: Adapter, id: string): Promise<number> {
  const db = (adapter as unknown as { db: { execute: (query: unknown) => Promise<unknown> } }).db
  const result = await db.execute(
    sql`SELECT count(*)::int AS count FROM duron.clients WHERE client_id = ${id}`,
  )
  const rows = Array.isArray(result) ? result : (result as { rows: unknown[] }).rows
  return (rows[0] as { count: number }).count
}

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`stop() awaited inside admitted work with ${factory.name}`, () => {
    for (const where of ['handler', 'step', 'handler after an external stop'] as const) {
      it(`completes promptly when awaited inside a ${where}`, async () => {
        const instance = await factory.create()
        const id = `stop-inside-${crypto.randomUUID()}`
        let client: Client<any, any> | null = null
        type Outcome = { result?: unknown; error?: unknown; ms: number }
        const stopped = Promise.withResolvers<Outcome>()
        const external = Promise.withResolvers<boolean>()
        const stopHere = async () => {
          const start = performance.now()
          try {
            stopped.resolve({ result: await client!.stop(), ms: performance.now() - start })
          } catch (error) {
            stopped.resolve({ error, ms: performance.now() - start })
          }
        }
        const action = defineAction()({
          name: 'shutdown',
          handler: async (ctx) => {
            if (where === 'step') await ctx.step('stop', stopHere)
            else if (where === 'handler') await stopHere()
            else {
              // Another caller began stopping first; this handler then awaits stop() too.
              void client!.stop().then(external.resolve, external.reject)
              await stopHere()
            }
            return {}
          },
        })
        client = new Client({
          id,
          database: instance.adapter,
          actions: { action },
          syncPattern: false,
          recoverJobsOnStart: false,
          logger: 'silent',
        })
        try {
          expect(await client.start()).toBe(true)
          const jobId = await client.runAction('action', {})
          await client.fetch()
          const outcome = await Promise.race([
            stopped.promise,
            Bun.sleep(4_000).then((): Outcome => ({ error: 'stop() did not settle', ms: 4_000 })),
          ])
          expect(outcome.error).toBeUndefined()
          expect(outcome.result).toBe(true)
          expect(outcome.ms).toBeLessThan(3_000)
          if (where === 'handler after an external stop') {
            expect(await external.promise).toBe(true)
          }
          if (factory.name === 'postgres') {
            // The calling job was aborted and wrote its cancellation; liveness was released.
            const reader = new PostgresAdapter({ connection: instance.connectionUrl })
            reader.setId('stop-inside-reader')
            try {
              expect((await reader.getJobById(jobId))?.status).toBe('cancelled')
              expect(await livenessRows(reader, id)).toBe(0)
            } finally {
              await reader.stop()
            }
          }
        } finally {
          await client.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      }, 15_000)
    }
  })
}

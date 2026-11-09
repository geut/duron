import { describe, expect, it } from 'bun:test'

import { Client } from '../src/client.js'

import { pgliteFactory, postgresFactory } from './adapters.js'

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Wait lifecycle with ${factory.name}`, () => {
    for (const waitReadTimeout of [40, 15_000]) {
      it(`retains the shared five-second drain with a ${waitReadTimeout}ms read budget`, async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        const client = new Client({
          database: adapter,
          syncPattern: false,
          waitReadTimeout,
          logger: 'silent',
        })
        const status = adapter.getJobStatus.bind(adapter)
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const done = Promise.withResolvers<void>()
        let details = 0
        adapter.getJobStatus = async (id) => {
          const result = await status(id)
          entered.resolve()
          await release.promise
          done.resolve()
          return result
        }
        const detail = adapter.getJobById.bind(adapter)
        adapter.getJobById = async (id) => {
          details++
          return detail(id)
        }
        let stopping: Promise<unknown> | undefined
        try {
          await client.start()
          const waiting = client.waitForJob(crypto.randomUUID())
          await entered.promise
          const started = performance.now()
          stopping = client.stop().catch((error: unknown) => error)
          expect(await waiting).toBeNull()
          const error = await stopping
          expect(error).toBeInstanceOf(Error)
          const messages =
            error instanceof AggregateError ? error.errors.map(String).join(' ') : String(error)
          expect(messages).toContain('admitted-work drain exceeded five seconds')
          expect(performance.now() - started).toBeGreaterThanOrEqual(4_900)
          expect(performance.now() - started).toBeLessThan(7_000)
          release.resolve()
          await done.promise
          await Bun.sleep(10)
          expect(details).toBe(0)
          await expect(client.waitForJob(crypto.randomUUID())).rejects.toThrow('not accepting work')
        } finally {
          release.resolve()
          await stopping
          await client.stop().catch(() => undefined) // Incomplete liveness remains an explicit expected obligation.
          await instance.deleteDb()
        }
      }, 20_000)
    }
  })
}

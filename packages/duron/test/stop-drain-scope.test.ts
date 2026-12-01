import { describe, expect, it } from 'bun:test'

import { defineAction } from '../src/action.js'
import { Client } from '../src/client.js'
import { lifecycleFor } from '../src/lifecycle.js'

import { pgliteFactory, postgresFactory } from './adapters.js'

// stop() awaited inside a handler excludes only the caller's own job from the drain. Work that
// the framework starts itself (a discovery chain, a job run) starts a root context, so a job
// that another job enqueued and started does not inherit that job's context.

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`stop() drain scope with ${factory.name}`, () => {
    // 'hint': B starts through the job-available hint (in-process on PGlite).
    // 'fetch': A starts B itself through client.fetch() (the same on every engine).
    for (const start of ['hint', 'fetch'] as const) {
      it(`waits for the handler of the job that enqueued the stopping job (${start})`, async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const t0 = performance.now()
        let aSettled = -1
        type Outcome = { result?: unknown; error?: unknown; at: number }
        const stopped = Promise.withResolvers<Outcome>()
        const a = defineAction()({
          name: 'a',
          handler: async () => {
            await client!.runAction('b', {})
            if (start === 'fetch') await client!.fetch()
            // Ignores the abort of stop(): the drain must wait for this raw handler.
            await Bun.sleep(1_000)
            aSettled = performance.now() - t0
            return {}
          },
        })
        const b = defineAction()({
          name: 'b',
          handler: async () => {
            try {
              stopped.resolve({ result: await client!.stop(), at: performance.now() - t0 })
            } catch (error) {
              stopped.resolve({ error, at: performance.now() - t0 })
            }
            return {}
          },
        })
        client = new Client({
          id: `drain-scope-${crypto.randomUUID()}`,
          database: instance.adapter,
          actions: { a, b },
          syncPattern: start === 'hint' ? 'hybrid' : false,
          pullInterval: 60_000,
          recoverJobsOnStart: false,
          recoverJobsInterval: 0,
          logger: 'silent',
        })
        try {
          expect(await client.start()).toBe(true)
          await client.runAction('a', {})
          if (start === 'fetch') await client.fetch()
          const outcome = await Promise.race([
            stopped.promise,
            Bun.sleep(8_000).then((): Outcome => ({ error: 'stop() did not settle', at: -1 })),
          ])
          expect(outcome.error).toBeUndefined()
          expect(outcome.result).toBe(true)
          expect(aSettled).toBeGreaterThan(0)
          expect(outcome.at).toBeGreaterThanOrEqual(aSettled)
        } finally {
          await client.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      }, 15_000)
    }

    it('keeps the context chain bounded while a backlog drains', async () => {
      const instance = await factory.create()
      const lifecycle = lifecycleFor(instance.adapter)
      const jobs = 60
      const depths: number[] = []
      const action = defineAction()({
        name: 'plain',
        handler: async () => {
          depths.push(lifecycle.contextDepth())
          await Bun.sleep(1)
          return {}
        },
      })
      const client = new Client({
        id: `drain-depth-${crypto.randomUUID()}`,
        database: instance.adapter,
        actions: { plain: action },
        syncPattern: 'hybrid',
        batchSize: 1,
        pullInterval: 60_000,
        recoverJobsOnStart: false,
        recoverJobsInterval: 0,
        logger: 'silent',
      })
      try {
        expect(await client.start()).toBe(true)
        for (let i = 0; i < jobs; i++) await client.runAction('plain', {})
        const deadline = performance.now() + 10_000
        while (depths.length < jobs && performance.now() < deadline) await Bun.sleep(20)
        expect(depths.length).toBe(jobs)
        // The handler context and its job run; nothing links back to earlier jobs or claims.
        expect(Math.max(...depths)).toBe(2)
      } finally {
        await client.stop().catch(() => undefined)
        await instance.deleteDb()
      }
    }, 20_000)
  })
}

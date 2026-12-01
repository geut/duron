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

    // fastq starts a queued task from the settlement of the task that finished. A queued step
    // must not start in that context: when step A's child A1 finishes, the queued step B would
    // inherit A's callback context, and B's stop() would skip waiting for A.
    for (const nested of [true, false]) {
      it(`waits for a sibling step of the stopping step (${nested ? 'nested' : 'flat'})`, async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const t0 = performance.now()
        let aSettled = -1
        type Outcome = { result?: unknown; error?: unknown; at: number }
        const stopped = Promise.withResolvers<Outcome>()
        const action = defineAction()({
          name: 'siblings',
          steps: { concurrency: 2 },
          handler: async (ctx) => {
            const a = ctx.step('A', async ({ step }) => {
              if (nested) await step('A1', () => Bun.sleep(100).then(() => 1))
              else await Bun.sleep(100)
              // Ignores the abort of stop(): the drain must wait for this step callback.
              await Bun.sleep(1_000)
              aSettled = performance.now() - t0
              return 1
            })
            // Fills the second slot in the flat variant, so B is queued in both variants.
            const x = nested
              ? Promise.resolve(0)
              : ctx.step('X', () => Bun.sleep(100).then(() => 1))
            await Bun.sleep(30)
            const b = ctx.step('B', async () => {
              try {
                stopped.resolve({ result: await client!.stop(), at: performance.now() - t0 })
              } catch (error) {
                stopped.resolve({ error, at: performance.now() - t0 })
              }
              return 1
            })
            await Promise.allSettled([a, b, x])
            return {}
          },
        })
        client = new Client({
          id: `drain-siblings-${crypto.randomUUID()}`,
          database: instance.adapter,
          actions: { action },
          syncPattern: false,
          recoverJobsOnStart: false,
          recoverJobsInterval: 0,
          logger: 'silent',
        })
        try {
          expect(await client.start()).toBe(true)
          await client.runAction('action', {})
          await client.fetch()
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

    // Each claim and each heartbeat is framework work in its own root context: a claim does not
    // link to the claim or job settlement that requested it, and a beat does not link to the
    // beat that scheduled it. Recorded where the Client calls the adapter.
    it('keeps the context chain bounded over many claims, jobs and heartbeats', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter
      const lifecycle = lifecycleFor(adapter)
      const jobs = 60
      const depths = { handler: [] as number[], fetch: [] as number[], heartbeat: [] as number[] }
      const fetch = adapter.fetch.bind(adapter)
      adapter.fetch = (options) => {
        depths.fetch.push(lifecycle.contextDepth())
        return fetch(options)
      }
      const heartbeat = adapter.heartbeat.bind(adapter)
      adapter.heartbeat = () => {
        depths.heartbeat.push(lifecycle.contextDepth())
        return heartbeat()
      }
      const action = defineAction()({
        name: 'plain',
        handler: async () => {
          depths.handler.push(lifecycle.contextDepth())
          await Bun.sleep(1)
          return {}
        },
      })
      const client = new Client({
        id: `drain-depth-${crypto.randomUUID()}`,
        database: adapter,
        actions: { plain: action },
        syncPattern: 'hybrid',
        batchSize: 1,
        pullInterval: 60_000,
        heartbeatInterval: 20,
        heartbeatTimeout: 1_000,
        recoverJobsOnStart: false,
        recoverJobsInterval: 0,
        logger: 'silent',
      })
      try {
        expect(await client.start()).toBe(true)
        for (let i = 0; i < jobs; i++) await client.runAction('plain', {})
        const deadline = performance.now() + 10_000
        while (
          (depths.handler.length < jobs || depths.heartbeat.length < 30) &&
          performance.now() < deadline
        ) {
          await Bun.sleep(20)
        }
        expect(depths.handler.length).toBe(jobs)
        expect(depths.fetch.length).toBeGreaterThanOrEqual(jobs)
        expect(depths.heartbeat.length).toBeGreaterThanOrEqual(30)
        // The handler context and its job run; nothing links back to earlier jobs or claims.
        expect(Math.max(...depths.handler)).toBe(2)
        // Only the discovery chain run around each claim, only the beat's run around each beat.
        expect(Math.max(...depths.fetch)).toBe(1)
        expect(Math.max(...depths.heartbeat)).toBe(1)
      } finally {
        await client.stop().catch(() => undefined)
        await instance.deleteDb()
      }
    }, 20_000)
  })
}

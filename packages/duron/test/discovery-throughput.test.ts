import { describe, expect, it } from 'bun:test'

import pino from 'pino'

import { defineAction } from '../src/action.js'
import type { Adapter } from '../src/adapters/adapter.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'

// Discovery throughput without the periodic tick: every test uses a pullInterval far longer
// than the time the work needs, so only hints, follow-ups and settlement wakes can claim it.

const PULL_INTERVAL = 5_000

// Observational: count Adapter.fetch calls and the jobs they returned.
function countFetches(adapter: Adapter) {
  const real = adapter.fetch.bind(adapter)
  const stats = { calls: 0, empty: 0, jobs: 0 }
  adapter.fetch = async (options) => {
    stats.calls++
    const jobs = await real(options)
    stats.jobs += jobs.length
    if (jobs.length === 0) stats.empty++
    return jobs
  }
  return stats
}

async function until(check: () => boolean, ms: number) {
  const end = performance.now() + ms
  while (!check() && performance.now() < end) await Bun.sleep(10)
}

const factories: AdapterFactory[] = [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]

for (const factory of factories) {
  describe(`Discovery throughput with ${factory.name}`, () => {
    // A completed job frees a slot of its SQL group. Without a wake on settlement, a
    // group-limited backlog drains at L jobs per pullInterval (200 / 3 * 5 s here).
    for (const source of ['hints', 'backlog'] as const) {
      it(`drains a group-limited ${source === 'hints' ? 'burst' : 'backlog'} at handler speed`, async () => {
        const instance = await factory.create()
        const jobs = 200
        let client: Client<any, any> | null = null
        let done = 0
        let running = 0
        let peak = 0
        const action = defineAction()({
          name: 'grouped',
          groups: { groupKey: async () => 'limited', concurrency: async () => 3 },
          handler: async () => {
            running++
            peak = Math.max(peak, running)
            await Bun.sleep(20)
            running--
            done++
            return {}
          },
        })
        try {
          const fetches = countFetches(instance.adapter)
          client = new Client({
            database: instance.adapter,
            actions: { grouped: action },
            syncPattern: 'hybrid',
            pullInterval: PULL_INTERVAL,
            recoverJobsOnStart: false,
            recoverJobsInterval: 0,
            logger: 'silent',
          })
          expect(await instance.adapter.start()).toBe(true)
          if (source === 'backlog') {
            for (let i = 0; i < jobs; i++) {
              await instance.adapter.createJob({
                queue: action.name,
                groupKey: 'limited',
                input: {},
                timeoutMs: 60_000,
                checksum: action.checksum,
                concurrencyLimit: 3,
                concurrencyStepLimit: 10,
                description: null,
              })
            }
          }
          expect(await client.start()).toBe(true)
          const begun = performance.now()
          if (source === 'hints') {
            await Promise.all(Array.from({ length: jobs }, () => client!.runAction('grouped', {})))
          }
          await until(() => done === jobs, 30_000)
          const elapsed = performance.now() - begun
          expect(done).toBe(jobs)
          expect(peak).toBeLessThanOrEqual(3)
          // At handler speed (about 67 rounds of 20 ms), not 67 periodic ticks.
          expect(elapsed).toBeLessThan(15_000)
          // Claim traffic stays about one claim per freed slot, not a busy loop...
          expect(fetches.calls).toBeLessThan(jobs * 2)
          // ...and stops once the queue is empty. The bounded tail of empty-claim retries ends
          // within about 300 ms (10-50 ms, then 50-250 ms), so settle past it first.
          await Bun.sleep(500)
          const settled = fetches.calls
          await Bun.sleep(300)
          expect(fetches.calls).toBe(settled)
        } finally {
          await client?.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      }, 40_000)
    }

    // The claims that got jobs covered their own hints, and the claims for the other hints
    // came back empty because the group was full: the settling jobs must still look again.
    for (const [limit, creation, handlerMs] of [
      [1, 'burst', 200],
      [3, 'sequential', 300],
    ] as const) {
      it(`drains a small group-limited ${creation} (limit ${limit}, ${handlerMs} ms jobs) without the periodic tick`, async () => {
        const instance = await factory.create()
        const jobs = 12
        let client: Client<any, any> | null = null
        let done = 0
        const action = defineAction()({
          name: 'small-group',
          groups: { groupKey: async () => 'small', concurrency: async () => limit },
          handler: async () => {
            await Bun.sleep(handlerMs)
            done++
            return {}
          },
        })
        try {
          client = new Client({
            database: instance.adapter,
            actions: { 'small-group': action },
            syncPattern: 'hybrid',
            pullInterval: PULL_INTERVAL,
            recoverJobsOnStart: false,
            recoverJobsInterval: 0,
            logger: 'silent',
          })
          expect(await client.start()).toBe(true)
          await Bun.sleep(100)
          const begun = performance.now()
          if (creation === 'burst') {
            await Promise.all(
              Array.from({ length: jobs }, () => client!.runAction('small-group', {})),
            )
          } else {
            for (let i = 0; i < jobs; i++) await client.runAction('small-group', {})
          }
          await until(() => done === jobs, 30_000)
          const elapsed = performance.now() - begun
          expect(done).toBe(jobs)
          // Handler speed is jobs / limit * handlerMs (2.4 s and 1.2 s); a wait for the
          // periodic tick adds about PULL_INTERVAL.
          const ideal = (jobs / limit) * handlerMs
          expect(elapsed).toBeLessThan(ideal + PULL_INTERVAL / 2)
        } finally {
          await client?.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      }, 40_000)
    }
  })
}

// Several workers on one database: their claims wait for each other (claim lock), and a
// claim that returns fewer jobs than its hints because peers took them must not drop the
// rest of a burst until the periodic tick.
if (process.env['POSTGRES_TEST'] === 'true') {
  describe('Discovery throughput with several postgres workers', () => {
    // Short handlers: settlement wakes also find the rest of a burst. Long handlers (longer
    // than half of pullInterval, with room for the whole burst): no job settles before the
    // check, so the hints' own claims (and empty-claim retries) must find the rest in time.
    for (const [handlerMs, batchSize] of [
      [20, 10],
      [3_000, 100],
    ] as const) {
      it(`starts every job of repeated 300-job bursts on 4 workers well before pullInterval (${handlerMs} ms jobs)`, async () => {
        const instance = await postgresFactory.create()
        const adapters: Adapter[] = [instance.adapter]
        for (let i = 1; i < 4; i++) {
          adapters.push(new PostgresAdapter({ connection: instance.connectionUrl }))
        }
        const clients: Client<any, any>[] = []
        // Retried claim conflicts (debug) and errors, such as an exhausted claim retry.
        const entries: Array<Record<string, any>> = []
        const logger = pino(
          { level: 'debug' },
          {
            write: (line: string) => entries.push(JSON.parse(line)),
          },
        )
        let begun = 0
        let starts: number[] = []
        const action = defineAction()({
          name: 'burst',
          groups: { concurrency: async () => 10_000 },
          handler: async () => {
            starts.push(performance.now() - begun)
            await Bun.sleep(handlerMs)
            return {}
          },
        })
        try {
          for (const [index, adapter] of adapters.entries()) {
            clients.push(
              new Client({
                id: `burst-worker-${index}-${crypto.randomUUID()}`,
                database: adapter,
                actions: { burst: action },
                syncPattern: 'hybrid',
                pullInterval: PULL_INTERVAL,
                batchSize,
                actionConcurrencyLimit: 300,
                recoverJobsOnStart: false,
                recoverJobsInterval: 0,
                logger,
              }),
            )
          }
          for (const client of clients) expect(await client.start()).toBe(true)
          await Bun.sleep(200)
          const latest: number[] = []
          for (let round = 0; round < 10; round++) {
            starts = []
            begun = performance.now()
            await Promise.all(
              Array.from({ length: 300 }, (_, i) =>
                clients[i % clients.length]!.runAction('burst', {}),
              ),
            )
            await until(() => starts.length >= 300, PULL_INTERVAL * 2)
            expect(starts.length).toBe(300)
            latest.push(Math.round(Math.max(...starts)))
            // The next burst starts on idle workers.
            await Bun.sleep(handlerMs + 200)
          }
          // A part of a burst left for the periodic tick would start at about PULL_INTERVAL.
          expect(latest.filter((ms) => ms >= PULL_INTERVAL / 2)).toEqual([])
          // Claims wait for each other's claim lock: none conflicts, so no retry is exhausted.
          expect(entries.filter((entry) => /claim conflict/.test(entry['msg']))).toEqual([])
          expect(entries.filter((entry) => entry['level'] >= 50)).toEqual([])
        } finally {
          for (const client of clients) await client.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      }, 120_000)
    }
  })
}

import { describe, expect, it } from 'bun:test'

import { defineAction } from '../src/action.js'
import { Client } from '../src/client.js'

import { pgliteFactory, postgresFactory } from './adapters.js'

// Observational only: every callback, delay and argument reaches the native
// timer unchanged. Serial tests restore both functions even on assertion failure.
function observeTimers() {
  const schedule = globalThis.setTimeout
  const clear = globalThis.clearTimeout
  const scheduled: Array<{ timer: ReturnType<typeof setTimeout>; delay: number | undefined }> = []
  const cleared = new Set<Parameters<typeof clearTimeout>[0]>()
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const timer = schedule(...args)
    scheduled.push({ timer, delay: args[1] })
    return timer
  }) as typeof setTimeout
  globalThis.clearTimeout = ((...args: Parameters<typeof clearTimeout>) => {
    cleared.add(args[0])
    return clear(...args)
  }) as typeof clearTimeout
  return {
    scheduled,
    cleared,
    restore() {
      globalThis.setTimeout = schedule
      globalThis.clearTimeout = clear
    },
  }
}

async function eventually(check: () => boolean): Promise<void> {
  const end = performance.now() + 2_000
  while (!check()) {
    if (performance.now() >= end) throw new Error('Wait cadence observation exceeded its bound')
    await Bun.sleep(2)
  }
}

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Wait cadence with ${factory.name}`, () => {
    for (const [pullInterval, expected] of [
      [0, 5_000],
      [-3, 5_000],
      [0.4, 1],
      [2.9, 2],
      [2_147_483_648, 2_147_483_647],
    ] as const) {
      it.serial(
        `normalizes wait scheduling ${pullInterval} to ${expected} without rewriting config`,
        async () => {
          const instance = await factory.create()
          const client = new Client({
            database: instance.adapter,
            syncPattern: false,
            pullInterval,
            heartbeatInterval: 123_456,
            waitReadTimeout: 789_012,
            logger: 'silent',
          })
          const abort = new AbortController()
          let observation: ReturnType<typeof observeTimers> | undefined
          let reads = 0
          const status = client.getJobStatus.bind(client)
          client.getJobStatus = async (id) => {
            reads++
            return status(id)
          }
          try {
            await client.start()
            observation = observeTimers()
            expect(client.getConfig().pullInterval).toBe(pullInterval)
            const wait = client.waitForJob(crypto.randomUUID(), { signal: abort.signal })
            await eventually(() => reads >= 1)
            // Startup is complete; no worker or per-caller timeout is installed.
            // The first new timer belongs to the new wait demand, not its read budget.
            expect(observation.scheduled[0]?.delay).toBe(expected)
            const pendingTimer = observation.scheduled
              .filter((entry) => entry.delay === expected)
              .at(-1)!
            abort.abort()
            expect(await wait).toBeNull()
            expect(observation.cleared.has(pendingTimer.timer)).toBe(true)
          } finally {
            abort.abort()
            observation?.restore()
            await client.stop()
            await instance.deleteDb()
          }
        },
      )
    }

    it.serial(
      'activates only for demand, waits one interval, and skips missed ticks without overlapping read batches',
      async () => {
        const instance = await factory.create()
        const interval = 401
        const client = new Client({
          database: instance.adapter,
          syncPattern: false,
          pullInterval: interval,
          heartbeatInterval: 123_456,
          waitReadTimeout: 789_012,
          logger: 'silent',
        })
        const ids = Array.from({ length: 12 }, () => crypto.randomUUID())
        const aborts = ids.map(() => new AbortController())
        const release = Promise.withResolvers<void>()
        const releaseLongRead = Promise.withResolvers<void>()
        const status = client.getJobStatus.bind(client)
        let entered = 0
        let completed = 0
        let active = 0
        let maximum = 0
        let observation: ReturnType<typeof observeTimers> | undefined
        client.getJobStatus = async (id) => {
          const call = ++entered
          maximum = Math.max(maximum, ++active)
          try {
            if (call > ids.length) await release.promise
            if (call >= 24) await releaseLongRead.promise
            const result = await status(id)
            completed++
            return result
          } finally {
            active--
          }
        }
        try {
          await client.start()
          observation = observeTimers()
          const ticks = () => observation!.scheduled.filter((entry) => entry.delay === interval)
          await Bun.sleep(30)
          expect(ticks()).toHaveLength(0)
          expect(entered).toBe(0)
          const waits = ids.map((id, index) =>
            client.waitForJob(id, { signal: aborts[index]!.signal }),
          )
          await eventually(() => completed === ids.length)
          await Bun.sleep(30)
          expect(entered).toBe(12)
          expect(ticks()).toHaveLength(1)

          // Finite real elapsed stall, not a clock replacement. More than three
          // intervals elapse, but only one ten-ID scan may run when JS resumes.
          const until = performance.now() + interval * 3.2
          while (performance.now() < until) {
            /* finite event-loop stall */
          }
          await eventually(() => entered === 16)
          await Bun.sleep(20)
          expect(entered).toBe(16)
          expect(active).toBe(4)
          // The next real timer exists while the read batch is still held: the
          // scheduler does not await that batch or replay missed timer callbacks.
          expect(ticks()).toHaveLength(2)
          release.resolve()
          await eventually(() => completed === 22)
          await Bun.sleep(20)
          expect(entered).toBe(22)
          expect(maximum).toBe(4)
          expect(ticks()).toHaveLength(2)

          const pendingTimer = ticks().at(-1)!.timer
          for (const abort of aborts.slice(0, -1)) abort.abort()
          expect(observation.cleared.has(pendingTimer)).toBe(false)
          aborts.at(-1)!.abort()
          expect(await Promise.all(waits)).toEqual(ids.map(() => null))
          expect(observation.cleared.has(pendingTimer)).toBe(true)
          await Bun.sleep(interval + 30)
          expect(entered).toBe(22)
          expect(ticks()).toHaveLength(2)

          // A new cohort reactivates the timer; public stop removes that demand.
          const next = client.waitForJob(crypto.randomUUID())
          await eventually(() => completed === 23)
          expect(ticks()).toHaveLength(3)
          // Hold a periodic read across two more real ticks. Scans keep their
          // cadence, but cannot start overlapping reads for this pending ID.
          await eventually(() => entered === 24)
          await eventually(() => ticks().length >= 6)
          expect(entered).toBe(24)
          expect(active).toBe(1)
          const restartedTimer = ticks().at(-1)!.timer
          const stopping = client.stop()
          expect(await next).toBeNull()
          expect(observation.cleared.has(restartedTimer)).toBe(true)
          releaseLongRead.resolve()
          await stopping
        } finally {
          release.resolve()
          releaseLongRead.resolve()
          for (const abort of aborts) abort.abort()
          observation?.restore()
          await client.stop()
          await instance.deleteDb()
        }
      },
      10_000,
    )

    it.serial(
      'normalizes the worker and wait timers independently without rewriting config',
      async () => {
        const instance = await factory.create()
        const action = defineAction()({
          name: 'wait-cadence-worker',
          handler: async () => {},
        })
        const client = new Client({
          database: instance.adapter,
          actions: { action },
          syncPattern: 'pull',
          recoverJobsOnStart: false,
          pullInterval: 0.4,
          heartbeatInterval: 123_456,
          waitReadTimeout: 789_012,
          logger: 'silent',
        })
        const abort = new AbortController()
        let observation: ReturnType<typeof observeTimers> | undefined
        // Automatic discovery calls the Adapter's public fetch (ticket 10), not Client.fetch.
        let fetches = 0
        const fetch = instance.adapter.fetch.bind(instance.adapter)
        instance.adapter.fetch = async (options) => {
          fetches++
          return fetch(options)
        }
        try {
          // Existing constructor validation is not broadened by cadence normalization.
          for (const pullInterval of [NaN, Infinity, -Infinity]) {
            expect(() => new Client({ database: instance.adapter, pullInterval })).toThrow()
          }
          observation = observeTimers()
          await client.start()
          await eventually(() => fetches >= 2)
          // Worker discovery floors/clamps 0.4 to 1 ms (worker policy), like waits.
          expect(observation.scheduled.some((entry) => entry.delay === 0.4)).toBe(false)
          expect(observation.scheduled.some((entry) => entry.delay === 1)).toBe(true)
          // The wait loop's own normalization is covered by the cases above.
          const wait = client.waitForJob(crypto.randomUUID(), { signal: abort.signal })
          await Bun.sleep(20)
          expect(observation.scheduled.some((entry) => entry.delay === 0.4)).toBe(false)
          expect(client.getConfig().pullInterval).toBe(0.4)
          abort.abort()
          expect(await wait).toBeNull()
        } finally {
          abort.abort()
          observation?.restore()
          await client.stop()
          await instance.deleteDb()
        }
      },
    )
  })
}

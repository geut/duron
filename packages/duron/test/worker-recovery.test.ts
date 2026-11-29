import { afterEach, describe, expect, it, spyOn } from 'bun:test'

import { defineAction } from '../src/action.js'
import type { Adapter } from '../src/adapters/adapter.js'
import { Client } from '../src/client.js'

import { type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'

// Control classes used below:
// - public-only: public Client/Adapter calls and public reads.
// - held: pass-through wrapper on a public Adapter instance method that can pause.
// - fault-injected: an injected rejection from a public Adapter instance method.
// - controlled clock: serial-only spies on the global performance.now / Date.now. Serial
//   tests never interleave with other tests (verified under `bun test --concurrent`);
//   both spies are restored before stop so lifecycle budgets observe the real clock.

const OBSERVE_MS = 10_000
const SHORT_MS = 2_000
const TEST_MS = 40_000

async function eventually(
  check: () => boolean | Promise<boolean>,
  message: string,
  bound = OBSERVE_MS,
) {
  const end = performance.now() + bound
  while (!(await check())) {
    if (performance.now() >= end) throw new Error(`Bounded observation exceeded: ${message}`)
    await Bun.sleep(5)
  }
}

async function within<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Bounded observation exceeded: ${message}`)),
          SHORT_MS,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function status(adapter: Adapter, jobId: string) {
  return (await adapter.getJobById(jobId))?.status
}

type Event = string

// Held pass-through wrappers that log entry/exit of recovery and claim calls.
function traceCalls(adapter: Adapter, events: Event[]) {
  const recover = adapter.recoverJobs.bind(adapter)
  const fetch = adapter.fetch.bind(adapter)
  let active = 0
  let overlap = 0
  let recoverGate: PromiseWithResolvers<void> | null = null
  let recoverFailure: Error | null = null
  const enter = (name: string) => {
    active++
    if (active > 1) overlap++
    events.push(`${name}:start`)
  }
  const leave = (name: string) => {
    active--
    events.push(`${name}:end`)
  }
  adapter.recoverJobs = async (options) => {
    enter('recover')
    try {
      if (recoverGate) await recoverGate.promise
      if (recoverFailure) throw recoverFailure
      return await recover(options)
    } finally {
      leave('recover')
    }
  }
  adapter.fetch = async (options) => {
    enter('fetch')
    try {
      return await fetch(options)
    } finally {
      leave('fetch')
    }
  }
  return {
    get overlap() {
      return overlap
    },
    holdRecovery() {
      recoverGate = Promise.withResolvers<void>()
    },
    releaseRecovery() {
      recoverGate?.resolve()
      recoverGate = null
    },
    failRecovery(error: Error | null) {
      recoverFailure = error
    },
    recoveries: () => events.filter((event) => event === 'recover:start').length,
  }
}

const factories: AdapterFactory[] = [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]

for (const factory of factories) {
  describe(`Worker recovery with ${factory.name}`, () => {
    it(
      'due recovery runs while a long local job holds; claiming continues and the own running job is untouched (held)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const release = Promise.withResolvers<void>()
        const events: Event[] = []
        try {
          let longRuns = 0
          let shortRuns = 0
          const long = defineAction()({
            name: 'long',
            handler: async () => {
              longRuns++
              await release.promise
              return {}
            },
          })
          const short = defineAction()({
            name: 'short',
            handler: async () => {
              shortRuns++
              return {}
            },
          })
          client = new Client({
            id: 'no-pause-worker',
            database: instance.adapter,
            actions: { long, short },
            syncPattern: 'pull',
            pullInterval: 20,
            batchSize: 5,
            recoverJobsOnStart: true,
            recoverJobsInterval: 150,
            logger: 'silent',
          })
          const trace = traceCalls(instance.adapter, events)
          expect(await client.start()).toBe(true)
          const longId = await client.runAction('long', {})
          await eventually(() => longRuns === 1, 'the long handler holds local work', SHORT_MS)
          const claimed = await instance.adapter.getJobById(longId)
          expect(claimed).toMatchObject({ status: 'active', clientId: 'no-pause-worker' })

          // Recovery comes due while the long job runs; it is not deferred behind it.
          const recoveriesWhileHeld = trace.recoveries()
          await eventually(
            () => trace.recoveries() > recoveriesWhileHeld + 1,
            'periodic recovery runs while local work holds',
            SHORT_MS,
          )
          // Claiming continues: automatic discovery and a manual call both run new work.
          const shortId = await client.runAction('short', {})
          await eventually(
            async () => (await status(instance.adapter, shortId)) === 'completed',
            'automatic discovery claims and runs new work',
            SHORT_MS,
          )
          const manualId = await client.runAction('short', {})
          await within(client.fetch({ batchSize: 5 }), 'manual fetch while local work holds')
          await eventually(
            async () => (await status(instance.adapter, manualId)) === 'completed',
            'new work completes while the long job holds',
            SHORT_MS,
          )
          expect(shortRuns).toBe(2)

          // Periodic recovery never requeued this worker's own running job.
          const held = await instance.adapter.getJobById(longId)
          expect(held).toMatchObject({ status: 'active', clientId: 'no-pause-worker' })
          expect(held?.startedAt?.getTime()).toBe(claimed?.startedAt?.getTime())
          release.resolve()
          await eventually(
            async () => (await status(instance.adapter, longId)) === 'completed',
            'the long job completes once',
            SHORT_MS,
          )
          expect(longRuns).toBe(1)
          expect(trace.overlap).toBe(0)
        } finally {
          release.resolve()
          await client?.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      },
      TEST_MS,
    )

    it(
      'under a full automatic ceiling a due recovery still runs and issues no automatic claim (held)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const release = Promise.withResolvers<void>()
        const events: Event[] = []
        try {
          let runs = 0
          const action = defineAction()({
            name: 'full',
            handler: async () => {
              runs++
              await release.promise
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { full: action },
            syncPattern: 'pull',
            pullInterval: 20,
            batchSize: 1,
            recoverJobsOnStart: true,
            recoverJobsInterval: 150,
            logger: 'silent',
          })
          const trace = traceCalls(instance.adapter, events)
          expect(await client.start()).toBe(true)
          const first = await client.runAction('full', {})
          await eventually(() => runs === 1, 'the first handler holds the only slot', SHORT_MS)
          const second = await client.runAction('full', {})
          const claims = () => events.filter((event) => event === 'fetch:start').length
          const claimsWhileFull = claims()
          const recoveriesWhileFull = trace.recoveries()
          await eventually(
            () => trace.recoveries() > recoveriesWhileFull + 1,
            'periodic recovery runs under a full ceiling',
            SHORT_MS,
          )
          expect(claims()).toBe(claimsWhileFull)
          expect(await status(instance.adapter, second)).toBe('created')
          expect(await status(instance.adapter, first)).toBe('active')
          release.resolve()
          await eventually(
            async () => (await status(instance.adapter, second)) === 'completed',
            'claiming resumes when the slot frees',
            SHORT_MS,
          )
          expect(runs).toBe(2)
          expect(trace.overlap).toBe(0)
        } finally {
          release.resolve()
          await client?.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      },
      TEST_MS,
    )

    it(
      'without startup recovery no job is claimed until a recovery succeeds; a live job is never requeued (fault-injected)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const release = Promise.withResolvers<void>()
        const events: Event[] = []
        try {
          let runs = 0
          const action = defineAction()({
            name: 'gated',
            handler: async () => {
              runs++
              await release.promise
              return {}
            },
          })
          client = new Client({
            id: 'gated-worker',
            database: instance.adapter,
            actions: { gated: action },
            syncPattern: 'pull',
            pullInterval: 20,
            recoverJobsOnStart: false,
            recoverJobsInterval: 150,
            logger: 'silent',
          })
          const trace = traceCalls(instance.adapter, events)
          const injected = new Error('injected recovery failure')
          trace.failRecovery(injected)
          const claims = () => events.filter((event) => event === 'fetch:start').length
          expect(await client.start()).toBe(true)
          const jobId = await client.runAction('gated', {})

          // Every chain retries recovery after the cooldown and claims nothing.
          await eventually(() => trace.recoveries() >= 3, 'failed recovery is retried', SHORT_MS)
          await expect(client.fetch()).rejects.toBe(injected)
          expect(claims()).toBe(0)
          expect(runs).toBe(0)
          expect(await status(instance.adapter, jobId)).toBe('created')

          // Once one recovery succeeds, claiming proceeds.
          trace.failRecovery(null)
          await eventually(
            () => runs === 1,
            'the job is claimed after a successful recovery',
            SHORT_MS,
          )
          const claimed = await instance.adapter.getJobById(jobId)
          expect(claimed).toMatchObject({ status: 'active', clientId: 'gated-worker' })

          // Normal cadence: periodic recovery runs while the job is live and leaves it alone.
          const recoveriesWhileLive = trace.recoveries()
          await eventually(
            () => trace.recoveries() > recoveriesWhileLive + 1,
            'periodic recovery runs while the job is live',
            SHORT_MS,
          )
          const live = await instance.adapter.getJobById(jobId)
          expect(live).toMatchObject({ status: 'active', clientId: 'gated-worker' })
          expect(live?.startedAt?.getTime()).toBe(claimed?.startedAt?.getTime())
          release.resolve()
          await eventually(
            async () => (await status(instance.adapter, jobId)) === 'completed',
            'the job completes once',
            SHORT_MS,
          )
          expect(runs).toBe(1)
          expect(trace.overlap).toBe(0)
        } finally {
          release.resolve()
          await client?.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      },
      TEST_MS,
    )

    describe('monotonic recovery cadence (controlled clock)', () => {
      let restore: Array<() => void> = []
      afterEach(() => {
        for (const undo of restore.splice(0)) undo()
      })

      function controlClocks() {
        let monotonic = 0
        let wallOffset = 0
        const realDate = Date.now.bind(Date)
        const perf = spyOn(performance, 'now').mockImplementation(() => monotonic)
        const date = spyOn(Date, 'now').mockImplementation(() => realDate() + wallOffset)
        const undo = () => {
          perf.mockRestore()
          date.mockRestore()
        }
        restore.push(undo)
        return {
          set monotonic(value: number) {
            monotonic = value
          },
          set wallOffset(value: number) {
            wallOffset = value
          },
          restore: undo,
        }
      }

      it.serial(
        'anchors at startup and settlement, floors samples, uses strict >, ignores wall offsets and jumps',
        async () => {
          const instance = await factory.create()
          let client: Client<any, any> | null = null
          const events: Event[] = []
          const clock = controlClocks()
          try {
            const action = defineAction()({ name: 'cadence', handler: async () => ({}) })
            client = new Client({
              database: instance.adapter,
              actions: { cadence: action },
              syncPattern: false,
              pullInterval: 50,
              recoverJobsOnStart: true,
              recoverJobsInterval: 1_000,
              logger: 'silent',
            })
            const trace = traceCalls(instance.adapter, events)
            clock.wallOffset = 60_000 // constant application wall offset
            clock.monotonic = 10_000.4
            expect(await client.start()).toBe(true)
            expect(trace.recoveries()).toBe(1) // startup recovery anchors at floor(10000.4)

            clock.monotonic = 11_000.9 // floors to elapsed 1000: equality is not due
            await client.fetch()
            expect(trace.recoveries()).toBe(1)

            clock.wallOffset = 60_000 + 3_600_000 // forward wall jump
            await client.fetch()
            clock.wallOffset = -3_600_000 // backward wall jump
            await client.fetch()
            expect(trace.recoveries()).toBe(1)

            // +1 is due. Hold the attempt: the anchor is its settlement, not its admission.
            clock.monotonic = 11_001
            trace.holdRecovery()
            const due = client.fetch()
            await eventually(() => trace.recoveries() === 2, 'due recovery starts')
            clock.monotonic = 11_500
            trace.releaseRecovery()
            await due

            clock.monotonic = 12_500
            await client.fetch()
            expect(trace.recoveries()).toBe(2)

            // A failed attempt also anchors at its settlement; the manual call rejects.
            clock.monotonic = 12_501
            const injected = new Error('injected recovery failure')
            trace.failRecovery(injected)
            await expect(client.fetch()).rejects.toBe(injected)
            expect(trace.recoveries()).toBe(3)
            trace.failRecovery(null)
            expect(events.filter((event) => event === 'fetch:start')).toHaveLength(5)

            // Past the one-pullInterval cooldown, the next turn claims without recovering.
            clock.monotonic = 13_501
            await client.fetch()
            expect(trace.recoveries()).toBe(3)
            clock.monotonic = 13_502
            await client.fetch()
            expect(trace.recoveries()).toBe(4)
          } finally {
            clock.restore()
            await client?.stop().catch(() => undefined)
            await instance.deleteDb()
          }
        },
        TEST_MS,
      )

      it.serial(
        'recovers on the first unanchored turn at process elapsed zero; interval 0 disables periodic recovery',
        async () => {
          for (const [recoverJobsInterval, first, later] of [
            [1_000, 1, 2],
            [0, 0, 0],
          ] as const) {
            const instance = await factory.create()
            let client: Client<any, any> | null = null
            const events: Event[] = []
            const clock = controlClocks()
            try {
              const action = defineAction()({ name: 'unanchored', handler: async () => ({}) })
              client = new Client({
                database: instance.adapter,
                actions: { unanchored: action },
                syncPattern: false,
                recoverJobsOnStart: false,
                recoverJobsInterval,
                logger: 'silent',
              })
              const trace = traceCalls(instance.adapter, events)
              clock.monotonic = 0.4
              expect(await client.start()).toBe(true)
              await client.fetch()
              expect(trace.recoveries()).toBe(first)
              clock.monotonic = 10_000_000
              await client.fetch()
              expect(trace.recoveries()).toBe(later)
            } finally {
              clock.restore()
              await client?.stop().catch(() => undefined)
              await instance.deleteDb()
            }
          }
        },
        TEST_MS,
      )
    })
  })
}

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
      'a failing recovery does not block claiming; a live job is never requeued (fault-injected)',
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
          expect(await client.start()).toBe(true)
          const jobId = await client.runAction('gated', {})

          // The failed recovery costs one cooldown; later turns claim before the next is due.
          await eventually(() => runs === 1, 'the job is claimed despite failed recovery', SHORT_MS)
          expect(trace.recoveries()).toBeGreaterThanOrEqual(1)
          const claimed = await instance.adapter.getJobById(jobId)
          expect(claimed).toMatchObject({ status: 'active', clientId: 'gated-worker' })

          // Periodic recovery succeeds while the job is live and leaves it alone.
          trace.failRecovery(null)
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

    it(
      'periodic recovery requeues an own job whose final writes were rejected; it runs again (fault-injected)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          let runs = 0
          const action = defineAction()({
            name: 'lost-completion',
            handler: async () => {
              runs++
              return {}
            },
          })
          client = new Client({
            id: 'lost-completion-worker',
            database: instance.adapter,
            actions: { 'lost-completion': action },
            syncPattern: 'pull',
            pullInterval: 20,
            // Defaults: startup recovery on. A short interval for the periodic rescue.
            recoverJobsInterval: 150,
            logger: 'silent',
          })
          // The first completion write rejects, and so does the failure write that follows it.
          const complete = instance.adapter.completeJob.bind(instance.adapter)
          const fail = instance.adapter.failJob.bind(instance.adapter)
          let rejected = 0
          instance.adapter.completeJob = async (options) => {
            if (rejected++ === 0) throw new Error('injected completion write failure')
            return complete(options)
          }
          let failRejected = 0
          instance.adapter.failJob = async (options) => {
            if (failRejected++ === 0) throw new Error('injected failure write failure')
            return fail(options)
          }
          expect(await client.start()).toBe(true)
          const jobId = await client.runAction('lost-completion', {})
          await eventually(() => runs === 1 && failRejected === 1, 'both final writes rejected')
          expect(await status(instance.adapter, jobId)).toBe('active')
          await eventually(
            async () => (await status(instance.adapter, jobId)) === 'completed',
            'periodic recovery requeues the job and it runs again',
          )
          expect(runs).toBe(2)
        } finally {
          await client?.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      },
      TEST_MS,
    )

    it(
      'keeps a timed-out handler that still runs locally out of recovery until it settles (fault-injected)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const lingering = Promise.withResolvers<void>()
        const events: Event[] = []
        try {
          let runs = 0
          const action = defineAction()({
            name: 'lingering',
            expire: 100,
            // Ignores abort: its raw promise outlives the timeout and the failure write.
            handler: async () => {
              runs++
              await lingering.promise
              return {}
            },
          })
          client = new Client({
            id: 'lingering-worker',
            database: instance.adapter,
            actions: { lingering: action },
            syncPattern: 'pull',
            pullInterval: 20,
            recoverJobsInterval: 50,
            logger: 'silent',
          })
          const trace = traceCalls(instance.adapter, events)
          const fail = instance.adapter.failJob.bind(instance.adapter)
          let rejected = 0
          instance.adapter.failJob = async (options) => {
            rejected++
            if (rejected === 1) throw new Error('injected failure write failure')
            return fail(options)
          }
          expect(await client.start()).toBe(true)
          const jobId = await client.runAction('lingering', {})
          await eventually(() => rejected === 1, 'the timeout failure write rejected')
          // Expired and left active by the rejected write, but its handler still runs here.
          const recoveries = trace.recoveries()
          await eventually(
            () => trace.recoveries() > recoveries + 2,
            'several recoveries while the handler lingers',
          )
          expect(await status(instance.adapter, jobId)).toBe('active')
          expect(runs).toBe(1)
          lingering.resolve()
          await eventually(
            async () => (await status(instance.adapter, jobId)) === 'failed',
            'once settled, recovery archives the expired job as failed',
          )
          expect(runs).toBe(1)
        } finally {
          lingering.resolve()
          await client?.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      },
      TEST_MS,
    )

    it(
      'frequent recovery during a burst never requeues a job this Client holds (public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const events: Event[] = []
        try {
          const runs = new Map<string, number>()
          const action = defineAction()({
            name: 'burst-recovery',
            handler: async (ctx) => {
              runs.set(ctx.jobId, (runs.get(ctx.jobId) ?? 0) + 1)
              await Bun.sleep(15)
              return {}
            },
          })
          client = new Client({
            id: 'burst-recovery-worker',
            database: instance.adapter,
            actions: { 'burst-recovery': action },
            syncPattern: 'hybrid',
            pullInterval: 60_000,
            batchSize: 5,
            recoverJobsInterval: 1,
            logger: 'silent',
          })
          const trace = traceCalls(instance.adapter, events)
          expect(await client.start()).toBe(true)
          const before = trace.recoveries()
          const ids = await Promise.all(
            Array.from({ length: 40 }, () => client!.runAction('burst-recovery', {})),
          )
          await eventually(
            async () =>
              (await Promise.all(ids.map((id) => status(instance.adapter, id)))).every(
                (value) => value === 'completed',
              ),
            'the whole burst completes',
          )
          // A recovery ran before nearly every claim, while held jobs were queued or running.
          expect(trace.recoveries() - before).toBeGreaterThan(5)
          expect(ids.every((id) => runs.get(id) === 1)).toBe(true)
          expect(trace.overlap).toBe(0)
        } finally {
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

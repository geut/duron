import { describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'
import pino from 'pino'

import { defineAction } from '../src/action.js'
import type { Adapter } from '../src/adapters/adapter.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'

// Control classes used below:
// - public-only: public Client/Adapter calls and public reads.
// - held: an instance-level pass-through wrapper on a public Adapter method that can
//   pause before returning. The real method still runs; override dispatch is preserved.
// - fault-injected: a deliberate loss/error before transport or an injected rejection.

const OBSERVE_MS = 10_000
const TEST_MS = 40_000

async function eventually(check: () => boolean | Promise<boolean>, message: string) {
  const end = performance.now() + OBSERVE_MS
  while (!(await check())) {
    if (performance.now() >= end) throw new Error(`Bounded observation exceeded: ${message}`)
    await Bun.sleep(5)
  }
}

async function status(adapter: Adapter, jobId: string) {
  return (await adapter.getJobById(jobId))?.status
}

// Fault-injected: drop availability notifications before transport.
function dropAvailabilityHints(adapter: Adapter) {
  const target = adapter as unknown as { _notify: (event: string, data: unknown) => Promise<void> }
  const notify = target._notify.bind(adapter)
  let dropped = 0
  target._notify = async (event, data) => {
    if (event === 'job-available') {
      dropped++
      return
    }
    return notify(event, data)
  }
  return () => dropped
}

// Held: pass-through wrapper on the public Adapter.fetch instance method. Every call is
// recorded; while holding, each call waits for its own release before the real claim runs.
function holdFetch(adapter: Adapter) {
  const real = adapter.fetch.bind(adapter)
  const batches: number[] = []
  const gates: Array<PromiseWithResolvers<void>> = []
  let holding = true
  let active = 0
  let maxActive = 0
  adapter.fetch = async (options) => {
    batches.push(options.batch)
    active++
    maxActive = Math.max(maxActive, active)
    try {
      if (holding) {
        const gate = Promise.withResolvers<void>()
        gates.push(gate)
        await gate.promise
      }
      return await real(options)
    } finally {
      active--
    }
  }
  return {
    batches,
    get active() {
      return active
    },
    get maxActive() {
      return maxActive
    },
    get held() {
      return gates.length
    },
    releaseNext() {
      gates.shift()?.resolve()
    },
    releaseAll() {
      holding = false
      for (const gate of gates.splice(0)) gate.resolve()
    },
  }
}

// Observational only: callbacks and delays reach the native timer unchanged.
function observeTimers() {
  const schedule = globalThis.setTimeout
  const delays: Array<number | undefined> = []
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    delays.push(args[1])
    return schedule(...args)
  }) as typeof setTimeout
  return {
    delays,
    restore() {
      globalThis.setTimeout = schedule
    },
  }
}

async function statuses(adapter: Adapter, ids: string[]) {
  return Promise.all(ids.map((id) => status(adapter, id)))
}

function count<T>(values: T[], value: T) {
  return values.filter((item) => item === value).length
}

// Fixture: reassign an active job to another owner that has no liveness row.
async function abandonTo(adapter: Adapter, jobId: string, owner: string) {
  const db = (adapter as unknown as { db: { execute: (query: SQL) => Promise<unknown> } }).db
  await db.execute(sql`UPDATE duron.jobs_active SET client_id = ${owner} WHERE id = ${jobId}`)
}

// Held: pass-through wrapper on a public Adapter instance method, paused until released.
function holdMethod<K extends 'completeJob' | 'failJob' | 'recoverJobs'>(
  adapter: Adapter,
  name: K,
) {
  const target = adapter as any
  const real = target[name].bind(adapter)
  const gate = Promise.withResolvers<void>()
  let entered = 0
  target[name] = async (...args: unknown[]) => {
    entered++
    await gate.promise
    return real(...args)
  }
  return {
    get entered() {
      return entered
    },
    release: () => gate.resolve(),
  }
}

// Fault-injected: the next `failures` public Adapter.fetch calls reject before the real claim.
function failFetch(adapter: Adapter, failures: number, error: Error) {
  const real = adapter.fetch.bind(adapter)
  const calls: number[] = []
  let remaining = failures
  adapter.fetch = async (options) => {
    calls.push(performance.now())
    if (remaining > 0) {
      remaining--
      throw error
    }
    return real(options)
  }
  return calls
}

function captureLogs() {
  const entries: Array<Record<string, any>> = []
  const logger = pino(
    { level: 'error' },
    { write: (line: string) => entries.push(JSON.parse(line)) },
  )
  return {
    logger,
    discovery: () => entries.filter((entry) => /WorkerDiscovery/.test(entry['msg'])),
  }
}

// A 40001-shaped error, as raised by a serializable claim conflict (injected, not natural).
function serializationFailure() {
  return Object.assign(new Error('could not serialize access due to concurrent update'), {
    code: '40001',
  })
}

async function closeInstance(
  client: Client<any, any> | null,
  instance: { deleteDb(): Promise<void> },
) {
  await client?.stop().catch(() => undefined)
  await instance.deleteDb()
}

const factories: AdapterFactory[] = [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]

for (const factory of factories) {
  describe(`Worker discovery with ${factory.name}`, () => {
    it(
      'push worker discovers a pre-existing backlog at startup without a hint (public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          let ran = 0
          const action = defineAction()({
            name: 'backlog',
            handler: async () => {
              ran++
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { backlog: action },
            syncPattern: 'push',
            pullInterval: 60_000,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          // The job exists before the worker Client starts, so no hint reaches it.
          expect(await instance.adapter.start()).toBe(true)
          const jobId = await instance.adapter.createJob({
            queue: action.name,
            groupKey: '@default',
            input: {},
            timeoutMs: 10_000,
            checksum: action.checksum,
            concurrencyLimit: 10,
            concurrencyStepLimit: 10,
            description: null,
          })
          expect(await client.start()).toBe(true)
          await eventually(
            async () => (await status(instance.adapter, jobId!)) === 'completed',
            'startup discovery completes backlog',
          )
          expect(ran).toBe(1)
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'push worker discovers work whose hint was dropped through periodic safety (fault-injected)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          const action = defineAction()({ name: 'dropped', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { dropped: action },
            syncPattern: 'push',
            pullInterval: 50,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          expect(await client.start()).toBe(true)
          const dropped = dropAvailabilityHints(instance.adapter)
          const jobId = await client.runAction('dropped', {})
          expect(dropped()).toBe(1)
          await eventually(
            async () => (await status(instance.adapter, jobId)) === 'completed',
            'periodic safety completes the unhinted job',
          )
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'push worker progresses after completion releases SQL group capacity without a new hint (public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          const release = Promise.withResolvers<void>()
          let started = 0
          const action = defineAction()({
            name: 'grouped',
            groups: { concurrency: async () => 1 },
            handler: async () => {
              started++
              if (started === 1) await release.promise
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { grouped: action },
            syncPattern: 'push',
            pullInterval: 50,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          expect(await client.start()).toBe(true)
          const first = await client.runAction('grouped', {})
          await eventually(() => started === 1, 'first handler holds the only group slot')
          const second = await client.runAction('grouped', {})
          await Bun.sleep(150)
          expect(await status(instance.adapter, second)).toBe('created')
          release.resolve()
          await eventually(
            async () => (await status(instance.adapter, second)) === 'completed',
            'released capacity is rediscovered',
          )
          expect(await status(instance.adapter, first)).toBe('completed')
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'push worker runs recovery-produced work without a notification (real SQL claim, public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          let ran = 0
          const action = defineAction()({
            name: 'recovered',
            handler: async () => {
              ran++
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { recovered: action },
            syncPattern: 'push',
            pullInterval: 200,
            recoverJobsOnStart: false,
            recoverJobsInterval: 100,
            logger: 'silent',
          })
          expect(await instance.adapter.start()).toBe(true)
          const dropped = dropAvailabilityHints(instance.adapter)
          // Fixture, seeded before the Client starts: its own discovery cannot claim the job
          // before the direct claim below. The creation hint is dropped.
          const jobId = (await instance.adapter.createJob({
            queue: action.name,
            groupKey: '@default',
            input: {},
            timeoutMs: action.expire,
            checksum: action.checksum,
            concurrencyLimit: 10,
            concurrencyStepLimit: 10,
            description: null,
          }))!
          // Direct Adapter claim is outside the Client coordinator: SQL-active, never executed.
          const claimed = await instance.adapter.fetch({ batch: 1 })
          expect(claimed.map((job) => job.id)).toEqual([jobId])
          // Fixture: hand the claim to another owner without liveness. Only the periodic
          // recovery of the discovery chain (recoverJobsInterval; recoverJobsOnStart is off)
          // can requeue it, and recovery sends no hint.
          await abandonTo(instance.adapter, jobId, 'gone-worker')
          expect(await client.start()).toBe(true)
          await eventually(
            async () => (await status(instance.adapter, jobId)) === 'completed',
            'periodic recovery requeues and the worker completes the same job',
          )
          expect(ran).toBe(1)
          expect(dropped()).toBe(1)
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )
    it(
      'push worker runs work requeued by startup recovery without a notification (real SQL claim, public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          let ran = 0
          const action = defineAction()({
            name: 'startup-recovered',
            handler: async () => {
              ran++
              return {}
            },
          })
          client = new Client({
            id: 'startup-recovery-worker',
            database: instance.adapter,
            actions: { 'startup-recovered': action },
            syncPattern: 'push',
            pullInterval: 60_000,
            recoverJobsOnStart: true,
            logger: 'silent',
          })
          expect(await instance.adapter.start()).toBe(true)
          const jobId = await instance.adapter.createJob({
            queue: action.name,
            groupKey: '@default',
            input: {},
            timeoutMs: 10_000,
            checksum: action.checksum,
            concurrencyLimit: 10,
            concurrencyStepLimit: 10,
            description: null,
          })
          // Same-owner SQL claim that never executes; startup recovery includes the own ID.
          expect((await instance.adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([
            jobId!,
          ])
          const dropped = dropAvailabilityHints(instance.adapter)
          expect(await client.start()).toBe(true)
          await eventually(
            async () => (await status(instance.adapter, jobId!)) === 'completed',
            'startup discovery runs the requeued job',
          )
          expect(ran).toBe(1)
          expect(dropped()).toBe(0)
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'push worker claims work after expiry frees SQL group capacity without a new hint (real SQL claim, public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          let ran = 0
          const action = defineAction()({
            name: 'expiry',
            groups: { concurrency: async () => 1 },
            handler: async () => {
              ran++
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { expiry: action },
            syncPattern: 'push',
            pullInterval: 200,
            recoverJobsOnStart: false,
            recoverJobsInterval: 0,
            logger: 'silent',
          })
          expect(await instance.adapter.start()).toBe(true)
          const dropped = dropAvailabilityHints(instance.adapter)
          // Fixture, seeded before the Client starts: its own discovery cannot claim the
          // blocker before the direct claim below. Only the blocker has the short timeout, so
          // a slow run of the waiting job cannot expire it before completion.
          const blocker = (await instance.adapter.createJob({
            queue: action.name,
            groupKey: '@default',
            input: {},
            timeoutMs: 500,
            checksum: action.checksum,
            concurrencyLimit: 1,
            concurrencyStepLimit: 10,
            description: null,
          }))!
          // Direct Adapter claim outside the coordinator holds the only group slot until expiry.
          const held = await instance.adapter.fetch({ batch: 1 })
          expect(held.map((job) => job.id)).toEqual([blocker])
          expect(await client.start()).toBe(true)
          const waiting = await client.runAction('expiry', {})
          await eventually(
            async () => (await status(instance.adapter, waiting)) === 'completed',
            'periodic safety claims after expiry',
          )
          // Claimed only after the blocker's expiry freed the slot. Both times come from
          // the database clock.
          const expiresAt = (await instance.adapter.getJobById(blocker))?.expiresAt
          const startedAt = (await instance.adapter.getJobById(waiting))?.startedAt
          expect(startedAt!.getTime()).toBeGreaterThanOrEqual(expiresAt!.getTime())
          expect(ran).toBe(1)
          expect(dropped()).toBe(2)
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'serves startup, hints, periodic ticks and manual calls through one chain in FIFO order (held)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const fetch = holdFetch(instance.adapter)
        try {
          const action = defineAction()({ name: 'mixed', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { mixed: action },
            syncPattern: 'hybrid',
            pullInterval: 10,
            batchSize: 3,
            recoverJobsOnStart: false,
            recoverJobsInterval: 0,
            logger: 'silent',
          })
          expect(await client.start()).toBe(true)
          await eventually(() => fetch.held === 1, 'startup pass is held')
          for (let i = 0; i < 5; i++) instance.adapter.emit('job-available', { jobId: `hint-${i}` })
          await Bun.sleep(60) // several periodic ticks elapse while the chain is held
          const first = client.fetch({ batchSize: 7 })
          const second = client.fetch({ batchSize: 9 })
          await Bun.sleep(20)
          expect(fetch.batches).toEqual([3])
          // One merged automatic marker (hint + periodic => B), then the manual calls in order.
          for (const expected of [
            [3, 3],
            [3, 3, 7],
            [3, 3, 7, 9],
          ]) {
            fetch.releaseNext()
            await eventually(
              () => fetch.batches.length === expected.length,
              `next call ${expected}`,
            )
            expect(fetch.batches).toEqual(expected)
          }
          fetch.releaseAll()
          expect(await first).toEqual([])
          expect(await second).toEqual([])
          expect(fetch.maxActive).toBe(1)
        } finally {
          fetch.releaseAll()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    for (const [hints, followUp] of [
      [3, 3],
      [6, 4],
    ] as const) {
      it(
        `coalesces ${hints} hints into one follow-up of one job per hint, capped at B (held)`,
        async () => {
          const instance = await factory.create()
          let client: Client<any, any> | null = null
          const fetch = holdFetch(instance.adapter)
          try {
            const action = defineAction()({ name: 'hinted', handler: async () => ({}) })
            client = new Client({
              database: instance.adapter,
              actions: { hinted: action },
              syncPattern: 'push',
              pullInterval: 60_000,
              batchSize: 4,
              recoverJobsOnStart: false,
              logger: 'silent',
            })
            expect(await client.start()).toBe(true)
            await eventually(() => fetch.held === 1, 'startup pass is held')
            for (let i = 0; i < hints; i++) {
              instance.adapter.emit('job-available', { jobId: `hint-${i}` })
            }
            fetch.releaseNext()
            await eventually(() => fetch.batches.length === 2, 'one follow-up')
            fetch.releaseAll()
            await Bun.sleep(600)
            // Both claims return empty (not full). The empty hinted claim is retried after
            // 10–50 ms and once more after 50–250 ms (for example the claim lock was not
            // available in time); a third empty claim in a row ends it.
            expect(fetch.batches).toEqual([4, followUp, followUp, followUp])
            expect(fetch.maxActive).toBe(1)
          } finally {
            fetch.releaseAll()
            await closeInstance(client, instance)
          }
        },
        TEST_MS,
      )
    }

    it(
      'does not follow up a short claim that returned jobs; their settlement looks again (held)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const fetch = holdFetch(instance.adapter)
        const finish = Promise.withResolvers<void>()
        try {
          const action = defineAction()({
            name: 'hinted',
            handler: async () => {
              await finish.promise
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { hinted: action },
            syncPattern: 'push',
            pullInterval: 60_000,
            batchSize: 4,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          expect(await client.start()).toBe(true)
          await eventually(() => fetch.held === 1, 'startup pass is held')
          for (let i = 0; i < 3; i++) {
            instance.adapter.emit('job-available', { jobId: `hint-${i}` })
          }
          fetch.releaseNext()
          await eventually(() => fetch.held === 1, 'the claim for three hints is held')
          // One claimable job for three hints, created without a hint of its own.
          const dropped = dropAvailabilityHints(instance.adapter)
          const jobId = await client.runAction('hinted', {})
          expect(dropped()).toBe(1)
          fetch.releaseNext()
          await eventually(
            async () => (await status(instance.adapter, jobId)) === 'active',
            'the short claim takes the job',
          )
          await eventually(() => fetch.active === 0, 'the short claim settles')
          await Bun.sleep(300)
          // Claims run one at a time (claim lock), so the short claim saw every claimable job:
          // no follow-up (it came after 10–50 ms before the claim lock).
          expect(fetch.batches).toEqual([4, 3])
          // The claim left demand uncovered: its job's settlement looks again.
          finish.resolve()
          await eventually(() => fetch.batches.length === 3, 'the settlement wakes discovery')
          expect(fetch.batches).toEqual([4, 3, 4])
        } finally {
          finish.resolve()
          fetch.releaseAll()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'does not retry an empty claim for a lone hint, and stop cancels a pending retry (held)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const fetch = holdFetch(instance.adapter)
        try {
          const action = defineAction()({ name: 'hinted', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { hinted: action },
            syncPattern: 'push',
            pullInterval: 60_000,
            batchSize: 4,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          expect(await client.start()).toBe(true)
          await eventually(() => fetch.held === 1, 'startup pass is held')
          fetch.releaseNext()
          await eventually(() => fetch.active === 0, 'startup pass settles')
          // A lone hint whose job is gone (for example a peer claimed it): no retry.
          instance.adapter.emit('job-available', { jobId: 'lone' })
          await eventually(() => fetch.held === 1, 'the hinted claim is held')
          fetch.releaseNext()
          await eventually(() => fetch.active === 0, 'the hinted claim settles')
          await Bun.sleep(150)
          expect(fetch.batches).toEqual([4, 1])
          // One hint, then two merged hints: the claim for the two returns nothing and
          // schedules one retry; stop cancels it before it runs.
          instance.adapter.emit('job-available', { jobId: 'a' })
          await eventually(() => fetch.held === 1, 'the claim for one hint is held')
          instance.adapter.emit('job-available', { jobId: 'b' })
          instance.adapter.emit('job-available', { jobId: 'c' })
          fetch.releaseNext()
          await eventually(() => fetch.held === 1, 'the claim for two hints is held')
          fetch.releaseNext()
          await eventually(() => fetch.active === 0, 'the claim for two hints settles')
          const stopping = client.stop()
          await Bun.sleep(150)
          expect(fetch.batches).toEqual([4, 1, 1, 2])
          fetch.releaseAll()
          expect(await stopping).toBe(true)
        } finally {
          fetch.releaseAll()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'a new hint allows the empty-claim retries again after a burst used them up (held)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const fetch = holdFetch(instance.adapter)
        // One hint whose claim is held, then two more hints merged behind it; every claim is
        // released in turn and returns nothing (the hinted jobs do not exist).
        const burst = async (ids: [string, string, string], claims: number) => {
          instance.adapter.emit('job-available', { jobId: ids[0] })
          await eventually(() => fetch.held === 1, 'the claim for one hint is held')
          instance.adapter.emit('job-available', { jobId: ids[1] })
          instance.adapter.emit('job-available', { jobId: ids[2] })
          for (let i = 0; i < claims; i++) {
            await eventually(() => fetch.held === 1, `claim ${i + 1} is held`)
            fetch.releaseNext()
          }
          await eventually(() => fetch.active === 0, 'the burst settles')
          await Bun.sleep(400)
        }
        try {
          const action = defineAction()({ name: 'hinted', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { hinted: action },
            syncPattern: 'push',
            pullInterval: 60_000,
            batchSize: 4,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          expect(await client.start()).toBe(true)
          await eventually(() => fetch.held === 1, 'startup pass is held')
          fetch.releaseNext()
          await eventually(() => fetch.active === 0, 'startup pass settles')
          // The claim for two hints is empty: two retries, the third empty claim ends it.
          await burst(['a', 'b', 'c'], 4)
          expect(fetch.batches).toEqual([4, 1, 2, 2, 2])
          // A later burst gets its own retries.
          await burst(['d', 'e', 'f'], 4)
          expect(fetch.batches).toEqual([4, 1, 2, 2, 2, 1, 2, 2, 2])
        } finally {
          fetch.releaseAll()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'follows a full automatic claim with another one until a claim is not full (public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          let ran = 0
          const action = defineAction()({
            name: 'backlog-drain',
            handler: async () => {
              ran++
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { 'backlog-drain': action },
            syncPattern: 'push',
            // No periodic tick and no hint during the test: only follow-ups drain the backlog.
            pullInterval: 60_000,
            batchSize: 2,
            recoverJobsOnStart: false,
            recoverJobsInterval: 0,
            logger: 'silent',
          })
          expect(await instance.adapter.start()).toBe(true)
          const ids: string[] = []
          for (let i = 0; i < 5; i++) {
            ids.push(
              (await instance.adapter.createJob({
                queue: action.name,
                groupKey: '@default',
                input: {},
                timeoutMs: 10_000,
                checksum: action.checksum,
                concurrencyLimit: 10,
                concurrencyStepLimit: 10,
                description: null,
              }))!,
            )
          }
          const batches: number[] = []
          const claimed: number[] = []
          const real = instance.adapter.fetch.bind(instance.adapter)
          instance.adapter.fetch = async (options) => {
            batches.push(options.batch)
            const jobs = await real(options)
            claimed.push(jobs.length)
            return jobs
          }
          expect(await client.start()).toBe(true)
          await eventually(
            async () => count(await statuses(instance.adapter, ids), 'completed') === 5,
            'the backlog drains without a periodic tick',
          )
          await Bun.sleep(100)
          expect(ran).toBe(5)
          // Each full claim is followed by another one within the room left under B; the
          // first claim that returns less than its batch ends the follow-ups. After it, the
          // settlement of a job from an uncovered claim may look once more (it can free a
          // SQL group slot); with the backlog drained, such a claim finds nothing.
          expect(batches.every((batch) => batch >= 1 && batch <= 2)).toBe(true)
          const short = claimed.findIndex((n, i) => n < batches[i]!)
          expect(short).toBeGreaterThan(0)
          expect(claimed.slice(0, short)).toEqual(batches.slice(0, short))
          const after = claimed.slice(short + 1)
          expect(after.every((n) => n === 0)).toBe(true)
          expect(after.length).toBeLessThanOrEqual(5)
          expect(claimed.reduce((sum, n) => sum + n, 0)).toBe(5)
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'does not follow a one-job claim for a lone hint with an empty claim (public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          const action = defineAction()({ name: 'lone', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { lone: action },
            syncPattern: 'push',
            pullInterval: 60_000,
            batchSize: 4,
            recoverJobsOnStart: false,
            recoverJobsInterval: 0,
            logger: 'silent',
          })
          const batches: number[] = []
          const claimed: number[] = []
          const real = instance.adapter.fetch.bind(instance.adapter)
          instance.adapter.fetch = async (options) => {
            batches.push(options.batch)
            const jobs = await real(options)
            claimed.push(jobs.length)
            return jobs
          }
          expect(await client.start()).toBe(true)
          await eventually(() => claimed.length === 1, 'the startup pass settles')
          const jobId = await client.runAction('lone', {})
          await eventually(
            async () => (await status(instance.adapter, jobId)) === 'completed',
            'the hinted job completes',
          )
          await Bun.sleep(100)
          // Startup (empty), then one claim of one job for the one hint, and nothing else.
          expect(batches).toEqual([4, 1])
          expect(claimed).toEqual([0, 1])
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    for (const batchSize of [10, 1]) {
      it(
        `claims a burst of hinted jobs without waiting for a periodic tick (B ${batchSize}, public-only)`,
        async () => {
          const instance = await factory.create()
          let client: Client<any, any> | null = null
          try {
            let ran = 0
            const action = defineAction()({
              name: 'burst',
              handler: async () => {
                ran++
                return {}
              },
            })
            client = new Client({
              database: instance.adapter,
              actions: { burst: action },
              syncPattern: 'hybrid',
              pullInterval: 60_000,
              batchSize,
              recoverJobsOnStart: false,
              recoverJobsInterval: 0,
              logger: 'silent',
            })
            expect(await client.start()).toBe(true)
            await Bun.sleep(100) // the startup pass has settled
            const ids = await Promise.all(
              Array.from({ length: 40 }, () => client!.runAction('burst', {})),
            )
            await eventually(
              async () => count(await statuses(instance.adapter, ids), 'completed') === 40,
              'the whole burst completes',
            )
            expect(ran).toBe(40)
          } finally {
            await closeInstance(client, instance)
          }
        },
        TEST_MS,
      )
    }

    for (const [pullInterval, interval] of [
      [0, 5_000],
      [-3, 5_000],
      [2.9, 2],
      [2_147_483_648, 2_147_483_647],
    ] as const) {
      it.serial(
        `normalizes worker cadence ${pullInterval} to ${interval} with one timer (observational)`,
        async () => {
          const instance = await factory.create()
          let client: Client<any, any> | null = null
          const timers = observeTimers()
          try {
            const action = defineAction()({ name: 'cadence', handler: async () => ({}) })
            client = new Client({
              database: instance.adapter,
              actions: { cadence: action },
              syncPattern: 'hybrid',
              pullInterval,
              heartbeatInterval: 123_456,
              recoverJobsOnStart: false,
              logger: 'silent',
            })
            expect(await client.start()).toBe(true)
            await Bun.sleep(20)
            timers.restore()
            expect(client.getConfig().pullInterval).toBe(pullInterval)
            expect(timers.delays).toContain(interval)
            // Every case changes the value, so the raw delay never reaches a timer.
            expect(timers.delays).not.toContain(pullInterval)
            // One worker timer; no parallel pull and safety loops.
            if (interval >= 5_000)
              expect(timers.delays.filter((d) => d === interval)).toHaveLength(1)
          } finally {
            timers.restore()
            await closeInstance(client, instance)
          }
        },
        TEST_MS,
      )
    }

    for (const [batchSize, batch] of [
      [0, 10],
      [-1, 10],
      [2.9, 2],
      [1e20, Number.MAX_SAFE_INTEGER],
    ] as const) {
      it(
        `normalizes the automatic batch ${batchSize} to ${batch} (held)`,
        async () => {
          const instance = await factory.create()
          let client: Client<any, any> | null = null
          const fetch = holdFetch(instance.adapter)
          try {
            const action = defineAction()({ name: 'batch', handler: async () => ({}) })
            client = new Client({
              database: instance.adapter,
              actions: { batch: action },
              syncPattern: 'pull',
              pullInterval: 60_000,
              batchSize,
              recoverJobsOnStart: false,
              logger: 'silent',
            })
            expect(await client.start()).toBe(true)
            await eventually(() => fetch.batches.length === 1, 'startup pass')
            expect(fetch.batches).toEqual([batch])
            expect(client.getConfig().batchSize).toBe(batchSize)
          } finally {
            fetch.releaseAll()
            await closeInstance(client, instance)
          }
        },
        TEST_MS,
      )
    }
    it(
      'keeps automatic claims within B across claimed, queued and running local work (public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const gates: Array<PromiseWithResolvers<void>> = []
        try {
          const action = defineAction()({
            name: 'ceiling',
            handler: async () => {
              const gate = Promise.withResolvers<void>()
              gates.push(gate)
              await gate.promise
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { ceiling: action },
            syncPattern: 'pull',
            pullInterval: 20,
            batchSize: 2,
            actionConcurrencyLimit: 1,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          expect(await client.start()).toBe(true)
          const ids: string[] = []
          for (let i = 0; i < 5; i++) ids.push(await client.runAction('ceiling', {}))
          await eventually(
            async () => count(await statuses(instance.adapter, ids), 'active') === 2,
            'B claims',
          )
          await Bun.sleep(150) // many periodic ticks: one running + one locally queued fill B
          expect(count(await statuses(instance.adapter, ids), 'active')).toBe(2)
          expect(gates).toHaveLength(1)
          for (let done = 1; done <= 5; done++) {
            await eventually(() => gates.length >= done, `handler ${done} starts`)
            gates[done - 1]!.resolve()
            await eventually(
              async () => count(await statuses(instance.adapter, ids), 'completed') === done,
              `job ${done} completes`,
            )
            expect(count(await statuses(instance.adapter, ids), 'active')).toBeLessThanOrEqual(2)
          }
        } finally {
          for (const gate of gates) gate.resolve()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'counts finalization and a lingering timed-out handler until actual settlement (held)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const lingering = Promise.withResolvers<void>()
        const complete = holdMethod(instance.adapter, 'completeJob')
        try {
          let started = 0
          const slow = defineAction()({
            name: 'slow',
            expire: 100,
            // Ignores abort: its raw promise outlives the timeout race and failure write.
            handler: async () => {
              started++
              await lingering.promise
              return {}
            },
          })
          const quick = defineAction()({
            name: 'quick',
            handler: async () => {
              started++
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { slow, quick },
            syncPattern: 'pull',
            pullInterval: 20,
            batchSize: 1,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          expect(await client.start()).toBe(true)
          const timedOut = await client.runAction('slow', {})
          await eventually(
            async () => (await status(instance.adapter, timedOut)) === 'failed',
            'timeout failure is written',
          )
          const next = await client.runAction('quick', {})
          await Bun.sleep(150)
          expect(await status(instance.adapter, next)).toBe('created')
          lingering.resolve()
          // The quick handler returns, then its completion write is held: still outstanding.
          await eventually(
            () => started === 2 && complete.entered === 1,
            'quick finalization is held',
          )
          const third = await client.runAction('quick', {})
          await Bun.sleep(150)
          expect(await status(instance.adapter, third)).toBe('created')
          complete.release()
          await eventually(
            async () =>
              (await statuses(instance.adapter, [next, third])).every((s) => s === 'completed'),
            'released finalization frees room',
          )
        } finally {
          lingering.resolve()
          complete.release()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'lets manual batches exceed B and pauses automatic claims until enough work settles (public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const gates: Array<PromiseWithResolvers<void>> = []
        try {
          const action = defineAction()({
            name: 'manual',
            handler: async () => {
              const gate = Promise.withResolvers<void>()
              gates.push(gate)
              await gate.promise
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { manual: action },
            syncPattern: 'pull',
            pullInterval: 20,
            batchSize: 1,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          expect(await instance.adapter.start()).toBe(true)
          const ids: string[] = []
          for (let i = 0; i < 3; i++) {
            ids.push(
              (await instance.adapter.createJob({
                queue: action.name,
                groupKey: `g${i}`,
                input: {},
                timeoutMs: 10_000,
                checksum: action.checksum,
                concurrencyLimit: 10,
                concurrencyStepLimit: 10,
                description: null,
              }))!,
            )
          }
          // FIFO: the startup pass claims B=1, then this manual call claims the other two.
          const claimed = await client.fetch({ batchSize: 3 })
          expect(claimed).toHaveLength(2)
          await eventually(() => gates.length === 3, 'three handlers run')
          const later = await client.runAction('manual', {})
          await Bun.sleep(150) // periodic ticks while 3 > B outstanding
          expect(await status(instance.adapter, later)).toBe('created')
          gates[0]!.resolve()
          gates[1]!.resolve()
          await eventually(
            async () => count(await statuses(instance.adapter, ids), 'completed') === 2,
            'two settle',
          )
          await Bun.sleep(150)
          expect(await status(instance.adapter, later)).toBe('created')
          gates[2]!.resolve()
          await eventually(() => gates.length === 4, 'automatic claiming resumes')
          gates[3]!.resolve()
          await eventually(
            async () => (await status(instance.adapter, later)) === 'completed',
            'later completes',
          )
        } finally {
          for (const gate of gates) gate.resolve()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'counts an unknown-action failure write as outstanding local work (held)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const fail = holdMethod(instance.adapter, 'failJob')
        try {
          const known = defineAction()({ name: 'known', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { known },
            syncPattern: 'pull',
            pullInterval: 20,
            batchSize: 1,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          expect(await instance.adapter.start()).toBe(true)
          const ghost = await instance.adapter.createJob({
            queue: 'ghost',
            groupKey: '@default',
            input: {},
            timeoutMs: 10_000,
            checksum: 'ghost',
            concurrencyLimit: 10,
            concurrencyStepLimit: 10,
            description: null,
          })
          expect(await client.start()).toBe(true)
          await eventually(() => fail.entered === 1, 'unknown-action failure write is held')
          const next = await client.runAction('known', {})
          await Bun.sleep(150)
          expect(await status(instance.adapter, next)).toBe('created')
          fail.release()
          await eventually(
            async () => (await status(instance.adapter, next)) === 'completed',
            'room frees',
          )
          expect(await status(instance.adapter, ghost!)).toBe('failed')
        } finally {
          fail.release()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )
    it(
      'logs a background claim failure once, cools down all triggers, then claims afresh (fault-injected)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          const logs = captureLogs()
          const action = defineAction()({ name: 'cooldown', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { cooldown: action },
            syncPattern: 'hybrid',
            pullInterval: 300,
            batchSize: 2,
            recoverJobsOnStart: false,
            recoverJobsInterval: 0,
            logger: logs.logger,
          })
          const injected = serializationFailure()
          const calls = failFetch(instance.adapter, 1, injected)
          expect(await client.start()).toBe(true)
          await eventually(() => calls.length === 1, 'startup claim fails')
          const failedAt = calls[0]!
          // Hints and a manual call during cooldown wait; they are not rejected.
          for (let i = 0; i < 3; i++) instance.adapter.emit('job-available', { jobId: `hint-${i}` })
          const jobId = await client.runAction('cooldown', {})
          let manualAt = 0
          const manual = client.fetch({ batchSize: 1 }).then((jobs) => {
            manualAt = performance.now()
            return jobs
          })
          await Bun.sleep(150)
          expect(calls).toHaveLength(1)
          await manual
          expect(calls[1]! - failedAt).toBeGreaterThanOrEqual(290)
          expect(manualAt - failedAt).toBeGreaterThanOrEqual(290)
          await eventually(
            async () => (await status(instance.adapter, jobId)) === 'completed',
            'progress after cooldown',
          )
          const failures = logs.discovery()
          expect(failures).toHaveLength(1)
          expect(failures[0]!['stage']).toBe('claim')
          expect(failures[0]!['triggers']).toEqual(['startup'])
          expect(failures[0]!['error']['code']).toBe('40001')
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'rejects a failed manual call without replay or autonomous retry in disabled mode (fault-injected)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          const logs = captureLogs()
          const action = defineAction()({ name: 'disabled', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { disabled: action },
            syncPattern: false,
            pullInterval: 200,
            recoverJobsOnStart: false,
            recoverJobsInterval: 0,
            logger: logs.logger,
          })
          const injected = serializationFailure()
          const calls = failFetch(instance.adapter, 1, injected)
          await expect(client.fetch()).rejects.toBe(injected)
          await Bun.sleep(250)
          expect(calls).toHaveLength(1)
          expect(logs.discovery()).toHaveLength(0)
          const jobId = await client.runAction('disabled', {})
          expect((await client.fetch()).map((job) => job.id)).toEqual([jobId])
          expect(calls).toHaveLength(2)
          // The next manual call after a fresh failure waits one cooldown before its claim.
          const again = failFetch(instance.adapter, 1, injected)
          await expect(client.fetch()).rejects.toBe(injected)
          await client.fetch()
          expect(again).toHaveLength(2)
          expect(again[1]! - again[0]!).toBeGreaterThanOrEqual(190)
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'skips the claim after a background recovery failure, then claims without waiting for a recovery success (fault-injected)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          const logs = captureLogs()
          const action = defineAction()({ name: 'recovery-fail', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { 'recovery-fail': action },
            syncPattern: 'pull',
            pullInterval: 100,
            recoverJobsOnStart: false,
            recoverJobsInterval: 60_000,
            logger: logs.logger,
          })
          const realRecover = instance.adapter.recoverJobs.bind(instance.adapter)
          let recoveries = 0
          instance.adapter.recoverJobs = async (options) => {
            recoveries++
            if (recoveries === 1) throw new Error('injected recovery failure')
            return realRecover(options)
          }
          const calls = failFetch(instance.adapter, 0, new Error('unused'))
          const observedFetch = instance.adapter.fetch.bind(instance.adapter)
          const firstClaim: { recoveries: number | null } = { recoveries: null }
          instance.adapter.fetch = async (options) => {
            firstClaim.recoveries ??= recoveries
            return observedFetch(options)
          }
          expect(await client.start()).toBe(true)
          await eventually(() => recoveries === 1, 'unanchored first turn recovers')
          await Bun.sleep(50)
          expect(calls).toHaveLength(0)
          // After the cooldown a later turn claims; the failed attempt anchors the interval,
          // so no recovery runs before it (recovery no longer gates claiming).
          await eventually(() => calls.length >= 1, 'a later turn claims')
          expect(firstClaim.recoveries).toBe(1)
          await Bun.sleep(250)
          expect(calls.length).toBeGreaterThan(1)
          expect(recoveries).toBe(1)
          const failures = logs.discovery()
          expect(failures).toHaveLength(1)
          expect(failures[0]!['stage']).toBe('recovery')
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )
    it(
      'stop rejects queued manual calls, clears automatic demand and never resurrects timers (held)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const fetch = holdFetch(instance.adapter)
        try {
          const action = defineAction()({ name: 'stop-queued', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { 'stop-queued': action },
            syncPattern: 'hybrid',
            pullInterval: 10,
            recoverJobsOnStart: false,
            recoverJobsInterval: 0,
            logger: 'silent',
          })
          expect(await client.start()).toBe(true)
          await eventually(() => fetch.held === 1, 'startup pass is held')
          instance.adapter.emit('job-available', { jobId: 'hint' })
          const queued = client.fetch({ batchSize: 2 })
          const outcome = queued.then(
            () => 'resolved',
            (error: Error) => error.message,
          )
          await Bun.sleep(30)
          const stopped = client.stop()
          expect(await outcome).toBe('Lifecycle is not accepting work')
          fetch.releaseAll()
          expect(await stopped).toBe(true)
          await Bun.sleep(100)
          expect(fetch.batches).toHaveLength(1)
        } finally {
          fetch.releaseAll()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'stop after admitted recovery issues no new claim and rejects the admitted manual call (held)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const gate = holdMethod(instance.adapter, 'recoverJobs')
        const fetch = holdFetch(instance.adapter)
        fetch.releaseAll()
        try {
          const action = defineAction()({ name: 'stop-recovery', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { 'stop-recovery': action },
            syncPattern: false,
            recoverJobsOnStart: false,
            recoverJobsInterval: 1_000,
            logger: 'silent',
          })
          await client.runAction('stop-recovery', {})
          const admitted = client.fetch().then(
            () => 'resolved',
            (error: Error) => error.message,
          )
          await eventually(() => gate.entered === 1, 'admitted recovery is held')
          const stopped = client.stop()
          gate.release()
          expect(await admitted).toBe('Lifecycle is not accepting work')
          expect(await stopped).toBe(true)
          expect(fetch.batches).toHaveLength(0)
        } finally {
          gate.release()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'an automatic claim issued before stop returns without starting a handler (held after SQL)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const release = Promise.withResolvers<void>()
        try {
          let started = 0
          const action = defineAction()({
            name: 'stop-claim',
            handler: async () => {
              started++
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { 'stop-claim': action },
            syncPattern: 'pull',
            pullInterval: 60_000,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          expect(await instance.adapter.start()).toBe(true)
          const id = await instance.adapter.createJob({
            queue: action.name,
            groupKey: '@default',
            input: {},
            timeoutMs: 10_000,
            checksum: action.checksum,
            concurrencyLimit: 10,
            concurrencyStepLimit: 10,
            description: null,
          })
          const real = instance.adapter.fetch.bind(instance.adapter)
          const claimed = Promise.withResolvers<string[]>()
          instance.adapter.fetch = async (options) => {
            const jobs = await real(options)
            claimed.resolve(jobs.map((job) => job.id))
            await release.promise
            return jobs
          }
          expect(await client.start()).toBe(true)
          expect(await claimed.promise).toEqual([id!])
          const stopped = client.stop()
          release.resolve()
          expect(await stopped).toBe(true)
          expect(started).toBe(0)
        } finally {
          release.resolve()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'stop prevents a locally queued claimed job from starting after the gate (public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const release = Promise.withResolvers<void>()
        try {
          let started = 0
          const action = defineAction()({
            name: 'stop-local',
            handler: async () => {
              started++
              await release.promise
              return {}
            },
          })
          client = new Client({
            database: instance.adapter,
            actions: { 'stop-local': action },
            syncPattern: false,
            actionConcurrencyLimit: 1,
            recoverJobsOnStart: false,
            recoverJobsInterval: 0,
            logger: 'silent',
          })
          await client.runAction('stop-local', {})
          await client.runAction('stop-local', {})
          expect(await client.fetch({ batchSize: 2 })).toHaveLength(2)
          await eventually(() => started === 1, 'one runs, one is locally queued')
          const stopped = client.stop()
          release.resolve()
          expect(await stopped).toBe(true)
          await Bun.sleep(50)
          expect(started).toBe(1)
        } finally {
          release.resolve()
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )
    it(
      'omitted actions never claim or recover, and explicit fetch returns [] without Adapter.fetch (public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const fetch = holdFetch(instance.adapter)
        fetch.releaseAll()
        try {
          let recoveries = 0
          const recover = instance.adapter.recoverJobs.bind(instance.adapter)
          instance.adapter.recoverJobs = async (options) => {
            recoveries++
            return recover(options)
          }
          client = new Client({
            database: instance.adapter,
            syncPattern: 'hybrid',
            pullInterval: 10,
            logger: 'silent',
          })
          expect(await client.start()).toBe(true)
          instance.adapter.emit('job-available', { jobId: 'hint' })
          const waited = await client.waitForJob(crypto.randomUUID(), { timeout: 50 })
          expect(waited).toBeNull()
          expect(await client.fetch()).toEqual([])
          await Bun.sleep(50)
          expect(fetch.batches).toHaveLength(0)
          expect(recoveries).toBe(0)
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'actions:{} keeps worker behavior: startup discovery fails an unknown-action job (public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        try {
          client = new Client({
            database: instance.adapter,
            actions: {},
            syncPattern: 'push',
            pullInterval: 60_000,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          expect(await instance.adapter.start()).toBe(true)
          const ghost = await instance.adapter.createJob({
            queue: 'ghost',
            groupKey: '@default',
            input: {},
            timeoutMs: 10_000,
            checksum: 'ghost',
            concurrencyLimit: 10,
            concurrencyStepLimit: 10,
            description: null,
          })
          expect(await client.start()).toBe(true)
          await eventually(
            async () => (await status(instance.adapter, ghost!)) === 'failed',
            'unknown action fails',
          )
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )

    it(
      'syncPattern:false keeps startup recovery and explicit fetch without automatic claims (public-only)',
      async () => {
        const instance = await factory.create()
        let client: Client<any, any> | null = null
        const fetch = holdFetch(instance.adapter)
        fetch.releaseAll()
        try {
          let recoveries = 0
          const recover = instance.adapter.recoverJobs.bind(instance.adapter)
          instance.adapter.recoverJobs = async (options) => {
            recoveries++
            return recover(options)
          }
          const action = defineAction()({ name: 'manual-only', handler: async () => ({}) })
          client = new Client({
            database: instance.adapter,
            actions: { 'manual-only': action },
            syncPattern: false,
            pullInterval: 10,
            recoverJobsOnStart: true,
            recoverJobsInterval: 60_000,
            logger: 'silent',
          })
          const jobId = await client.runAction('manual-only', {})
          expect(recoveries).toBe(1)
          instance.adapter.emit('job-available', { jobId })
          const waiting = client.waitForJob(jobId, { timeout: 100 })
          await Bun.sleep(100)
          expect(fetch.batches).toHaveLength(0)
          expect(await waiting).toBeNull()
          expect((await client.fetch({ batchSize: 3 })).map((job) => job.id)).toEqual([jobId])
          expect(fetch.batches).toEqual([3])
          expect(recoveries).toBe(1)
        } finally {
          await closeInstance(client, instance)
        }
      },
      TEST_MS,
    )
  })
}

if (process.env['POSTGRES_TEST'] === 'true') {
  describe('Worker discovery across PostgreSQL workers', () => {
    it(
      'two push workers drain a backlog with no hints, each job once, within group limits (public-only)',
      async () => {
        const instance = await postgresFactory.create()
        const second = new PostgresAdapter({
          connection: instance.connectionUrl,
          migrateOnStart: true,
        })
        const clients: Client<any, any>[] = []
        try {
          const runs = new Map<string, number>()
          let active = 0
          let maxActive = 0
          const action = defineAction()({
            name: 'shared-backlog',
            groups: { groupKey: async () => 'shared', concurrency: async () => 2 },
            handler: async (ctx) => {
              runs.set(ctx.jobId, (runs.get(ctx.jobId) ?? 0) + 1)
              active++
              maxActive = Math.max(maxActive, active)
              await Bun.sleep(30)
              active--
              return {}
            },
          })
          for (const [id, adapter] of [
            ['worker-a', instance.adapter],
            ['worker-b', second],
          ] as const) {
            clients.push(
              new Client({
                id,
                database: adapter,
                actions: { 'shared-backlog': action },
                syncPattern: 'push',
                pullInterval: 50,
                batchSize: 3,
                recoverJobsOnStart: false,
                logger: 'silent',
              }),
            )
          }
          expect(await instance.adapter.start()).toBe(true)
          const ids: string[] = []
          for (let i = 0; i < 8; i++) {
            ids.push(
              (await instance.adapter.createJob({
                queue: action.name,
                groupKey: 'shared',
                input: {},
                timeoutMs: 10_000,
                checksum: action.checksum,
                concurrencyLimit: 2,
                concurrencyStepLimit: 10,
                description: null,
              }))!,
            )
          }
          for (const client of clients) expect(await client.start()).toBe(true)
          await eventually(
            async () => count(await statuses(instance.adapter, ids), 'completed') === ids.length,
            'both workers drain the backlog',
          )
          expect([...runs.values()].every((value) => value === 1)).toBe(true)
          expect(runs.size).toBe(ids.length)
          expect(maxActive).toBeLessThanOrEqual(2)
        } finally {
          for (const client of clients) await client.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      },
      TEST_MS,
    )
  })
}

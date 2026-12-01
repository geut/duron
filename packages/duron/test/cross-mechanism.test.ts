import { describe, expect, it } from 'bun:test'

import postgres from 'postgres'

import { defineAction } from '../src/action.js'
import type { Adapter } from '../src/adapters/adapter.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'

// Cross-mechanism acceptance for the integrated PostgreSQL reliability work (ticket 11).
// Each mechanism has its own owning suite; these cases run several of them at once.
// They pass on the integration tip they were written against: they are acceptance tests of
// merged behavior, not reproductions of an open bug.
//
// Control classes used below:
// - public-only: public Client/Adapter calls and public reads.
// - held: an instance-level pass-through wrapper that pauses before or after the real method.
// - fault-injected: notifications dropped at the adapter's `_notify` boundary, before transport.

const OBSERVE_MS = 10_000
const TEST_MS = 40_000

async function eventually(check: () => boolean | Promise<boolean>, message: string) {
  const end = performance.now() + OBSERVE_MS
  while (!(await check())) {
    if (performance.now() >= end) throw new Error(`Bounded observation exceeded: ${message}`)
    await Bun.sleep(5)
  }
}

// Resolves with the promise's value, or with `fallback` once `ms` elapse first.
async function within<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<F>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function status(adapter: Adapter, jobId: string) {
  return (await adapter.getJobById(jobId))?.status
}

// Fault-injected: drop the named notification events (all events when none are named).
function dropNotifications(adapter: Adapter, ...events: string[]) {
  const target = adapter as unknown as { _notify: (event: string, data: unknown) => Promise<void> }
  const notify = target._notify.bind(adapter)
  const dropped: Record<string, number> = {}
  target._notify = async (event, data) => {
    if (events.length && !events.includes(event)) return notify(event, data)
    dropped[event] = (dropped[event] ?? 0) + 1
  }
  return dropped
}

// Pass-through call counter on a public Adapter instance method.
function countCalls(adapter: Adapter, name: 'fetch' | 'recoverJobs') {
  const target = adapter as any
  const real = target[name].bind(adapter)
  let calls = 0
  target[name] = (...args: unknown[]) => {
    calls++
    return real(...args)
  }
  return () => calls
}

// Held: pass-through wrapper on the public Adapter.recoverJobs; every call after install
// waits for release before the real recovery runs.
function holdRecovery(adapter: Adapter) {
  const real = adapter.recoverJobs.bind(adapter)
  const gate = Promise.withResolvers<void>()
  let entered = 0
  adapter.recoverJobs = async (options) => {
    entered++
    await gate.promise
    return real(options)
  }
  return {
    get entered() {
      return entered
    },
    release: () => gate.resolve(),
  }
}

// Pass-through wrapper on the public Adapter.fetch that counts settled claims.
function countSettledClaims(adapter: Adapter) {
  const real = adapter.fetch.bind(adapter)
  let settled = 0
  adapter.fetch = async (options) => {
    try {
      return await real(options)
    } finally {
      settled++
    }
  }
  return () => settled
}

// Runs the body, then stops what it registered (in order) and drops the owned database only
// when every stop succeeded. The body's failure stays first; cleanup failures follow it.
async function withOwnedDatabase(
  instance: { deleteDb(): Promise<void> },
  body: (owned: Array<{ stop(): Promise<unknown> }>) => Promise<void>,
): Promise<void> {
  const owned: Array<{ stop(): Promise<unknown> }> = []
  const failures: unknown[] = []
  try {
    await body(owned)
  } catch (error) {
    failures.push(error)
  }
  let stopped = true
  for (const resource of owned) {
    try {
      await resource.stop()
    } catch (error) {
      stopped = false
      failures.push(error)
    }
  }
  if (stopped) await instance.deleteDb().catch((error: unknown) => failures.push(error))
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Test or cleanup failed')
}

const jobOptions = {
  queue: 'cross-direct',
  groupKey: 'cross-direct',
  input: { direct: true },
  timeoutMs: 30_000,
  checksum: 'cross-direct',
  concurrencyLimit: 1,
  concurrencyStepLimit: 1,
}

const factories: AdapterFactory[] = [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]

for (const factory of factories) {
  describe(`Cross-mechanism acceptance with ${factory.name}`, () => {
    it(
      'settles a wait through wait reconciliation while a held due recovery blocks worker discovery (held, fault-injected)',
      async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        const release = Promise.withResolvers<void>()
        await withOwnedDatabase(instance, async (owned) => {
          let recovery: ReturnType<typeof holdRecovery> | null = null
          try {
            let runs = 0
            const action = defineAction()({
              name: 'held',
              handler: async () => {
                runs++
                await release.promise
                return {}
              },
            })
            const client = new Client({
              database: adapter,
              actions: { held: action },
              syncPattern: 'push',
              pullInterval: 20,
              batchSize: 1,
              recoverJobsOnStart: true,
              recoverJobsInterval: 150,
              logger: 'silent',
            })
            owned.push(client)
            const dropped = dropNotifications(adapter, 'job-status-changed')
            // The fixture claim below bypasses the Client's discovery chain and its counter.
            const directClaim = adapter.fetch.bind(adapter)
            const discoveries = countCalls(adapter, 'fetch')
            expect(await client.start()).toBe(true)
            const heldId = await client.runAction('held', {})
            await eventually(() => runs === 1, 'the held handler occupies the only automatic slot')
            // The next periodic recovery comes due while the handler runs and is held there.
            // Worker discovery runs one chain at a time, so all discovery waits behind it.
            recovery = holdRecovery(adapter)
            const held = recovery
            await eventually(() => held.entered === 1, 'a due periodic recovery is held')
            let manualSettled = false
            const manual = client.fetch({ batchSize: 1 }).finally(() => {
              manualSettled = true
            })
            // Observed so an early body failure cannot leave it as an unhandled rejection.
            void manual.catch(() => undefined)
            const discoveriesBlocked = discoveries()

            const id = (await adapter.createJob(jobOptions))!
            expect((await directClaim({ batch: 1 })).map((job) => job.id)).toEqual([id])
            const initialRead = Promise.withResolvers<void>()
            const readStatus = adapter.getJobStatus.bind(adapter)
            adapter.getJobStatus = async (jobId) => {
              const result = await readStatus(jobId)
              initialRead.resolve()
              return result
            }
            const waiting = client.waitForJob(id, { timeout: 5_000 })
            expect(await within(initialRead.promise, 2_000, 'no initial read')).toBeUndefined()
            expect(await adapter.completeJob({ jobId: id, output: { saved: true } })).toBe(true)
            expect(await waiting).toEqual({
              id,
              actionName: 'cross-direct',
              groupKey: 'cross-direct',
              description: null,
              status: 'completed',
              input: { direct: true },
              output: { saved: true },
              error: null,
            })
            expect(dropped['job-status-changed']).toBeGreaterThan(0)

            // Worker discovery stayed blocked behind the held recovery the whole time.
            expect(manualSettled).toBe(false)
            expect(discoveries()).toBe(discoveriesBlocked)
            expect(held.entered).toBe(1)
            expect(runs).toBe(1)
            expect(await status(adapter, heldId)).toBe('active')

            held.release()
            await manual
            // The released recovery left this worker's own running job alone.
            expect(await status(adapter, heldId)).toBe('active')
            release.resolve()
            await eventually(
              async () => (await status(adapter, heldId)) === 'completed',
              'the held job completes after release',
            )
            expect(runs).toBe(1)
          } finally {
            recovery?.release()
            release.resolve()
          }
        })
      },
      TEST_MS,
    )

    it(
      'runs a job and settles runActionAndWait with every notification dropped (fault-injected)',
      async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        await withOwnedDatabase(instance, async (owned) => {
          let runs = 0
          const action = defineAction()({
            name: 'unhinted',
            handler: async () => {
              runs++
              return { ran: true }
            },
          })
          const client = new Client({
            id: 'cross-unhinted',
            database: adapter,
            actions: { unhinted: action },
            syncPattern: 'push',
            pullInterval: 20,
            recoverJobsOnStart: false,
            logger: 'silent',
          })
          owned.push(client)
          const settledClaims = countSettledClaims(adapter)
          expect(await client.start()).toBe(true)
          // The startup pass must not be the one that finds the job.
          await eventually(() => settledClaims() >= 1, 'the startup discovery pass settled')
          const dropped = dropNotifications(adapter)
          // Periodic worker discovery claims the job; wait reconciliation reads the result.
          const result = await client.runActionAndWait('unhinted', {}, { timeout: 5_000 })
          expect(result).toMatchObject({ status: 'completed', output: { ran: true } })
          expect(dropped['job-available']).toBe(1)
          expect(dropped['job-status-changed']).toBeGreaterThan(0)
          expect(runs).toBe(1)
        })
      },
      TEST_MS,
    )

    it(
      'stops within the phase budgets with a running handler, an in-flight wait read and a held prune pass (held)',
      async () => {
        const instance = await factory.create({ pruneArchive: { olderThan: '1d', intervalMs: 20 } })
        const adapter = instance.adapter as Adapter & {
          _acquirePruneLock: () => Promise<boolean>
          db: { $client: { closed?: boolean } }
        }
        const observer =
          factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
        const releaseHandler = Promise.withResolvers<void>()
        const releaseRead = Promise.withResolvers<void>()
        const releasePrune = Promise.withResolvers<void>()
        const readEntered = Promise.withResolvers<void>()
        const pruneEntered = Promise.withResolvers<void>()
        let stopping: Promise<boolean> | undefined
        await withOwnedDatabase(instance, async (owned) => {
          try {
            // Held after the real prune lock query settled; the pass then continues normally.
            const acquire = adapter._acquirePruneLock.bind(adapter)
            let lockCalls = 0
            adapter._acquirePruneLock = async () => {
              const acquired = await acquire()
              if (++lockCalls === 1) {
                pruneEntered.resolve()
                await releasePrune.promise
              }
              return acquired
            }
            let runs = 0
            const action = defineAction()({
              name: 'draining',
              handler: async () => {
                runs++
                await releaseHandler.promise
                return {}
              },
            })
            const client = new Client({
              id: 'cross-stop',
              database: adapter,
              actions: { draining: action },
              syncPattern: 'push',
              pullInterval: 20,
              batchSize: 1,
              recoverJobsOnStart: false,
              logger: 'silent',
            })
            owned.push(client)
            if (observer) owned.push({ stop: () => observer.end({ timeout: 5 }) })
            expect(await client.start()).toBe(true)
            await client.runAction('draining', {})
            await eventually(() => runs === 1, 'the handler is running')
            // Ceiling 1: this job stays unclaimed while the first handler runs.
            const queued = await client.runAction('draining', {})
            // Held before the real status read, so the wait has a read in flight.
            const readStatus = adapter.getJobStatus.bind(adapter)
            adapter.getJobStatus = async (jobId) => {
              readEntered.resolve()
              await releaseRead.promise
              return readStatus(jobId)
            }
            const waiting = client.waitForJob(crypto.randomUUID())
            expect(await within(readEntered.promise, 2_000, 'no read')).toBeUndefined()
            expect(await within(pruneEntered.promise, 2_000, 'no prune pass')).toBeUndefined()

            const started = performance.now()
            stopping = client.stop()
            void stopping.catch(() => undefined)
            // The waiter settles at stop; the read, handler and prune pass still drain.
            expect(await within(waiting, 1_000, 'pending')).toBeNull()
            expect(await within(stopping, 100, 'draining')).toBe('draining')
            releaseHandler.resolve()
            releaseRead.resolve()
            releasePrune.resolve()
            expect(await stopping).toBe(true)
            // An observation threshold inside one five-second phase budget, not a wall-clock SLA.
            expect(performance.now() - started).toBeLessThan(5_000)

            const lockCallsAtStop = lockCalls
            await Bun.sleep(100)
            // No handler started after stop, and the prune timer did not fire again.
            expect(runs).toBe(1)
            expect(lockCalls).toBe(lockCallsAtStop)
            if (observer) {
              const queuedRows =
                await observer`SELECT status FROM duron.jobs_active WHERE id = ${queued}`
              expect(queuedRows.map((row) => row['status'])).toEqual(['created'])
              const liveness =
                await observer`SELECT count(*)::int AS count FROM duron.clients WHERE client_id = 'cross-stop'`
              expect(liveness[0]!['count']).toBe(0)
              // This test's own contract: every session the adapter opened (query pool, LISTEN
              // pool and prune reservation) has left the database within a bounded 2s observation
              // after stop resolves. It cannot see a reconnect that opens and closes in between
              // samples, or one that starts after the last sample.
              const deadline = performance.now() + 2_000
              let sessions = -1
              while (sessions !== 0 && performance.now() < deadline) {
                const rows =
                  await observer`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`
                sessions = rows[0]!['count'] as number
                if (sessions !== 0) await Bun.sleep(20)
              }
              expect(sessions).toBe(0)
            } else {
              expect(adapter.db.$client.closed).toBe(true)
            }
          } finally {
            releaseHandler.resolve()
            releaseRead.resolve()
            releasePrune.resolve()
            await stopping?.catch(() => undefined)
          }
        })
      },
      TEST_MS,
    )
  })
}

const nativeSuite = process.env['POSTGRES_TEST'] === 'true' ? describe : describe.skip
nativeSuite('Cross-mechanism acceptance across PostgreSQL clients', () => {
  it(
    'a worker runs a producer job and the producer wait settles with every notification dropped (fault-injected)',
    async () => {
      const instance = await postgresFactory.create()
      const workerAdapter = new PostgresAdapter({ connection: instance.connectionUrl })
      await withOwnedDatabase(instance, async (owned) => {
        let runs = 0
        const action = defineAction()({
          name: 'remote',
          handler: async () => {
            runs++
            return { ran: true }
          },
        })
        // The producer has the action for runAction but never claims automatically.
        const producer = new Client({
          id: 'cross-producer',
          database: instance.adapter,
          actions: { remote: action },
          syncPattern: false,
          pullInterval: 20,
          recoverJobsOnStart: false,
          logger: 'silent',
        })
        const worker = new Client({
          id: 'cross-worker',
          database: workerAdapter,
          actions: { remote: action },
          syncPattern: 'push',
          pullInterval: 20,
          recoverJobsOnStart: false,
          logger: 'silent',
        })
        // Stopping a Client also stops the adapter it was given.
        owned.push(worker, producer)
        const settledClaims = countSettledClaims(workerAdapter)
        expect(await producer.start()).toBe(true)
        expect(await worker.start()).toBe(true)
        // The worker's startup pass must not be the one that finds the job.
        await eventually(() => settledClaims() >= 1, 'the worker startup discovery pass settled')
        const producerDropped = dropNotifications(instance.adapter)
        const workerDropped = dropNotifications(workerAdapter)
        const result = await producer.runActionAndWait('remote', {}, { timeout: 5_000 })
        expect(result).toMatchObject({ status: 'completed', output: { ran: true } })
        expect((await instance.adapter.getJobById(result.id))?.clientId).toBe('cross-worker')
        expect(producerDropped['job-available']).toBe(1)
        expect(workerDropped['job-status-changed']).toBeGreaterThan(0)
        expect(runs).toBe(1)
      })
    },
    TEST_MS,
  )
})

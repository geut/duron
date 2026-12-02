import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import postgres from 'postgres'
import { z } from 'zod/mini'

import { defineAction } from '../src/action.js'
import type { Adapter } from '../src/adapters/adapter.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import type { RecoverJobsOptions } from '../src/adapters/schemas.js'
import { Client } from '../src/client.js'
import { JOB_STATUS_ACTIVE, JOB_STATUS_COMPLETED, JOB_STATUS_CREATED } from '../src/constants.js'
import { recoverJobsForClient } from '../src/recovery-scope.js'

import { type AdapterFactory, postgresFactory } from './adapters.js'
import { expectToBeDefined } from './asserts.js'
import { getPostgresConnection } from './docker.js'

// ============================================================================
// recover
// ============================================================================
{
  // =============================================================================
  // Test Actions - must be defined identically in worker
  // =============================================================================

  const slowAction = defineAction()({
    name: 'slow-action',
    version: '1.0.0',
    input: z.object({
      delay: z.number(),
    }),
    output: z.object({
      result: z.string(),
    }),
    handler: async (ctx) => {
      await ctx.step('slow-step', async ({ signal }) => {
        // Slow step that can be interrupted
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(resolve, ctx.input.delay)
          signal.addEventListener('abort', () => {
            clearTimeout(timeout)
            reject(new Error('Aborted'))
          })
        })
        return { processed: true }
      })
      return { result: 'completed' }
    },
  })

  const quickAction = defineAction()({
    name: 'quick-action',
    version: '1.0.0',
    input: z.object({
      message: z.string(),
    }),
    output: z.object({
      result: z.string(),
    }),
    handler: async (ctx) => {
      return { result: `Processed: ${ctx.input.message}` }
    },
  })

  // =============================================================================
  // Worker Script Content
  // =============================================================================

  // Get the absolute path to the duron package src directory
  const duronSrcPath = import.meta.dir.replace('/test', '/src')

  /**
   * Creates a worker script that runs a Duron client to process jobs.
   * The worker will:
   * 1. Connect to the database
   * 2. Process jobs using the hybrid sync pattern
   * 3. Write a ready file to signal readiness
   * 4. Exit when killed
   */
  function createWorkerScript(
    connectionUrl: string,
    workerId: string,
    readyFilePath: string,
  ): string {
    return `
import { z } from 'zod/mini'
import { defineAction } from '${duronSrcPath}/action.js'
import { Client } from '${duronSrcPath}/client.js'
import { PostgresAdapter } from '${duronSrcPath}/adapters/postgres/postgres.js'

// Define the same actions as the host
const slowAction = defineAction()({
  name: 'slow-action',
  version: '1.0.0',
  input: z.object({
    delay: z.number(),
  }),
  output: z.object({
    result: z.string(),
  }),
  handler: async (ctx) => {
    await ctx.step('slow-step', async ({ signal }) => {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(resolve, ctx.input.delay)
        signal.addEventListener('abort', () => {
          clearTimeout(timeout)
          reject(new Error('Aborted'))
        })
      })
      return { processed: true }
    })
    return { result: 'completed' }
  },
})

const quickAction = defineAction()({
  name: 'quick-action',
  version: '1.0.0',
  input: z.object({
    message: z.string(),
  }),
  output: z.object({
    result: z.string(),
  }),
  handler: async (ctx) => {
    return { result: \`Processed: \${ctx.input.message}\` }
  },
})

// Create the worker client
const client = new Client({
  id: '${workerId}',
  database: new PostgresAdapter({
    connection: '${connectionUrl}',
    migrateOnStart: false,
  }),
  actions: {
    slowAction,
    quickAction,
  },
  syncPattern: 'hybrid',
  pullInterval: 100,
  batchSize: 10,
  recoverJobsOnStart: false,
  logger: 'error',
})

// Start the client
await client.start()

// Signal that worker is ready by creating a file
await Bun.write('${readyFilePath}', 'ready')

// Handle graceful shutdown (won't be called when force killed)
process.on('SIGTERM', async () => {
  await client.stop()
  process.exit(0)
})

// Keep the worker alive
await new Promise(() => {})
`
  }

  // =============================================================================
  // Helper to create a new adapter with its own connection
  // =============================================================================

  function createAdapter(connectionUrl: string) {
    return new PostgresAdapter({
      connection: connectionUrl,
      migrateOnStart: false,
    })
  }

  // =============================================================================
  // Test Suite
  // =============================================================================

  /**
   * Recover tests require a real database that supports multi-process access,
   * so we only test with PostgreSQL (not PGLite which is in-memory).
   */
  function runRecoverTests(adapterFactory: AdapterFactory) {
    describe(`Recover Tests with ${adapterFactory.name}`, () => {
      let connectionUrl: string
      let deleteDb: () => Promise<void>
      let workerProcess: import('bun').Subprocess | null = null
      const clientsToStop: Client<any, any>[] = []

      beforeEach(
        async () => {
          const adapterInstance = await adapterFactory.create({})
          connectionUrl = adapterInstance.connectionUrl
          deleteDb = adapterInstance.deleteDb

          // Create a temporary client just to run migrations
          const migrationClient = new Client({
            id: 'migration-client',
            database: adapterInstance.adapter,
            syncPattern: false,
            recoverJobsOnStart: false,
            logger: 'error',
          })
          await migrationClient.start()
          await migrationClient.stop()
        },
        {
          timeout: 60_000,
        },
      )

      afterEach(async () => {
        // Kill worker if still running
        if (workerProcess) {
          workerProcess.kill()
          workerProcess = null
        }

        // Stop all clients
        for (const client of clientsToStop) {
          try {
            await client.stop()
          } catch {
            // Ignore stop errors during cleanup
          }
        }
        clientsToStop.length = 0

        if (deleteDb) {
          await deleteDb()
        }
      })

      /**
       * Spawns a worker subprocess that processes jobs.
       * Returns a promise that resolves when the worker is ready.
       */
      async function spawnWorker(workerId: string): Promise<import('bun').Subprocess> {
        const timestamp = Date.now()
        const tempScriptPath = `/tmp/duron-worker-${workerId}-${timestamp}.ts`
        const readyFilePath = `/tmp/duron-worker-${workerId}-${timestamp}.ready`

        const scriptContent = createWorkerScript(connectionUrl, workerId, readyFilePath)

        // Write the worker script to a temp file
        await Bun.write(tempScriptPath, scriptContent)

        // Spawn the worker process
        const proc = Bun.spawn(['bun', 'run', tempScriptPath], {
          cwd: import.meta.dir.replace('/test', ''),
          stdout: 'inherit',
          stderr: 'inherit',
        })

        // Poll for the ready file
        const startTime = Date.now()
        const timeout = 10_000

        while (Date.now() - startTime < timeout) {
          const readyFile = Bun.file(readyFilePath)
          if (await readyFile.exists()) {
            // Cleanup ready file
            await Bun.$`rm -f ${readyFilePath}`.quiet()
            break
          }
          await new Promise((resolve) => setTimeout(resolve, 100))
        }

        if (Date.now() - startTime >= timeout) {
          proc.kill()
          throw new Error('Worker startup timeout')
        }

        // Schedule cleanup of temp script file
        setTimeout(async () => {
          try {
            await Bun.$`rm -f ${tempScriptPath}`.quiet()
          } catch {
            // Ignore cleanup errors
          }
        }, 5000)

        return proc
      }

      describe('Single Process Recovery', () => {
        it('should recover a job from the same client ID after restart', async () => {
          // 1. Create host client to create jobs
          const hostClient = new Client({
            id: 'host-client',
            database: createAdapter(connectionUrl),
            actions: { slowAction, quickAction },
            syncPattern: false,
            recoverJobsOnStart: false,
            logger: 'error',
          })
          clientsToStop.push(hostClient)
          await hostClient.start()

          // Create a job
          const jobId = await hostClient.runAction('slowAction', { delay: 30_000 })

          // 2. Create a processing client with the same ID that will fetch and start the job
          const processingClient = new Client({
            id: 'processing-client',
            database: createAdapter(connectionUrl),
            actions: { slowAction, quickAction },
            syncPattern: false,
            recoverJobsOnStart: false,
            logger: 'error',
          })
          clientsToStop.push(processingClient)
          await processingClient.start()

          // Fetch and start processing the job
          await processingClient.fetch({ batchSize: 10 })

          // Wait a bit for the job to start
          await new Promise((resolve) => setTimeout(resolve, 100))

          // Verify job is now active
          let job = await hostClient.getJobById(jobId)
          expectToBeDefined(job)
          expect(job.status).toBe(JOB_STATUS_ACTIVE)

          // 3. Simulate a crash by NOT calling stop() gracefully
          // The processing client still has the job active
          // In a real crash scenario, the process would die here

          // 4. Create a new recovery client with the SAME ID as processing client
          // This simulates the same process restarting
          const recoveryClient = new Client({
            id: 'processing-client', // Same ID as the "crashed" client
            database: createAdapter(connectionUrl),
            actions: { slowAction, quickAction },
            syncPattern: false,
            recoverJobsOnStart: true, // Enable recovery
            logger: 'error',
          })
          clientsToStop.push(recoveryClient)
          await recoveryClient.start()

          // 5. Verify job was recovered (status should be 'created' again)
          job = await recoveryClient.getJobById(jobId)
          expectToBeDefined(job)
          expect(job.status).toBe(JOB_STATUS_CREATED)
        })
      })

      describe('Multi-Process Recovery', () => {
        it(
          'should recover jobs from a crashed worker process',
          async () => {
            const workerId = `worker-${Date.now()}`
            const heartbeatTimeout = 1_000

            // 1. Create host client to create jobs
            const hostClient = new Client({
              id: 'host-client',
              database: createAdapter(connectionUrl),
              actions: { slowAction, quickAction },
              syncPattern: false,
              recoverJobsOnStart: false,
              logger: 'error',
            })
            clientsToStop.push(hostClient)
            await hostClient.start()

            // 2. Spawn a worker that will process jobs
            workerProcess = await spawnWorker(workerId)

            // 3. Create a slow job from the host
            const jobId = await hostClient.runAction('slowAction', { delay: 60_000 })

            // 4. Wait for the worker to pick up the job
            await new Promise((resolve) => setTimeout(resolve, 500))

            // Verify job is being processed
            let job = await hostClient.getJobById(jobId)
            expectToBeDefined(job)
            expect(job.status).toBe(JOB_STATUS_ACTIVE)

            // 5. Kill this owned worker and confirm actual process exit, not just signal delivery.
            const crashedWorker = workerProcess
            crashedWorker.kill(9)
            await crashedWorker.exited
            workerProcess = null

            // 6. A crash does not delete its still-fresh heartbeat. Wait for the
            // existing SQL staleness predicate instead of assuming 100ms is enough.
            const observer = postgres(connectionUrl, {
              max: 1,
              connect_timeout: 2,
              connection: { statement_timeout: 2_000 },
            })
            try {
              const deadline = performance.now() + 5_000
              while (true) {
                const [heartbeat] = await observer<{ stale: boolean }[]>`
                SELECT last_seen_at <= now() - (${heartbeatTimeout} * interval '1 millisecond') AS stale
                FROM duron.clients WHERE client_id = ${workerId}
              `
                expectToBeDefined(heartbeat)
                if (heartbeat.stale) break
                if (performance.now() >= deadline)
                  throw new Error('Worker heartbeat did not become stale within five seconds')
                await Bun.sleep(25)
              }
            } finally {
              await observer.end({ timeout: 5 })
            }

            // 7. Create a recovery client that will recover jobs from dead processes
            const recoveryClient = new Client({
              id: 'recovery-client',
              database: createAdapter(connectionUrl),
              actions: { slowAction, quickAction },
              syncPattern: false,
              recoverJobsOnStart: true,
              heartbeatInterval: 500,
              heartbeatTimeout,
              logger: 'error',
            })
            clientsToStop.push(recoveryClient)
            await recoveryClient.start()

            // 8. Verify job was recovered (status should be 'created' again)
            job = await recoveryClient.getJobById(jobId)
            expectToBeDefined(job)
            expect(job.status).toBe(JOB_STATUS_CREATED)
          },
          { timeout: 30_000 },
        )

        it(
          'should not recover jobs from a live worker process',
          async () => {
            const workerId = `worker-${Date.now()}`

            // 1. Create host client
            const hostClient = new Client({
              id: 'host-client',
              database: createAdapter(connectionUrl),
              actions: { slowAction, quickAction },
              syncPattern: false,
              recoverJobsOnStart: false,
              logger: 'error',
            })
            clientsToStop.push(hostClient)
            await hostClient.start()

            // 2. Spawn a worker that will process jobs
            workerProcess = await spawnWorker(workerId)

            // 3. Create a slow job from the host
            const jobId = await hostClient.runAction('slowAction', { delay: 60_000 })

            // 4. Wait for the worker to pick up the job
            await new Promise((resolve) => setTimeout(resolve, 500))

            // Verify job is being processed
            let job = await hostClient.getJobById(jobId)
            expectToBeDefined(job)
            expect(job.status).toBe(JOB_STATUS_ACTIVE)

            // 5. Create a recovery client - worker is still alive
            const recoveryClient = new Client({
              id: 'recovery-client',
              database: createAdapter(connectionUrl),
              actions: { slowAction, quickAction },
              syncPattern: false,
              recoverJobsOnStart: true,
              heartbeatInterval: 500,
              heartbeatTimeout: 1_000,
              logger: 'error',
            })
            clientsToStop.push(recoveryClient)
            await recoveryClient.start()

            // 6. Verify job was NOT recovered (worker is still alive and responding to pings)
            job = await recoveryClient.getJobById(jobId)
            expectToBeDefined(job)
            expect(job.status).toBe(JOB_STATUS_ACTIVE) // Still active, not recovered

            // Cleanup: kill the worker
            if (workerProcess) {
              workerProcess.kill()
              workerProcess = null
            }
          },
          { timeout: 30_000 },
        )

        it(
          'should recover and complete a job after worker crash',
          async () => {
            const workerId = `worker-${Date.now()}`

            // 1. Create host client
            const hostClient = new Client({
              id: 'host-client',
              database: createAdapter(connectionUrl),
              actions: { slowAction, quickAction },
              syncPattern: false,
              recoverJobsOnStart: false,
              logger: 'error',
            })
            clientsToStop.push(hostClient)
            await hostClient.start()

            // 2. Spawn a worker that will process jobs
            workerProcess = await spawnWorker(workerId)

            // 3. Create a quick job from the host
            const jobId = await hostClient.runAction('quickAction', { message: 'recover-me' })

            // 4. Create a slow job and wait for it to start
            const slowJobId = await hostClient.runAction('slowAction', { delay: 30_000 })

            await new Promise((resolve) => setTimeout(resolve, 300))

            // Verify slow job is being processed
            const activeJob = await hostClient.getJobById(slowJobId)
            expectToBeDefined(activeJob)
            expect(activeJob.status).toBe(JOB_STATUS_ACTIVE)

            // 5. Kill the worker
            workerProcess.kill(9)
            workerProcess = null

            await new Promise((resolve) => setTimeout(resolve, 100))

            // 6. Create a recovery client that will also process jobs
            const recoveryClient = new Client({
              id: 'recovery-client',
              database: createAdapter(connectionUrl),
              actions: { slowAction, quickAction },
              syncPattern: 'pull',
              pullInterval: 100,
              recoverJobsOnStart: true,
              heartbeatInterval: 500,
              heartbeatTimeout: 1_000,
              logger: 'error',
            })
            clientsToStop.push(recoveryClient)
            await recoveryClient.start()

            // 7. Wait for jobs to be recovered and processed
            await new Promise((resolve) => setTimeout(resolve, 2500))

            // 8. Verify quick job was completed
            const quickJob = await recoveryClient.getJobById(jobId)
            expectToBeDefined(quickJob)
            expect(quickJob.status).toBe(JOB_STATUS_COMPLETED)
            expect(quickJob.output).toEqual({ result: 'Processed: recover-me' })
          },
          { timeout: 30_000 },
        )
      })
    })
  }

  // Only run with PostgreSQL since PGLite doesn't support multi-process
  // oxlint-disable-next-line useLiteralKeys
  if (process.env['POSTGRES_TEST'] === 'true') {
    runRecoverTests(postgresFactory)
  }
}

// ============================================================================
// recover-own-jobs
// ============================================================================
{
  // Own-id recovery scope (adapter level). Recovery rescues owners whose liveness is missing
  // or stale and, unless told to skip it, this adapter's own id too, except the job ids its
  // Client holds locally (passed only through the internal `recoverJobsForClient`). An adapter
  // used by a Client skips its own id in direct calls. Controls: public Adapter calls and reads; setId to claim as another
  // owner (no liveness row); one fault-injected recovery transaction.

  const TEST_MS = 30_000
  const OWN = 'own-worker'
  const DEAD = 'dead-worker'
  const CHECKSUM = 'own-checksum'

  interface Store {
    /** A new adapter instance on the same database (a restarted process). */
    open: () => Adapter
    cleanup: () => Promise<void>
  }

  interface Engine {
    name: 'pglite' | 'postgres'
    store: () => Promise<Store>
  }

  const pglite: Engine = {
    name: 'pglite',
    store: async () => {
      const dir = await mkdtemp(join(tmpdir(), 'duron-own-recovery-'))
      return {
        open: () => new PGLiteAdapter({ connection: dir, migrateOnStart: true }),
        cleanup: () => rm(dir, { recursive: true, force: true }),
      }
    },
  }

  const postgresEngine: Engine = {
    name: 'postgres',
    store: async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      return {
        open: () => new PostgresAdapter({ connection: CONNECTION_URL, migrateOnStart: true }),
        cleanup: deleteDb,
      }
    },
  }

  const engines: Engine[] = [
    pglite,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresEngine] : []),
  ]

  let jobCounter = 0

  async function createJob(adapter: Adapter, timeoutMs = 60_000): Promise<string> {
    const index = ++jobCounter
    return (await adapter.createJob({
      queue: 'own-recovery',
      groupKey: `own-recovery-${index}-${crypto.randomUUID()}`,
      input: { index },
      timeoutMs,
      checksum: CHECKSUM,
      concurrencyLimit: 100,
      concurrencyStepLimit: 10,
    }))!
  }

  // Claim one new job as `owner`, then switch the adapter back to its own id.
  async function claimAs(adapter: Adapter, owner: string, timeoutMs = 60_000): Promise<string> {
    adapter.setId(owner)
    try {
      const jobId = await createJob(adapter, timeoutMs)
      expect((await adapter.fetch({ batch: 1 })).map((claimed) => claimed.id)).toEqual([jobId])
      return jobId
    } finally {
      adapter.setId(OWN)
    }
  }

  async function job(adapter: Adapter, jobId: string) {
    const value = await adapter.getJobById(jobId)
    return { status: value?.status, clientId: value?.clientId, startedAt: value?.startedAt }
  }

  // Fault-injected: the next recovery transaction rejects before it runs.
  function failNextTransaction(adapter: Adapter, error: Error): void {
    const db = (adapter as unknown as { db: { transaction: (...args: unknown[]) => unknown } }).db
    const guarded = db.transaction
    db.transaction = () => {
      db.transaction = guarded
      return Promise.reject(error)
    }
  }

  for (const engine of engines) {
    // Each test owns its store and adapters (tests in a file may run concurrently).
    async function withStore(test: (start: () => Promise<Adapter>) => Promise<void>) {
      const store = await engine.store()
      const adapters: Adapter[] = []
      try {
        await test(async () => {
          const adapter = store.open()
          adapter.setId(OWN)
          adapters.push(adapter)
          expect(await adapter.start()).toBe(true)
          return adapter
        })
      } finally {
        for (const adapter of adapters) await adapter.stop()
        await store.cleanup()
      }
    }

    describe(`Own-id recovery scope with ${engine.name}`, () => {
      it(
        'every recovery of an adapter without a Client requeues own running jobs and archives own expired jobs',
        () =>
          withStore(async (start) => {
            const adapter = await start()
            const running = await claimAs(adapter, OWN)
            const expired = await claimAs(adapter, OWN, 300)
            await Bun.sleep(400)

            expect(await adapter.recoverJobs({ checksums: [CHECKSUM] })).toBe(2)
            expect(await job(adapter, running)).toMatchObject({
              status: 'created',
              startedAt: null,
            })
            expect(await job(adapter, expired)).toMatchObject({ status: 'failed', clientId: OWN })

            // Not only the first call: claimed again and left active, it is rescued again.
            expect((await adapter.fetch({ batch: 1 })).map((value) => value.id)).toEqual([running])
            expect(await adapter.recoverJobs({ checksums: [CHECKSUM] })).toBe(1)
            expect(await job(adapter, running)).toMatchObject({
              status: 'created',
              startedAt: null,
            })
          }),
        TEST_MS,
      )

      it(
        'held own jobs stay untouched while other own jobs and owners without liveness are rescued',
        () =>
          withStore(async (start) => {
            const adapter = await start()
            const heldRunning = await claimAs(adapter, OWN)
            const heldExpired = await claimAs(adapter, OWN, 300)
            const ownRunning = await claimAs(adapter, OWN)
            const ownExpired = await claimAs(adapter, OWN, 300)
            const deadRunning = await claimAs(adapter, DEAD)
            const deadExpired = await claimAs(adapter, DEAD, 300)
            // A held id of another owner does not protect that owner's job.
            const deadHeld = await claimAs(adapter, DEAD)
            const before = await job(adapter, heldRunning)
            await Bun.sleep(400)

            const heldJobIds = [heldRunning, heldExpired, deadHeld]
            expect(await recoverJobsForClient(adapter, { checksums: [CHECKSUM] }, heldJobIds)).toBe(
              5,
            )
            expect(await job(adapter, heldRunning)).toEqual({ ...before, status: 'active' })
            expect(await job(adapter, heldExpired)).toMatchObject({
              status: 'active',
              clientId: OWN,
            })
            expect(await job(adapter, ownRunning)).toMatchObject({ status: 'created' })
            expect(await job(adapter, ownExpired)).toMatchObject({
              status: 'failed',
              clientId: OWN,
            })
            expect(await job(adapter, deadRunning)).toMatchObject({ status: 'created' })
            expect(await job(adapter, deadExpired)).toMatchObject({ status: 'failed' })
            expect(await job(adapter, deadHeld)).toMatchObject({ status: 'created' })
            // With only held jobs left, a later recovery has nothing to rescue.
            expect(await recoverJobsForClient(adapter, { checksums: [CHECKSUM] }, heldJobIds)).toBe(
              0,
            )
            expect(await job(adapter, heldRunning)).toEqual({ ...before, status: 'active' })
          }),
        TEST_MS,
      )

      it(
        'held ids null skip the own id, and so does a direct call on an adapter used by a Client',
        () =>
          withStore(async (start) => {
            const adapter = await start()
            const own = await claimAs(adapter, OWN)
            const dead = await claimAs(adapter, DEAD)
            expect(await recoverJobsForClient(adapter, { checksums: [CHECKSUM] }, null)).toBe(1)
            expect(await job(adapter, own)).toMatchObject({ status: 'active', clientId: OWN })
            expect(await job(adapter, dead)).toMatchObject({ status: 'created' })

            // A Client uses this adapter (its id becomes the own id). Without the Client's held
            // ids, a direct call cannot tell which own jobs are running, so it skips them all.
            const actions = {
              action: defineAction()({ name: 'own-recovery', handler: async () => ({}) }),
            }
            const client = new Client({
              id: OWN,
              database: adapter,
              actions,
              syncPattern: false,
              logger: 'silent',
            })
            expect(client.getConfig().actions).toBe(actions)
            expect(adapter.id).toBe(OWN)
            expect(await adapter.recoverJobs({ checksums: [CHECKSUM] })).toBe(0)
            expect(await job(adapter, own)).toMatchObject({ status: 'active', clientId: OWN })
            // The held ids are not a public option: passing them cannot widen a direct call.
            // @ts-expect-error heldJobIds is not part of RecoverJobsOptions
            const typed: RecoverJobsOptions = { checksums: [CHECKSUM], heldJobIds: [] }
            expect(typed.checksums).toEqual([CHECKSUM])
            const widened = { checksums: [CHECKSUM], heldJobIds: [] }
            expect(await adapter.recoverJobs(widened)).toBe(0)
            expect(await job(adapter, own)).toMatchObject({ status: 'active', clientId: OWN })
          }),
        TEST_MS,
      )

      it(
        'a custom _recoverJobs that forwards the options keeps the held ids; new options use the default',
        () =>
          withStore(async (start) => {
            const adapter = await start()
            const own = await claimAs(adapter, OWN)
            const client = new Client({
              id: OWN,
              database: adapter,
              actions: {
                action: defineAction()({ name: 'own-recovery', handler: async () => ({}) }),
              },
              syncPattern: false,
              logger: 'silent',
            })
            expect(client.getConfig().id).toBe(OWN)
            type Recover = (options: RecoverJobsOptions) => Promise<number>
            const custom = adapter as unknown as { _recoverJobs: Recover }
            const builtIn = custom._recoverJobs.bind(adapter)
            // New options object: the Client-bound default applies (skip the own id).
            custom._recoverJobs = (options) => builtIn({ ...options })
            expect(await recoverJobsForClient(adapter, { checksums: [CHECKSUM] }, [])).toBe(0)
            expect(await job(adapter, own)).toMatchObject({ status: 'active', clientId: OWN })
            // Forwarded options: the Client's held ids apply (none held, so the own job is rescued).
            custom._recoverJobs = (options) => builtIn(options)
            expect(await recoverJobsForClient(adapter, { checksums: [CHECKSUM] }, [])).toBe(1)
            expect(await job(adapter, own)).toMatchObject({ status: 'created' })
          }),
        TEST_MS,
      )

      it(
        'a restarted adapter with the same id rescues its own leftovers',
        () =>
          withStore(async (start) => {
            const first = await start()
            const leftover = await claimAs(first, OWN)
            expect(await first.stop()).toBe(true)

            const restarted = await start()
            expect(await recoverJobsForClient(restarted, { checksums: [CHECKSUM] }, [])).toBe(1)
            expect(await job(restarted, leftover)).toMatchObject({ status: 'created' })

            expect((await restarted.fetch({ batch: 1 })).map((value) => value.id)).toEqual([
              leftover,
            ])
            const heldJobIds = [leftover]
            expect(
              await recoverJobsForClient(restarted, { checksums: [CHECKSUM] }, heldJobIds),
            ).toBe(0)
            expect(await job(restarted, leftover)).toMatchObject({
              status: 'active',
              clientId: OWN,
            })
          }),
        TEST_MS,
      )

      it(
        'a failed recovery leaves own jobs active and the next attempt rescues them',
        () =>
          withStore(async (start) => {
            const adapter = await start()
            const leftover = await claimAs(adapter, OWN)
            const injected = new Error('injected recovery failure')
            failNextTransaction(adapter, injected)
            await expect(adapter.recoverJobs({ checksums: [CHECKSUM] })).rejects.toBe(injected)
            expect(await job(adapter, leftover)).toMatchObject({ status: 'active' })

            expect(await adapter.recoverJobs({ checksums: [CHECKSUM] })).toBe(1)
            expect(await job(adapter, leftover)).toMatchObject({ status: 'created' })
          }),
        TEST_MS,
      )
    })
  }
}

// ============================================================================
// recovery-held-accessor
// ============================================================================
{
  // A custom adapter's `_recoverJobs` reads the Client's held job ids through the protected
  // `_heldJobIds(options)` accessor, so it can apply the same exclusion as the built-in one.

  class RecordingAdapter extends PGLiteAdapter {
    seen: Array<readonly string[] | null> = []
    protected override async _recoverJobs(options: RecoverJobsOptions): Promise<number> {
      this.seen.push(this._heldJobIds(options))
      return super._recoverJobs(options)
    }
  }

  describe('Held job ids for a custom _recoverJobs', () => {
    it('passes the Client held ids, and the defaults of direct calls', async () => {
      const unbound = new RecordingAdapter({ connection: ':memory:' })
      unbound.setId('unbound')
      const bound = new RecordingAdapter({ connection: ':memory:' })
      const client = new Client({
        id: 'bound',
        database: bound,
        syncPattern: false,
        recoverJobsOnStart: false,
        recoverJobsInterval: 0,
        logger: 'silent',
      })
      try {
        await unbound.start()
        await client.start()
        // Direct call on an adapter without a Client: its own id is included entirely.
        await unbound.recoverJobs({ checksums: [] })
        // Direct call on an adapter used by a Client: its own id is skipped (null).
        await bound.recoverJobs({ checksums: [] })
        // The Client's recovery: the ids it holds.
        await recoverJobsForClient(bound, { checksums: [] }, ['held-1', 'held-2'])
        expect(unbound.seen).toEqual([[]])
        expect(bound.seen).toEqual([null, ['held-1', 'held-2']])
      } finally {
        await client.stop()
        await unbound.stop()
      }
    })
  })
}

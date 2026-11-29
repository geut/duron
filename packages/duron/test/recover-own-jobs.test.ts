import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Adapter } from '../src/adapters/adapter.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { getPostgresConnection } from './docker.js'

// Own-id recovery scope (adapter level). The adapter's own id is an unresponsive owner
// only until one recovery call succeeds after start; later calls rescue only other owners
// whose liveness is missing or stale. Controls: public Adapter calls and reads; setId to
// claim as another owner (no liveness row); one fault-injected recovery transaction.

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

const postgres: Engine = {
  name: 'postgres',
  store: async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
      containerName: 'duron-postgres-test',
      port: 5440,
    })
    return {
      open: () => new PostgresAdapter({ connection: CONNECTION_URL, migrateOnStart: true }),
      cleanup: deleteDb,
    }
  },
}

const engines: Engine[] = [pglite, ...(process.env['POSTGRES_TEST'] === 'true' ? [postgres] : [])]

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
  describe(`Own-id recovery scope with ${engine.name}`, () => {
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

    it(
      'the first recovery after start requeues own running jobs and archives own expired jobs',
      () =>
        withStore(async (start) => {
          const adapter = await start()
          const running = await claimAs(adapter, OWN)
          const expired = await claimAs(adapter, OWN, 300)
          await Bun.sleep(400)

          expect(await adapter.recoverJobs({ checksums: [CHECKSUM] })).toBe(2)
          expect(await job(adapter, running)).toMatchObject({ status: 'created', startedAt: null })
          expect(await job(adapter, expired)).toMatchObject({ status: 'failed', clientId: OWN })
        }),
      TEST_MS,
    )

    it(
      'later recoveries leave own jobs untouched and still rescue owners without liveness',
      () =>
        withStore(async (start) => {
          const adapter = await start()
          expect(await adapter.recoverJobs({ checksums: [CHECKSUM] })).toBe(0)

          const ownRunning = await claimAs(adapter, OWN)
          const ownExpired = await claimAs(adapter, OWN, 300)
          const deadRunning = await claimAs(adapter, DEAD)
          const deadExpired = await claimAs(adapter, DEAD, 300)
          const before = await job(adapter, ownRunning)
          await Bun.sleep(400)

          expect(await adapter.recoverJobs({ checksums: [CHECKSUM] })).toBe(2)
          expect(await job(adapter, ownRunning)).toEqual({ ...before, status: 'active' })
          expect(await job(adapter, ownExpired)).toMatchObject({ status: 'active', clientId: OWN })
          expect(await job(adapter, deadRunning)).toMatchObject({
            status: 'created',
            clientId: DEAD,
          })
          expect(await job(adapter, deadExpired)).toMatchObject({
            status: 'failed',
            clientId: DEAD,
          })
          // With only own jobs left, a later recovery has nothing to rescue.
          expect(await adapter.recoverJobs({ checksums: [CHECKSUM] })).toBe(0)
          expect(await job(adapter, ownRunning)).toEqual({ ...before, status: 'active' })
        }),
      TEST_MS,
    )

    it(
      'a restarted adapter with the same id rescues its own leftovers once again',
      () =>
        withStore(async (start) => {
          const first = await start()
          expect(await first.recoverJobs({ checksums: [CHECKSUM] })).toBe(0)
          const leftover = await claimAs(first, OWN)
          expect(await first.stop()).toBe(true)

          const restarted = await start()
          expect(await restarted.recoverJobs({ checksums: [CHECKSUM] })).toBe(1)
          expect(await job(restarted, leftover)).toMatchObject({ status: 'created' })

          expect((await restarted.fetch({ batch: 1 })).map((value) => value.id)).toEqual([leftover])
          expect(await restarted.recoverJobs({ checksums: [CHECKSUM] })).toBe(0)
          expect(await job(restarted, leftover)).toMatchObject({ status: 'active', clientId: OWN })
        }),
      TEST_MS,
    )

    it(
      'a failed first recovery still includes own jobs in the next attempt',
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

          expect((await adapter.fetch({ batch: 1 })).map((value) => value.id)).toEqual([leftover])
          expect(await adapter.recoverJobs({ checksums: [CHECKSUM] })).toBe(0)
          expect(await job(adapter, leftover)).toMatchObject({ status: 'active', clientId: OWN })
        }),
      TEST_MS,
    )
  })
}

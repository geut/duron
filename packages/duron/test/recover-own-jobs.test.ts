import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defineAction } from '../src/action.js'
import type { Adapter } from '../src/adapters/adapter.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import type { RecoverJobsOptions } from '../src/adapters/schemas.js'
import { Client } from '../src/client.js'
import { recoverJobsForClient } from '../src/recovery-scope.js'

import { getPostgresConnection } from './docker.js'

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

const postgres: Engine = {
  name: 'postgres',
  store: async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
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
          expect(await job(adapter, running)).toMatchObject({ status: 'created', startedAt: null })
          expect(await job(adapter, expired)).toMatchObject({ status: 'failed', clientId: OWN })

          // Not only the first call: claimed again and left active, it is rescued again.
          expect((await adapter.fetch({ batch: 1 })).map((value) => value.id)).toEqual([running])
          expect(await adapter.recoverJobs({ checksums: [CHECKSUM] })).toBe(1)
          expect(await job(adapter, running)).toMatchObject({ status: 'created', startedAt: null })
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
          expect(await recoverJobsForClient(adapter, { checksums: [CHECKSUM] }, heldJobIds)).toBe(5)
          expect(await job(adapter, heldRunning)).toEqual({ ...before, status: 'active' })
          expect(await job(adapter, heldExpired)).toMatchObject({ status: 'active', clientId: OWN })
          expect(await job(adapter, ownRunning)).toMatchObject({ status: 'created' })
          expect(await job(adapter, ownExpired)).toMatchObject({ status: 'failed', clientId: OWN })
          expect(await job(adapter, deadRunning)).toMatchObject({ status: 'created' })
          expect(await job(adapter, deadExpired)).toMatchObject({ status: 'failed' })
          expect(await job(adapter, deadHeld)).toMatchObject({ status: 'created' })
          // With only held jobs left, a later recovery has nothing to rescue.
          expect(await recoverJobsForClient(adapter, { checksums: [CHECKSUM] }, heldJobIds)).toBe(0)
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

          expect((await restarted.fetch({ batch: 1 })).map((value) => value.id)).toEqual([leftover])
          const heldJobIds = [leftover]
          expect(await recoverJobsForClient(restarted, { checksums: [CHECKSUM] }, heldJobIds)).toBe(
            0,
          )
          expect(await job(restarted, leftover)).toMatchObject({ status: 'active', clientId: OWN })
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

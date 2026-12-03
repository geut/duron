import { describe, expect, it } from 'bun:test'

import { z } from 'zod/mini'

import { defineAction } from '../src/action.js'
import type { Adapter } from '../src/adapters/adapter.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'
import { JOB_STATUS_COMPLETED } from '../src/constants.js'

import { pgliteFactory } from './adapters.js'
import { getPostgresConnection } from './docker.js'

// The action `concurrency` option: the maximum number of running jobs of the action across
// all workers, enforced by the claim (with the group limit), stored with each job.

async function waitFor(condition: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Condition not reached in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Running and peak counts of the capped action's handlers, and a gate that holds them. */
function createProbe() {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const probe = { running: 0, peak: 0, started: 0, gate, release }
  return probe
}

function createActions(probe: ReturnType<typeof createProbe>) {
  const capped = defineAction()({
    name: 'capped',
    input: z.object({ n: z.number() }),
    concurrency: 2,
    // One group per job, so only the action limit caps the running jobs.
    groups: {
      groupKey: async (ctx) => `job-${ctx.input.n}`,
    },
    handler: async () => {
      probe.started++
      probe.running++
      probe.peak = Math.max(probe.peak, probe.running)
      try {
        await probe.gate
      } finally {
        probe.running--
      }
      return {}
    },
  })
  const free = defineAction()({
    name: 'free',
    input: z.object({ n: z.number() }),
    handler: async () => ({}),
  })
  return { capped, free }
}

interface Engine {
  name: string
  /** Workers on one database (PGlite has one engine, so one worker). */
  adapters: () => Promise<{ adapters: Adapter[]; remove: () => Promise<void> }>
}

const pgliteEngine: Engine = {
  name: 'pglite',
  adapters: async () => {
    const instance = await pgliteFactory.create()
    return { adapters: [instance.adapter], remove: instance.deleteDb }
  },
}

const postgresEngine: Engine = {
  name: 'postgres',
  adapters: async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection({ migrated: true })
    const adapters = Array.from(
      { length: 3 },
      () => new PostgresAdapter({ connection: CONNECTION_URL, migrateOnStart: false }),
    )
    return { adapters, remove: deleteDb }
  },
}

function runActionConcurrencyTests(engine: Engine) {
  describe(`Action concurrency with ${engine.name}`, () => {
    it('stores the action limit with each job, and a retry keeps it', async () => {
      const probe = createProbe()
      probe.release()
      const { adapters, remove } = await engine.adapters()
      const client = new Client({
        database: adapters[0]!,
        actions: createActions(probe),
        logger: 'error',
        pullInterval: 50,
      })
      try {
        const capped = await client.runActionAndWait('capped', { n: 1 })
        const free = await client.runActionAndWait('free', { n: 1 })
        expect((await client.getJobById(capped.id))?.actionConcurrencyLimit).toBe(2)
        expect((await client.getJobById(free.id))?.actionConcurrencyLimit).toBeNull()

        const retryId = await client.retryJob(capped.id)
        expect(retryId).not.toBeNull()
        expect((await client.getJobById(retryId!))?.actionConcurrencyLimit).toBe(2)
      } finally {
        await client.stop()
        await remove()
      }
    })

    it('caps the running jobs of the action across workers, and other actions still run', async () => {
      const probe = createProbe()
      const { adapters, remove } = await engine.adapters()
      const actions = createActions(probe)
      const clients = adapters.map(
        (database) =>
          new Client({ database, actions, logger: 'error', pullInterval: 50, batchSize: 10 }),
      )
      try {
        for (const client of clients) expect(await client.start()).toBe(true)
        const [first] = clients
        const jobIds = await Promise.all(
          Array.from({ length: 8 }, (_, n) => first!.runAction('capped', { n })),
        )

        await waitFor(() => probe.running >= 2)
        expect(probe.running).toBe(2)
        // Every worker claims again while two jobs run: none may start a third one.
        await Promise.all(clients.map((client) => client.fetch({ batchSize: 10 })))
        await new Promise((resolve) => setTimeout(resolve, 300))
        expect(probe.running).toBe(2)
        expect(probe.peak).toBe(2)

        // No head-of-line blocking: another action runs while the capped one is at its limit.
        const free = await first!.runActionAndWait('free', { n: 1 })
        expect(free.status).toBe(JOB_STATUS_COMPLETED)
        expect(probe.running).toBe(2)

        probe.release()
        const results = await Promise.all(jobIds.map((jobId) => first!.waitForJob(jobId)))
        expect(results.map((job) => job?.status)).toEqual(jobIds.map(() => JOB_STATUS_COMPLETED))
        expect(probe.peak).toBe(2)
        expect(probe.started).toBe(8)
      } finally {
        probe.release()
        await Promise.allSettled(clients.map((client) => client.stop()))
        await remove()
      }
    })
  })
}

runActionConcurrencyTests(pgliteEngine)
// oxlint-disable-next-line useLiteralKeys
if (process.env['POSTGRES_TEST'] === 'true') {
  runActionConcurrencyTests(postgresEngine)
}

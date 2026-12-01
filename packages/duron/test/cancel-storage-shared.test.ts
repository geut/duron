import { describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'

import { type Adapter, type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'

// Sequential cancellation-storage behaviour on both SQL engines (issue 12a).
// No concurrency is claimed here; PGLite runs one statement at a time.
// Public Adapter results and step lists are decisive. The one SQL seed is
// labelled at its use.

async function createClaimedJob(adapter: Adapter): Promise<string> {
  const jobId = (await adapter.createJob({
    queue: 'cancel-shared',
    groupKey: crypto.randomUUID(),
    input: {},
    timeoutMs: 60_000,
    checksum: 'cancel-shared',
    concurrencyLimit: 10,
    concurrencyStepLimit: 10,
  }))!
  expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
  return jobId
}

async function createStep(adapter: Adapter, jobId: string, name: string) {
  return adapter.createOrRecoverJobStep({ jobId, name, timeoutMs: 60_000, retriesLimit: 0 })
}

async function stepStatuses(adapter: Adapter, jobId: string): Promise<Record<string, string>> {
  const { steps } = await adapter.getJobSteps({ jobId })
  return Object.fromEntries(steps.map((step) => [step.id, step.status]))
}

function runCancelStorageTests(factory: AdapterFactory) {
  async function withAdapter(test: (adapter: Adapter) => Promise<void>): Promise<void> {
    const instance = await factory.create()
    instance.adapter.setId('cancel-shared')
    try {
      await instance.adapter.start()
      await test(instance.adapter)
    } finally {
      // A failed stop retains the database rather than dropping it.
      await instance.adapter.stop()
      await instance.deleteDb()
    }
  }

  describe(`Cancellation storage with ${factory.name}`, () => {
    it('archives every step cancelled and rejects later writes with the existing results', async () => {
      await withAdapter(async (adapter) => {
        const jobId = await createClaimedJob(adapter)
        const s1 = (await createStep(adapter, jobId, 's1'))!
        const s2 = (await createStep(adapter, jobId, 's2'))!
        expect(await adapter.completeJobStep({ stepId: s1.id, output: 1 })).toBe(true)

        expect(await adapter.cancelJob({ jobId })).toBe(true)

        expect((await adapter.getJobById(jobId))?.status).toBe('cancelled')
        expect(await stepStatuses(adapter, jobId)).toEqual({
          [s1.id]: 'cancelled',
          [s2.id]: 'cancelled',
        })
        expect(await createStep(adapter, jobId, 's3')).toBeNull()
        expect(await adapter.completeJobStep({ stepId: s2.id, output: 1 })).toBe(false)
        expect(await adapter.failJobStep({ stepId: s2.id, error: { message: 'x' } })).toBe(false)
        expect(
          await adapter.delayJobStep({ stepId: s2.id, delayMs: 10, error: { message: 'x' } }),
        ).toBe(false)
        expect(await adapter.cancelJobStep({ stepId: s2.id })).toBe(false)
        expect(await adapter.cancelJob({ jobId })).toBe(false)
        expect(await adapter.completeJob({ jobId, output: 1 })).toBe(false)
        expect(await adapter.failJob({ jobId, error: { message: 'x' } })).toBe(false)
      })
    })

    it('keeps terminator guards: complete needs this owner, cancel accepts created jobs', async () => {
      await withAdapter(async (adapter) => {
        const created = (await adapter.createJob({
          queue: 'cancel-shared',
          groupKey: crypto.randomUUID(),
          input: {},
          timeoutMs: 60_000,
          checksum: 'cancel-shared',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        }))!
        expect(await adapter.completeJob({ jobId: created, output: 1 })).toBe(false)
        expect(await adapter.failJob({ jobId: created, error: {} })).toBe(false)
        expect(await adapter.cancelJob({ jobId: created })).toBe(true)
        expect(await adapter.deleteJob({ jobId: created })).toBe(false)

        const claimed = await createClaimedJob(adapter)
        adapter.setId('another-owner')
        expect(await adapter.completeJob({ jobId: claimed, output: 1 })).toBe(false)
        expect(await adapter.failJob({ jobId: claimed, error: {} })).toBe(false)
        adapter.setId('cancel-shared')
        expect(await adapter.completeJob({ jobId: claimed, output: 1 })).toBe(true)
      })
    })

    it('TT: after successful time travel and a new claim, stale writes keep their unfenced results', async () => {
      await withAdapter(async (adapter) => {
        const jobId = await createClaimedJob(adapter)
        const s1 = (await createStep(adapter, jobId, 's1'))!
        expect(await adapter.completeJobStep({ stepId: s1.id, output: 1 })).toBe(true)
        const s2 = (await createStep(adapter, jobId, 's2'))!
        expect(await adapter.completeJobStep({ stepId: s2.id, output: 2 })).toBe(true)
        expect(await adapter.completeJob({ jobId, output: 'done' })).toBe(true)

        expect(await adapter.timeTravelJob({ jobId, stepId: s2.id })).toBe(true)
        expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])

        // A stale handler of the earlier execution uses its old job and step IDs.
        expect(await createStep(adapter, jobId, 'stale-new')).not.toBeNull()
        expect(await adapter.completeJobStep({ stepId: s2.id, output: 'stale' })).toBe(true)
        expect(await adapter.completeJobStep({ stepId: s1.id, output: 'stale' })).toBe(false)
      })
    })

    it('TT-false: a false time travel rolls back and leaves the cancelled job and its legacy active step archived', async () => {
      await withAdapter(async (adapter) => {
        const jobId = await createClaimedJob(adapter)
        const s1 = (await createStep(adapter, jobId, 's1'))!
        expect(await adapter.cancelJob({ jobId })).toBe(true)
        // Seeded SQL (labelled): legacy archive data with an active step under a
        // cancelled job, as written by pre-12a code or a bypassing writer.
        const db = (adapter as unknown as { db: { execute: (query: SQL) => Promise<unknown> } }).db
        await db.execute(
          sql`UPDATE duron.job_steps_archive SET status = 'active' WHERE id = ${s1.id}`,
        )

        expect(await adapter.timeTravelJob({ jobId, stepId: crypto.randomUUID() })).toBe(false)

        // Nothing was restored: the job and its step stay archived and read-only.
        expect((await adapter.getJobById(jobId))?.status).toBe('cancelled')
        expect(await stepStatuses(adapter, jobId)).toEqual({ [s1.id]: 'active' })
        expect(await createStep(adapter, jobId, 's2')).toBeNull()
        expect(await adapter.completeJobStep({ stepId: s1.id, output: 1 })).toBe(false)
        expect(await adapter.cancelJobStep({ stepId: s1.id })).toBe(false)
        // A time travel to an existing step still restores it.
        expect(await adapter.timeTravelJob({ jobId, stepId: s1.id })).toBe(true)
        expect((await adapter.getJobById(jobId))?.status).toBe('created')
      })
    })
  })
}

runCancelStorageTests(pgliteFactory)
// oxlint-disable-next-line useLiteralKeys
if (process.env['POSTGRES_TEST'] === 'true') {
  runCancelStorageTests(postgresFactory)
}

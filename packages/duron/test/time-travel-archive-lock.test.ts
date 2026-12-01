import { expect, it } from 'bun:test'

import postgres from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { getPostgresConnection } from './docker.js'

// Native: time travel locks the archived job row before it copies the job and its steps.
// A concurrent prune (here an uncommitted DELETE of the archived row) makes it wait; once
// the prune commits, the time travel finds nothing to restore and returns false. Without
// the lock it would copy the job from its snapshot and resurrect a pruned job.

if (process.env['POSTGRES_TEST'] === 'true') {
  it('time travel waits for a concurrent prune of the archived job and restores nothing', async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    const adapter = new PostgresAdapter({ connection: CONNECTION_URL })
    adapter.setId('tt-archive-lock')
    const pruner = postgres(CONNECTION_URL, { max: 1 })
    const commit = Promise.withResolvers<void>()
    const deleted = Promise.withResolvers<void>()
    let pruning: Promise<unknown> | undefined
    try {
      expect(await adapter.start()).toBe(true)
      const jobId = (await adapter.createJob({
        queue: 'tt-archive-lock',
        groupKey: 'one',
        input: {},
        timeoutMs: 60_000,
        checksum: 'tt',
        concurrencyLimit: 1,
        concurrencyStepLimit: 1,
      }))!
      expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
      const step = await adapter.createOrRecoverJobStep({
        jobId,
        name: 'target',
        timeoutMs: 60_000,
        retriesLimit: 0,
      })
      expect(await adapter.completeJobStep({ stepId: step!.id, output: 1 })).toBe(true)
      expect(await adapter.completeJob({ jobId, output: {} })).toBe(true)

      // A prune holds the archived row (and, by cascade, its steps) until it commits.
      pruning = pruner.begin(async (tx) => {
        await tx`DELETE FROM duron.jobs_archive WHERE id = ${jobId}`
        deleted.resolve()
        await commit.promise
      })
      pruning.catch((error: unknown) => deleted.reject(error))
      await deleted.promise

      let settled = false
      const travel = adapter.timeTravelJob({ jobId, stepId: step!.id }).finally(() => {
        settled = true
      })
      await Bun.sleep(300)
      // It waits on the archive row lock instead of copying a snapshot of the job.
      expect(settled).toBe(false)
      commit.resolve()
      await pruning
      expect(await travel).toBe(false)
      expect(await adapter.getJobById(jobId)).toBeNull()
      expect(await adapter.getJobStepById(step!.id)).toBeNull()
    } finally {
      commit.resolve()
      await pruning?.catch(() => undefined)
      await adapter.stop()
      await pruner.end({ timeout: 5 })
      await deleteDb()
    }
  }, 30_000)
}

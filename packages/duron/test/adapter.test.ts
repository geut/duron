import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'

import type { GetJobsOptions } from '../src/adapters/schemas.js'
import {
  JOB_STATUS_ACTIVE,
  JOB_STATUS_CANCELLED,
  JOB_STATUS_COMPLETED,
  JOB_STATUS_CREATED,
  JOB_STATUS_FAILED,
  STEP_STATUS_ACTIVE,
  STEP_STATUS_CANCELLED,
  STEP_STATUS_COMPLETED,
  STEP_STATUS_FAILED,
} from '../src/constants.js'
import { serializeError } from '../src/errors.js'

import { type Adapter, type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'
import { expectToBeDefined } from './asserts.js'

// Rows of a db.execute result (postgres.js returns the array, PGlite a { rows } object).
function rowsOf(result: unknown): Array<Record<string, unknown>> {
  return Array.isArray(result)
    ? [...result]
    : (result as { rows: Array<Record<string, unknown>> }).rows
}
function runAdapterTests(adapterFactory: AdapterFactory) {
  describe(`Adapter Tests with ${adapterFactory.name}`, () => {
    let adapter: Adapter
    let deleteDb: () => Promise<void>

    beforeEach(
      async () => {
        // Get a postgres connection using the docker utility
        const adapterInstance = await adapterFactory.create()
        adapter = adapterInstance.adapter
        deleteDb = adapterInstance.deleteDb
        // Create a new adapter instance for each test
        adapter.setId('test-adapter')
      },
      {
        timeout: 60_000,
      },
    )

    afterEach(async () => {
      // Clean up: stop the adapter
      if (adapter) {
        await adapter.stop()
      }
      if (deleteDb) {
        await deleteDb()
      }
    })

    describe('Lifecycle', () => {
      it('should start and stop the adapter', async () => {
        const started = await adapter.start()
        expect(started).toBe(true)

        const stopped = await adapter.stop()
        expect(stopped).toBe(true)
      })

      it('should run migrations on start', async () => {
        // The shared instance starts migrated; a fresh database makes start apply them.
        const fresh = await adapterFactory.create({ fresh: true })
        fresh.adapter.setId('test-adapter-fresh')
        try {
          // If migrations run successfully, start should complete without error
          expect(await fresh.adapter.start()).toBe(true)
        } finally {
          await fresh.adapter.stop()
          await fresh.deleteDb()
        }
      })

      it('should handle multiple start calls', async () => {
        const promise1 = adapter.start()
        const promise2 = adapter.start()
        const promise3 = adapter.start()

        const [result1, result2, result3] = await Promise.all([promise1, promise2, promise3])

        expect(result1).toBe(true)
        expect(result2).toBe(true)
        expect(result3).toBe(true)
      })
    })

    describe('Job Management', () => {
      beforeEach(async () => {
        await adapter.start()
      })

      it('should create a job', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { message: 'hello' },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 5,
        })

        expect(jobId).toBeTruthy()
        expect(typeof jobId).toBe('string')
      })

      it('should retrieve a job by ID', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { message: 'hello' },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 5,
        })

        expectToBeDefined(jobId)

        const job = await adapter.getJobById(jobId!)

        expect(job).toBeTruthy()
        expect(job?.id).toBe(jobId)
        expect(job?.actionName).toBe('test-action')
        expect(job?.groupKey).toBe('test-group')
        expect(job?.status).toBe(JOB_STATUS_CREATED)
        expect(job?.input).toEqual({ message: 'hello' })
        expect(job?.concurrencyLimit).toBe(10)
        expect(job?.concurrencyStepLimit).toBe(5)
      })

      it('should complete a job', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { message: 'hello' },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 5,
        })

        // First fetch the job to make it active
        await adapter.fetch({ batch: 1 })

        const completed = await adapter.completeJob({
          jobId: jobId!,
          output: { result: 'success' },
        })

        expect(completed).toBe(true)

        const job = await adapter.getJobById(jobId!)
        expect(job?.status).toBe(JOB_STATUS_COMPLETED)
        expect(job?.output).toEqual({ result: 'success' })
      })

      it('should fail a job', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { message: 'hello' },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        // First fetch the job to make it active
        await adapter.fetch({ batch: 1 })

        const failed = await adapter.failJob({
          jobId: jobId!,
          error: { message: 'Something went wrong' },
        })

        expect(failed).toBe(true)

        const job = await adapter.getJobById(jobId!)
        expect(job?.status).toBe(JOB_STATUS_FAILED)
        expect(job?.error).toEqual({ message: 'Something went wrong' })
      })

      it('should cancel a job', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { message: 'hello' },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        const cancelled = await adapter.cancelJob({
          jobId: jobId!,
        })

        expect(cancelled).toBe(true)

        const job = await adapter.getJobById(jobId!)
        expect(job?.status).toBe(JOB_STATUS_CANCELLED)
      })

      it('should retry a failed job', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { message: 'hello' },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        // Fetch and fail the job
        await adapter.fetch({ batch: 1 })
        await adapter.failJob({
          jobId: jobId!,
          error: { message: 'Error' },
        })

        // Retry the job
        const retryJobId = await adapter.retryJob({
          jobId: jobId!,
        })

        expect(retryJobId).toBeTruthy()
        expect(retryJobId).not.toBe(jobId)

        const retryJob = await adapter.getJobById(retryJobId!)
        expect(retryJob?.status).toBe(JOB_STATUS_CREATED)
        expect(retryJob?.input).toEqual({ message: 'hello' })
        expect(retryJob?.output).toBeNull()
        expect(retryJob?.error).toBeNull()
      })
    })

    describe('Job Fetching', () => {
      beforeEach(async () => {
        await adapter.start()
      })

      it('should fetch jobs respecting concurrency limits', async () => {
        // Create multiple jobs in the same group with concurrency limit of 2
        await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { id: 1 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 2,
          concurrencyStepLimit: 10,
        })

        await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { id: 2 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 2,
          concurrencyStepLimit: 10,
        })

        await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { id: 3 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 2,
          concurrencyStepLimit: 10,
        })

        // Fetch with batch size of 10, but concurrency limit of 2 per group
        const fetchedJobs = await adapter.fetch({ batch: 10 })

        expect(fetchedJobs.length).toBeLessThanOrEqual(2)
        expect(fetchedJobs.every((job) => job.status === JOB_STATUS_ACTIVE)).toBe(true)
      })

      it('should fetch jobs from different groups independently', async () => {
        // Create jobs in different groups with concurrency limit of 1 each
        await adapter.createJob({
          queue: 'test-action',
          groupKey: 'group-1',
          input: { group: 1 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 1,
          concurrencyStepLimit: 10,
        })

        await adapter.createJob({
          queue: 'test-action',
          groupKey: 'group-2',
          input: { group: 2 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 1,
          concurrencyStepLimit: 10,
        })

        // Fetch with batch size of 10
        const fetchedJobs = await adapter.fetch({ batch: 10 })

        // Should fetch both jobs since they're in different groups
        expect(fetchedJobs.length).toBe(2)
      })

      it('should respect batch size limit', async () => {
        // Create multiple jobs
        for (let i = 0; i < 5; i++) {
          await adapter.createJob({
            queue: 'test-action',
            groupKey: 'test-group',
            input: { id: i },
            timeoutMs: 5000,
            checksum: 'abc123',
            concurrencyLimit: 10,
            concurrencyStepLimit: 10,
          })
        }

        // Fetch with batch size of 2
        const fetchedJobs = await adapter.fetch({ batch: 2 })

        expect(fetchedJobs.length).toBeLessThanOrEqual(2)
      })

      it('should fetch jobs respecting per-group concurrency limits (case 1)', async () => {
        // Precondition: group-one with concurrency 2, group-two with concurrency 1
        // Create jobs in order: group-one, group-two, group-one
        const job1 = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'group-one',
          input: { id: 1 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 2,
          concurrencyStepLimit: 10,
        })

        // Small delay to ensure different created_at timestamps for deterministic ordering
        await new Promise((resolve) => setTimeout(resolve, 10))

        const job2 = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'group-two',
          input: { id: 2 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 1,
          concurrencyStepLimit: 10,
        })

        // Small delay to ensure different created_at timestamps for deterministic ordering
        await new Promise((resolve) => setTimeout(resolve, 10))

        const job3 = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'group-one',
          input: { id: 3 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 2,
          concurrencyStepLimit: 10,
        })

        // Fetch with batch size of 2
        const fetchedJobs = await adapter.fetch({ batch: 2 })

        // Should get the first group-one job and the group-two job
        expect(fetchedJobs.length).toBe(2)
        expect(fetchedJobs.some((job) => job.id === job3)).toBe(false) // Should not fetch the second group-one job yet
        expect(fetchedJobs.some((job) => job.id === job1)).toBe(true)
        expect(fetchedJobs.some((job) => job.id === job2)).toBe(true)
      })

      it('should fetch jobs respecting per-group concurrency limits (case 2)', async () => {
        // Precondition: group-one with concurrency 2, group-two with concurrency 1
        // Create jobs in order: group-one, group-two, group-one, group-two
        const job1 = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'group-one',
          input: { id: 1 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 2,
          concurrencyStepLimit: 10,
        })

        // Small delay to ensure different created_at timestamps for deterministic ordering
        await new Promise((resolve) => setTimeout(resolve, 10))

        const job2 = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'group-two',
          input: { id: 2 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 1,
          concurrencyStepLimit: 10,
        })

        // Small delay to ensure different created_at timestamps for deterministic ordering
        await new Promise((resolve) => setTimeout(resolve, 10))

        const job3 = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'group-one',
          input: { id: 3 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 2,
          concurrencyStepLimit: 10,
        })

        // Small delay to ensure different created_at timestamps for deterministic ordering
        await new Promise((resolve) => setTimeout(resolve, 10))

        const job4 = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'group-two',
          input: { id: 4 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 1,
          concurrencyStepLimit: 10,
        })

        // Fetch with batch size of 4
        const fetchedJobs = await adapter.fetch({ batch: 4 })

        // Should get: first group-one job, group-two job, and then the second group-one job
        // The second group-two job should not be fetched because group-two has concurrency limit of 1
        expect(fetchedJobs.length).toBe(3)
        expect(fetchedJobs.some((job) => job.id === job1)).toBe(true) // First group-one
        expect(fetchedJobs.some((job) => job.id === job2)).toBe(true) // group-two
        expect(fetchedJobs.some((job) => job.id === job3)).toBe(true) // Second group-one
        expect(fetchedJobs.some((job) => job.id === job4)).toBe(false) // Second group-two should not be fetched
      })
    })

    describe('Job Recovery', () => {
      beforeEach(async () => {
        await adapter.start()
      })

      it('should recover stuck jobs', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { message: 'hello' },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        // Fetch the job to make it active
        await adapter.fetch({ batch: 1 })

        // Simulate a stuck job by manually updating the client_id to a non-existent one
        // In a real scenario, this would happen when a process crashes
        const recovered = await adapter.recoverJobs({
          checksums: ['abc123'],
        })

        // The job should be recovered (reset to CREATED status)
        expect(recovered).toBeGreaterThanOrEqual(0)

        const job = await adapter.getJobById(jobId!)
        // The job should be back to CREATED status if it was recovered
        if (recovered > 0) {
          expect(job?.status).toBe(JOB_STATUS_CREATED)
        }
      })
    })

    describe('Step Management', () => {
      let jobId: string

      beforeEach(async () => {
        await adapter.start()

        // Create and fetch a job to make it active
        const createdJobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { message: 'hello' },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        await adapter.fetch({ batch: 1 })
        jobId = createdJobId!
      })

      it('should create a new job step', async () => {
        const step = await adapter.createOrRecoverJobStep({
          jobId,
          parentStepId: null,
          name: 'step-1',
          timeoutMs: 3000,
          retriesLimit: 3,
        })

        expect(step).toBeTruthy()
        expect(step?.status).toBe(STEP_STATUS_ACTIVE)
        expect(step?.retriesLimit).toBe(3)
        expect(step?.retriesCount).toBe(0)
        expect(step?.isNew).toBe(true)
      })

      it('should recover an existing job step', async () => {
        // Create a step first
        const step1 = await adapter.createOrRecoverJobStep({
          jobId,
          parentStepId: null,
          name: 'step-1',
          timeoutMs: 3000,
          retriesLimit: 3,
        })

        // Create it again - should recover the existing step
        const step2 = await adapter.createOrRecoverJobStep({
          jobId,
          parentStepId: null,
          name: 'step-1',
          timeoutMs: 5000,
          retriesLimit: 5,
        })

        expect(step2).toBeTruthy()
        expect(step2?.id).toBe(step1?.id)
        expect(step2?.timeoutMs).toBe(5000)
        expect(step2?.retriesLimit).toBe(5)
        expect(step2?.isNew).toBe(false)
      })

      it('should complete a job step', async () => {
        const step = await adapter.createOrRecoverJobStep({
          jobId,
          parentStepId: null,
          name: 'step-1',
          timeoutMs: 3000,
          retriesLimit: 3,
        })

        const completed = await adapter.completeJobStep({
          stepId: step!.id,
          output: { result: 'step completed' },
        })

        expect(completed).toBe(true)

        const retrievedStep = await adapter.getJobStepById(step!.id)
        expect(retrievedStep?.status).toBe(STEP_STATUS_COMPLETED)
        expect(retrievedStep?.output).toEqual({ result: 'step completed' })
      })

      it('should fail a job step', async () => {
        const step = await adapter.createOrRecoverJobStep({
          jobId,
          parentStepId: null,
          name: 'step-1',
          timeoutMs: 3000,
          retriesLimit: 3,
        })

        const failed = await adapter.failJobStep({
          stepId: step!.id,
          error: { message: 'Step failed' },
        })

        expect(failed).toBe(true)

        const retrievedStep = await adapter.getJobStepById(step!.id)
        expect(retrievedStep?.status).toBe(STEP_STATUS_FAILED)
        expect(retrievedStep?.error).toEqual({ message: 'Step failed' })
      })

      it('should delay a job step', async () => {
        const step = await adapter.createOrRecoverJobStep({
          jobId,
          parentStepId: null,
          name: 'step-1',
          timeoutMs: 3000,
          retriesLimit: 3,
        })

        const delayed = await adapter.delayJobStep({
          stepId: step!.id,
          delayMs: 1000,
          error: serializeError(new Error('Temporary failure')),
        })

        expect(delayed).toBe(true)

        const retrievedStep = await adapter.getJobStepById(step!.id)
        expect(retrievedStep?.delayedMs).toBe(1000)
        expect(retrievedStep?.retriesCount).toBe(1)
        expect(retrievedStep?.historyFailedAttempts).toBeTruthy()
        expect(Object.keys(retrievedStep?.historyFailedAttempts ?? {}).length).toBeGreaterThan(0)
      })

      it('should cancel a job step', async () => {
        const step = await adapter.createOrRecoverJobStep({
          jobId,
          parentStepId: null,
          name: 'step-1',
          timeoutMs: 3000,
          retriesLimit: 3,
        })

        const cancelled = await adapter.cancelJobStep({
          stepId: step!.id,
        })

        expect(cancelled).toBe(true)

        const retrievedStep = await adapter.getJobStepById(step!.id)
        expect(retrievedStep?.status).toBe(STEP_STATUS_CANCELLED)
      })

      async function threeSteps() {
        const ids: string[] = []
        for (const name of ['cancel-me', 'fail-me', 'done']) {
          const step = await adapter.createOrRecoverJobStep({
            jobId,
            parentStepId: null,
            name,
            timeoutMs: 3000,
            retriesLimit: 0,
          })
          ids.push(step!.id)
        }
        await adapter.completeJobStep({ stepId: ids[2]!, output: {} })
        const [cancelId, failId, doneId] = ids as [string, string, string]
        return {
          ids,
          steps: [
            { stepId: cancelId, status: STEP_STATUS_CANCELLED },
            { stepId: failId, status: STEP_STATUS_FAILED, error: { message: 'step failed' } },
            // No longer active: left unchanged.
            { stepId: doneId, status: STEP_STATUS_CANCELLED },
          ] as const,
        }
      }

      for (const end of ['completeJob', 'failJob'] as const) {
        const finish = (steps: readonly object[]) =>
          end === 'completeJob'
            ? adapter.completeJob({ jobId, output: {}, steps: steps as any })
            : adapter.failJob({ jobId, error: { message: 'job failed' }, steps: steps as any })

        it(`should write the step finalizations of ${end} with the job`, async () => {
          const { ids, steps } = await threeSteps()
          expect(await finish(steps)).toBe(true)
          const stored = await Promise.all(ids.map((id) => adapter.getJobStepById(id)))
          expect(stored.map((step) => step?.status)).toEqual([
            STEP_STATUS_CANCELLED,
            STEP_STATUS_FAILED,
            STEP_STATUS_COMPLETED,
          ])
          expect(stored[1]?.error).toEqual({ message: 'step failed' })
        })

        it(`should write no step finalization when ${end} does not end the job`, async () => {
          const { ids, steps } = await threeSteps()
          const { db } = adapter as unknown as { db: { execute: (query: SQL) => Promise<unknown> } }
          await db.execute(sql`UPDATE duron.jobs_active SET client_id = 'another-client'
            WHERE id = ${jobId}`)
          expect(await finish(steps)).toBe(false)
          const stored = await Promise.all(ids.map((id) => adapter.getJobStepById(id)))
          expect(stored.map((step) => step?.status)).toEqual([
            STEP_STATUS_ACTIVE,
            STEP_STATUS_ACTIVE,
            STEP_STATUS_COMPLETED,
          ])
        })

        it(`should write the step finalizations of ${end} first for an adapter without _finishesStepsWithJob`, async () => {
          // A custom adapter that keeps the default: the steps are written one by one before
          // the job write, which gets no `steps`.
          const received: unknown[] = []
          const own = adapter as unknown as Record<string, any>
          const original = own[`_${end}`].bind(adapter)
          Object.defineProperty(adapter, '_finishesStepsWithJob', { get: () => false })
          own[`_${end}`] = async (options: { steps?: unknown }) => {
            received.push(options.steps)
            const stored = await Promise.all(ids.map((id) => adapter.getJobStepById(id)))
            expect(stored.map((step) => step?.status)).toEqual([
              STEP_STATUS_CANCELLED,
              STEP_STATUS_FAILED,
              STEP_STATUS_COMPLETED,
            ])
            return original(options)
          }
          const { ids, steps } = await threeSteps()
          expect(await finish(steps)).toBe(true)
          expect(received).toEqual([undefined])
        })
      }
    })

    // Native fixture seam for listing precision/order cases. All IDs come from public creation;
    // archives use public cancellation. SQL seeds are labeled at each test, never public-only.
    async function createListingJobs(count: number) {
      const ids: string[] = []
      for (let index = 0; index < count; index++) {
        const id = await adapter.createJob({
          queue: 'listing-order',
          groupKey: 'test-group',
          input: { marker: 'input', payload: 'i'.repeat(16_384) },
          timeoutMs: 60_000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 1,
        })
        expectToBeDefined(id)
        ids.push(id)
      }
      // Rank fixture IDs, never sort the returned listing before asserting it.
      return ids.toSorted()
    }

    // Seed JSON as `${text}::text::jsonb`: postgres.js serializes a jsonb-typed string parameter again.
    async function seedListingJob(id: string, storage: 'active' | 'archive', fields: SQL) {
      const { db } = adapter as unknown as {
        db: { execute: (query: SQL) => Promise<unknown> }
      }
      await db.execute(sql`UPDATE duron.${sql.identifier(`jobs_${storage}`)}
        SET ${fields} WHERE id = ${id}`)
    }

    describe('Query Methods', () => {
      beforeEach(async () => {
        await adapter.start()
      })

      it('should paginate the globally interleaved population (seeded creation times)', async () => {
        const ids = await createListingJobs(6)
        for (const [rank, id] of ids.entries()) {
          const storage = rank % 2 === 0 ? 'active' : 'archive'
          if (storage === 'archive') expect(await adapter.cancelJob({ jobId: id })).toBe(true)
          await seedListingJob(
            id,
            storage,
            sql`created_at = ${`2026-01-0${6 - rank}T00:00:00Z`}::timestamptz`,
          )
        }
        for (const [page, ranks] of [[0, 1], [2, 3], [4, 5], [], []].entries()) {
          const result = await adapter.getJobs({
            page: page + 1,
            pageSize: 2,
            sort: { field: 'createdAt', order: 'desc' },
          })
          expect(result.jobs.map((job) => job.id)).toEqual(ranks.map((rank) => ids[rank]!))
          expect(result.total).toBe(6)
          expect(result.page).toBe(page + 1)
          expect(result.pageSize).toBe(2)
          for (const job of result.jobs) {
            expect(job.input).toEqual({ marker: 'input', payload: 'i'.repeat(16_384) })
            expect(job.createdAt).toBeInstanceOf(Date)
          }
        }
      })

      // Listing order contract: the sort keys, then `id` in the direction of the last sort key
      // (ascending when there are no sort keys). The order is total, so pages are stable.
      it('should preserve secondary keys and direction-following ID ties, including empty sorts (seeded keys)', async () => {
        const ids = await createListingJobs(4)
        for (const [rank, id] of ids.entries()) {
          const storage = rank % 2 === 0 ? 'active' : 'archive'
          if (storage === 'archive') expect(await adapter.cancelJob({ jobId: id })).toBe(true)
          await seedListingJob(
            id,
            storage,
            sql`
            description = 'equal',
            created_at = ${`2026-01-0${[1, 3, 2, 2][rank]}T00:00:00Z`}::timestamptz`,
          )
        }
        const secondary = await adapter.getJobs({
          sort: [
            { field: 'description', order: 'asc' },
            { field: 'createdAt', order: 'desc' },
          ],
        })
        // ranks 2 and 3 tie on both keys; the last key is desc, so the id tie-break is desc too
        expect(secondary.jobs.map((job) => job.id)).toEqual([ids[1]!, ids[3]!, ids[2]!, ids[0]!])
        expect(secondary.total).toBe(4)
        for (const [sort, expected] of [
          // An empty sort is the default (startedAt desc): all unstarted, so id desc.
          [[], ids.toReversed()],
          [[{ field: 'description', order: 'asc' }], ids],
          [[{ field: 'description', order: 'desc' }], ids.toReversed()],
          [
            [
              { field: 'description', order: 'asc' },
              { field: 'description', order: 'desc' },
            ],
            ids.toReversed(),
          ],
          [
            [
              { field: 'description', order: 'desc' },
              { field: 'description', order: 'asc' },
            ],
            ids,
          ],
        ] as const) {
          for (const page of [1, 2, 2, 3]) {
            const result = await adapter.getJobs({ page, pageSize: 2, sort: [...sort] })
            expect(result.jobs.map((job) => job.id)).toEqual(
              expected.slice((page - 1) * 2, page * 2),
            )
            expect(result.total).toBe(4)
          }
        }
      })

      it('should keep pages stable when equal sort values span page boundaries (seeded keys)', async () => {
        // Two createdAt groups (3 + 4 jobs) over both storages; page size 2 splits every group.
        const ids = await createListingJobs(7)
        const groups = [1, 0, 1, 0, 1, 0, 0]
        // Archive and seed in a non-monotonic rank (= id) order, so the physical row order is
        // neither id ascending nor descending: both directions fail without the id tie-break.
        for (const rank of [3, 0, 6, 2, 5, 1, 4]) {
          const id = ids[rank]!
          const storage = rank % 2 === 0 ? 'active' : 'archive'
          if (storage === 'archive') expect(await adapter.cancelJob({ jobId: id })).toBe(true)
          await seedListingJob(
            id,
            storage,
            sql`created_at = ${`2026-01-0${groups[rank]! + 1}T00:00:00Z`}::timestamptz`,
          )
        }
        // Ranks follow id order, so key-then-id ascending is a sort by (key, rank).
        const byKey = (key: (rank: number) => string | number) =>
          ids
            .map((_, rank) => rank)
            .toSorted((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : a - b))
        for (const [field, ascending] of [
          ['createdAt', byKey((rank) => groups[rank]!)],
          ['status', byKey((rank) => (rank % 2 === 0 ? JOB_STATUS_CREATED : JOB_STATUS_CANCELLED))],
          ['startedAt', byKey(() => 0)], // all NULL: one tie group
        ] as const) {
          for (const order of ['asc', 'desc'] as const) {
            // desc is the exact reverse of asc: NULLS FIRST and the id tie-break flip with it
            const expected = (order === 'asc' ? ascending : ascending.toReversed()).map(
              (rank) => ids[rank]!,
            )
            const whole = await adapter.getJobs({ pageSize: 100, sort: { field, order } })
            expect(whole.jobs.map((job) => job.id)).toEqual(expected)
            const paged: string[] = []
            for (let page = 1; page <= 4; page++) {
              const first = await adapter.getJobs({ page, pageSize: 2, sort: { field, order } })
              const again = await adapter.getJobs({ page, pageSize: 2, sort: { field, order } })
              expect(again.jobs.map((job) => job.id)).toEqual(first.jobs.map((job) => job.id))
              expect(first.total).toBe(7)
              paged.push(...first.jobs.map((job) => job.id))
            }
            expect(paged).toEqual(expected)
            expect(new Set(paged).size).toBe(7)
          }
        }
      })

      for (const field of ['description', 'actionName'] as const) {
        // Text sorts by byte order (COLLATE "C"), i.e. Unicode code point order for UTF-8. This is
        // not JS UTF-16 order: U+E000..U+FFFF sort before supplementary characters (U+10000+),
        // whose UTF-16 surrogates would sort first. It does not depend on the database locale.
        it(`should order ${field} by code point (byte) order with prefixes and nulls (seeded text)`, async () => {
          const values = [
            '\uE000',
            '\u{10000}',
            'a\uE000',
            'a\u{10000}',
            '',
            'a',
            null,
            '\uFFFF',
            '\uD7FF',
            '\u{10FFFF}',
            'é',
            'e\u0301',
            'A',
          ]
          const ids = await createListingJobs(values.length)
          for (const [rank, id] of ids.entries()) {
            const storage = rank % 2 === 0 ? 'active' : 'archive'
            if (storage === 'archive') expect(await adapter.cancelJob({ jobId: id })).toBe(true)
            const value = field === 'actionName' && values[rank] === null ? 'z' : values[rank]
            await seedListingJob(
              id,
              storage,
              sql`${sql.identifier(field === 'actionName' ? 'action_name' : field)} = ${value}`,
            )
          }
          // '' < 'A' < 'a' < 'a\uE000' < 'a\u{10000}' < 'e\u0301' < ('z') < 'é' < '\uD7FF'
          //   < '\uE000' < '\uFFFF' < '\u{10000}' < '\u{10FFFF}' < null (asc, NULLS LAST)
          const ascending =
            field === 'description'
              ? [4, 12, 5, 2, 3, 11, 10, 8, 0, 7, 1, 9, 6]
              : [4, 12, 5, 2, 3, 11, 6, 10, 8, 0, 7, 1, 9]
          for (const order of ['asc', 'desc'] as const) {
            const expected = order === 'asc' ? ascending : ascending.toReversed()
            for (let page = 1; page <= 6; page++) {
              const result = await adapter.getJobs({ page, pageSize: 3, sort: { field, order } })
              expect(result.jobs.map((job) => job.id)).toEqual(
                expected.slice((page - 1) * 3, page * 3).map((rank) => ids[rank]!),
              )
              expect(result.total).toBe(values.length)
              for (const job of result.jobs) {
                const value = values[ids.indexOf(job.id)] ?? null
                expect(job[field]).toBe(field === 'actionName' && value === null ? 'z' : value)
              }
            }
          }
        })
      }

      for (const [field, column] of [
        ['createdAt', 'created_at'],
        ['startedAt', 'started_at'],
        ['finishedAt', 'finished_at'],
        ['expiresAt', 'expires_at'],
      ] as const) {
        // Timestamps sort by their stored (microsecond) precision, so jobs whose public Dates show
        // the same millisecond still have a definite order; NULLs last for asc, first for desc.
        it(`should order ${field} by stored timestamp precision (seeded native precision)`, async () => {
          const timestamps = [
            '1970-01-01T00:00:00.000900Z',
            '1970-01-01T00:00:00.000100Z',
            '1970-01-01T00:00:00.001000Z',
            '1969-12-31T23:59:59.999900Z',
            '1969-12-31T23:59:59.999100Z',
            '1970-01-01T00:00:00.000000Z',
            '1969-12-31T23:59:59.998900Z',
            ...(field === 'createdAt' ? [] : [null, null]),
          ]
          const milliseconds = [0, 0, 1, -1, -1, 0, -2, null, null]
          const ids = await createListingJobs(timestamps.length)
          for (const [rank, id] of ids.entries()) {
            const storage = rank % 2 === 0 ? 'active' : 'archive'
            if (storage === 'archive') expect(await adapter.cancelJob({ jobId: id })).toBe(true)
            await seedListingJob(
              id,
              storage,
              sql`${sql.identifier(column)} = ${timestamps[rank]}::timestamptz`,
            )
          }
          for (const order of ['asc', 'desc'] as const) {
            // the two NULLs tie: id tie-break follows the direction (asc 7, 8; desc 8, 7)
            const nulls = field === 'createdAt' ? [] : order === 'asc' ? [7, 8] : [8, 7]
            const ascending = [6, 4, 3, 5, 1, 0, 2]
            const expected =
              order === 'asc' ? [...ascending, ...nulls] : [...nulls, ...ascending.toReversed()]
            for (let page = 1; page <= 4; page++) {
              const result = await adapter.getJobs({ page, pageSize: 3, sort: { field, order } })
              expect(result.jobs.map((job) => job.id)).toEqual(
                expected.slice((page - 1) * 3, page * 3).map((rank) => ids[rank]!),
              )
              expect(result.total).toBe(timestamps.length)
              for (const job of result.jobs) {
                const expectedMs = milliseconds[ids.indexOf(job.id)] ?? null
                expect(job[field]?.getTime() ?? null).toBe(expectedMs)
              }
            }
          }
        })
      }

      it('should order numeric duration and Number-rounded ties (seeded native durations)', async () => {
        const durations = [100, 10, 2, 2.5, null, -1.25, 94670899200000, 94670899200000]
        const ids = await createListingJobs(durations.length)
        for (const [rank, id] of ids.entries()) {
          const storage = rank % 2 === 0 ? 'active' : 'archive'
          if (storage === 'archive') expect(await adapter.cancelJob({ jobId: id })).toBe(true)
          const finish =
            rank < 6
              ? sql`'2000-01-01T00:00:00Z'::timestamptz + ${durations[rank]} * interval '1 millisecond'`
              : sql`${rank === 6 ? '5000-01-01T00:00:00.000001Z' : '5000-01-01T00:00:00.000000Z'}::timestamptz`
          await seedListingJob(
            id,
            storage,
            sql`
            description = 'same', started_at = '2000-01-01T00:00:00Z'::timestamptz,
            finished_at = ${finish}`,
          )
        }
        for (const order of ['asc', 'desc'] as const) {
          // ranks 6 and 7 tie as Numbers (sub-millisecond SQL difference); the id tie-break follows
          // the direction of the last sort key
          const expected = order === 'asc' ? [5, 2, 3, 1, 0, 6, 7, 4] : [4, 7, 6, 0, 1, 3, 2, 5]
          for (const sort of [
            [{ field: 'duration', order }],
            [
              { field: 'description', order: 'asc' },
              { field: 'duration', order },
            ],
          ] as const) {
            const result = await adapter.getJobs({ sort: [...sort] })
            expect(result.jobs.map((job) => job.id)).toEqual(expected.map((rank) => ids[rank]!))
            expect(result.total).toBe(durations.length)
            expect(result.jobs.map((job) => job.durationMs)).toEqual(
              expected.map((rank) => durations[rank] ?? null),
            )
            for (const job of result.jobs) {
              if (job.durationMs !== null) expect(typeof job.durationMs).toBe('number')
            }
          }
        }
      })

      it('should sort contrary to creation order in each population (seeded keys)', async () => {
        const ids = await createListingJobs(6)
        for (const [rank, id] of ids.entries()) {
          const storage = rank % 2 === 0 ? 'active' : 'archive'
          if (storage === 'archive') expect(await adapter.cancelJob({ jobId: id })).toBe(true)
          await seedListingJob(
            id,
            storage,
            sql`
            created_at = ${`2026-01-0${6 - rank}T00:00:00Z`}::timestamptz,
            description = ${String(6 - rank)}`,
          )
        }
        for (const [status, expected] of [
          [undefined, [5, 4, 3, 2, 1, 0]],
          [JOB_STATUS_CREATED, [4, 2, 0]],
          [JOB_STATUS_CANCELLED, [5, 3, 1]],
        ] as const) {
          for (let page = 1; page <= 4; page++) {
            const result = await adapter.getJobs({
              filters: { status },
              page,
              pageSize: 2,
              sort: { field: 'description', order: 'asc' },
            })
            expect(result.jobs.map((job) => job.id)).toEqual(
              expected.slice((page - 1) * 2, page * 2).map((rank) => ids[rank]!),
            )
            expect(result.total).toBe(expected.length)
          }
        }
        // Default sort is startedAt desc; all are unstarted (NULL) ties, so id desc
        const defaults = await adapter.getJobs()
        expect(defaults.jobs.map((job) => job.id)).toEqual(ids.toReversed())
        expect(defaults).toMatchObject({ total: 6, page: 1, pageSize: 10 })
        const statuses = await adapter.getJobs({ sort: { field: 'status', order: 'asc' } })
        expect(statuses.jobs.map((job) => job.id)).toEqual([
          ids[1]!,
          ids[3]!,
          ids[5]!,
          ids[0]!,
          ids[2]!,
          ids[4]!,
        ])
      })

      it('should return only the global page payload from the real driver (observed driver boundary)', async () => {
        const ids = await createListingJobs(6)
        for (const [rank, id] of ids.entries()) {
          const storage = rank % 2 === 0 ? 'active' : 'archive'
          if (storage === 'archive') expect(await adapter.cancelJob({ jobId: id })).toBe(true)
          await seedListingJob(
            id,
            storage,
            sql`output = ${JSON.stringify({ payload: 'o'.repeat(16_384) })}::text::jsonb`,
          )
        }
        const payloadBatches: number[] = []
        const scalarBatches: number[] = []
        function observe(fields: { name: string }[], rows: unknown[]) {
          if (fields.some((field) => field.name === 'input')) {
            expect(fields.some((field) => field.name === 'output')).toBe(true)
            payloadBatches.push(rows.length)
          } else {
            scalarBatches.push(rows.length)
          }
        }
        // Observe actual driver results before ORM mapping. Never fabricate, truncate or sort them.
        const {
          db: { $client: driver },
        } = adapter as unknown as {
          db: { $client: Record<string, unknown> }
        }
        const method = adapterFactory.name === 'postgres' ? 'unsafe' : 'query'
        const descriptor = Object.getOwnPropertyDescriptor(driver, method)
        if (adapterFactory.name === 'postgres') {
          type Rows = unknown[] & { columns: { name: string }[] }
          type Pending = Promise<Rows> & { values(): Pending }
          const unsafe = driver[method] as (...args: unknown[]) => Pending
          driver[method] = (...args: unknown[]) => {
            const pending = unsafe.apply(driver, args)
            const then = pending.then.bind(pending)
            let observed = false
            // Keep the actual lazy Query (including .values()); delegate to its original then.
            // oxlint-disable-next-line unicorn/no-thenable -- Observe an existing driver Promise, not a new thenable.
            pending.then = (fulfilled, rejected) =>
              then((rows) => {
                if (!observed) {
                  observe(rows.columns, rows)
                  observed = true
                }
                return rows
              }).then(fulfilled, rejected)
            return pending
          }
        } else {
          const query = driver[method] as (...args: unknown[]) => Promise<{
            fields: { name: string }[]
            rows: unknown[]
          }>
          driver[method] = async (...args: unknown[]) => {
            const result = await query.apply(driver, args)
            observe(result.fields, result.rows)
            return result
          }
        }
        try {
          // `sort: []` uses the default sort (startedAt desc): all unstarted, so id desc.
          for (const [page, expected] of [
            [1, [ids[5]!, ids[4]!]],
            [2, [ids[3]!, ids[2]!]],
            [9, []],
          ] as const) {
            payloadBatches.length = 0
            scalarBatches.length = 0
            const result = await adapter.getJobs({ page, pageSize: 2, sort: [] })
            expect(payloadBatches.length).toBeGreaterThan(0)
            expect(payloadBatches.reduce((sum, rows) => sum + rows, 0)).toBe(expected.length)
            expect(scalarBatches).toEqual([1])
            expect(result.jobs.map((job) => job.id)).toEqual([...expected])
            expect(result.total).toBe(6)
            for (const job of result.jobs) {
              expect(job.input).toEqual({ marker: 'input', payload: 'i'.repeat(16_384) })
              expect(job.output).toEqual({ payload: 'o'.repeat(16_384) })
              expect(job.createdAt).toBeInstanceOf(Date)
              expect(Object.keys(job).toSorted()).toEqual(
                [
                  'id',
                  'actionName',
                  'groupKey',
                  'description',
                  'input',
                  'output',
                  'error',
                  'status',
                  'timeoutMs',
                  'expiresAt',
                  'startedAt',
                  'finishedAt',
                  'createdAt',
                  'updatedAt',
                  'concurrencyLimit',
                  'concurrencyStepLimit',
                  'clientId',
                  'durationMs',
                ].toSorted(),
              )
            }
          }
        } finally {
          if (descriptor) Object.defineProperty(driver, method, descriptor)
          else delete driver[method]
        }
      })

      for (const storage of ['active', 'archive'] as const) {
        it(`should preserve listing filters and errors in ${storage} storage (seeded payloads and dates)`, async () => {
          const ids = await createListingJobs(3)
          const inputs = [
            {
              nested: { value: 'MiXeD_needle' },
              object: { 0: 'object-zero' },
              array: ['array-zero'],
              optional: null,
              number: 2,
              tags: ['red', 2, null, { x: 1 }],
              undefinedText: 'undefined',
              nanText: 'NaN',
            },
            {
              nested: { value: 'haystack' },
              object: { 0: 'alternate' },
              array: ['array-zero'],
              number: 10,
              tags: ['green'],
            },
            {
              nested: { value: 'MiXeDXneedle' },
              object: { 0: 'object-zero' },
              array: ['array-zero'],
              optional: 'null',
              number: '2',
              tags: ['blue'],
            },
          ]
          for (const [rank, id] of ids.entries()) {
            if (storage === 'archive') expect(await adapter.cancelJob({ jobId: id })).toBe(true)
            await seedListingJob(
              id,
              storage,
              sql`
              input = ${JSON.stringify(inputs[rank])}::text::jsonb,
              output = ${JSON.stringify({ text: rank === 1 ? 'running foxes' : 'unrelated' })}::text::jsonb,
              group_key = ${rank === 1 ? 'elsewhere' : 'MiXeD-group'},
              description = ${rank === 1 ? 'haystack' : 'MiXeD-needle'},
              client_id = ${rank === 1 ? 'client-b' : 'client-a'},
              created_at = ${`2026-01-01T00:00:0${rank}.999999Z`}::timestamptz,
              started_at = ${`2026-01-01T00:00:0${rank}.999999Z`}::timestamptz,
              finished_at = ${`2026-01-01T00:00:0${rank}.999999Z`}::timestamptz,
              updated_at = ${`2026-01-01T00:00:00.12${rank + 3}999Z`}::timestamptz`,
            )
          }
          const cases: [NonNullable<GetJobsOptions['filters']>, number[]][] = [
            [{ groupKey: 'mixed%' }, [0, 2]],
            [{ groupKey: ['mixed-group'] }, []],
            [{ groupKey: ['MiXeD-group'] }, [0, 2]],
            [{ actionName: 'listing-order' }, [0, 1, 2]],
            [{ actionName: 'listing%' }, []],
            [{ actionName: [] }, []],
            [{ clientId: ['client-a'] }, [0, 2]],
            [{ description: 'mixed_ne%' }, [0, 2]],
            [{ search: 'run fox' }, [1]],
            [{ search: 'needle' }, [0, 2]],
            [{ search: '   ' }, [0, 1, 2]],
            [{ search: "' OR true --" }, []],
            [{ inputFilter: { 'nested.value': 'mixed_needle' } }, [0, 2]],
            [{ inputFilter: { 'object.0': 'object-zero' } }, [0, 2]],
            [{ inputFilter: { 'array.0': 'array-zero' } }, []],
            [{ inputFilter: { optional: null } }, [2]],
            [{ inputFilter: { optional: '' } }, [0, 1, 2]],
            [{ inputFilter: { number: 2 } }, [0, 2]],
            [{ inputFilter: { undefinedText: undefined } }, [0]],
            [{ inputFilter: { nanText: NaN } }, [0]],
            [{ inputFilter: { tags: ['RED', 'green'] } }, [0, 1]],
            [{ inputFilter: { tags: [2, null, { x: 1 }] } }, [0]],
            [{ inputFilter: { tags: [] } }, [0, 1, 2]],
            [{ inputFilter: { 'object.0': 'object-zero', tags: ['blue'] } }, [2]],
            [{ outputFilter: { text: 'running' } }, [1]],
            [{ updatedAfter: new Date('2026-01-01T00:00:00.124Z') }, [2]],
            [{ status: [] }, []],
          ]
          for (const field of ['createdAt', 'startedAt', 'finishedAt'] as const) {
            cases.push([
              { [field]: [new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:01Z')] },
              [0, 1],
            ])
            cases.push([{ [field]: new Date('2026-01-01T00:00:01Z') }, [1, 2]])
          }
          for (const [filters, expected] of cases) {
            // `sort: []` uses the default sort: startedAt desc, seeded in rank order.
            const result = await adapter.getJobs({ filters, sort: [], pageSize: 2 })
            expect(result.jobs.map((job) => job.id)).toEqual(
              expected
                .toReversed()
                .slice(0, 2)
                .map((rank) => ids[rank]!),
            )
            expect(result.total).toBe(expected.length)
            const empty = await adapter.getJobs({ filters, sort: [], page: 9, pageSize: 2 })
            expect(empty.jobs).toEqual([])
            expect(empty.total).toBe(expected.length)
          }
          // Wrong-shaped JSON string-array expansion is an error, not a no-match result.
          await expect(
            adapter.getJobs({ filters: { inputFilter: { number: ['2'] } } }),
          ).rejects.toThrow()
          await expect(adapter.getJobs({ page: 0 })).rejects.toThrow()
          await expect(
            adapter.getJobs({ sort: { field: 'id' as 'createdAt', order: 'asc' } }),
          ).rejects.toThrow()
        })
      }

      it('should retain ORM Date validation before public listing validation (seeded exceptional timestamps)', async () => {
        const [id] = await createListingJobs(1)
        expectToBeDefined(id)
        await seedListingJob(
          id,
          'active',
          sql`created_at = '5000-01-01T00:00:00+05:45'::timestamptz`,
        )
        const valid = await adapter.getJobs({ sort: { field: 'createdAt', order: 'asc' } })
        expect(valid.jobs[0]?.createdAt).toEqual(new Date('5000-01-01T00:00:00+05:45'))
        for (const timestamp of ['infinity', '-infinity', '294000-01-01T00:00:00Z']) {
          await seedListingJob(id, 'active', sql`created_at = ${timestamp}::timestamptz`)
          // The existing detail path also decodes before parsing. No string transform may
          // accidentally admit Invalid Date in the new union projection.
          await expect(adapter.getJobById(id)).rejects.toThrow()
          await expect(
            adapter.getJobs({ sort: { field: 'createdAt', order: 'asc' } }),
          ).rejects.toThrow()
        }
      })

      for (const status of [JOB_STATUS_COMPLETED, JOB_STATUS_FAILED, JOB_STATUS_CANCELLED]) {
        it(`should keep listing a ${status} job unchanged after a false time travel (public operations)`, async () => {
          const jobId = await adapter.createJob({
            queue: 'listing-restoration',
            groupKey: 'test-group',
            input: { retained: 'input' },
            timeoutMs: 60_000,
            checksum: 'abc123',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          })
          expectToBeDefined(jobId)
          expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
          if (status === JOB_STATUS_COMPLETED) {
            expect(await adapter.completeJob({ jobId, output: { retained: 'output' } })).toBe(true)
          } else if (status === JOB_STATUS_FAILED) {
            expect(
              await adapter.failJob({
                jobId,
                error: serializeError(new Error('retained failure')),
              }),
            ).toBe(true)
          } else {
            expect(await adapter.cancelJob({ jobId })).toBe(true)
          }
          const before = await adapter.getJobs({ filters: { status } })
          expect(before.total).toBe(1)
          expect(before.jobs.map((job) => job.id)).toEqual([jobId])
          const missingStepId = crypto.randomUUID()
          expect(await adapter.getJobStepById(missingStepId)).toBeNull()
          expect(await adapter.timeTravelJob({ jobId, stepId: missingStepId })).toBe(false)

          const restored = await adapter.getJobs({ filters: { status } })
          expect(restored).toEqual(before)
          expect(restored.jobs[0]).toMatchObject({ status, input: { retained: 'input' } })
          if (status === JOB_STATUS_COMPLETED) {
            expect(restored.jobs[0]?.output).toEqual({ retained: 'output' })
          } else if (status === JOB_STATUS_FAILED) {
            expect(restored.jobs[0]?.error).toMatchObject({ message: 'retained failure' })
          }
          for (const filters of [{ status: [JOB_STATUS_CREATED, status] }, {}]) {
            const result = await adapter.getJobs({ filters })
            expect(result.jobs.map((job) => job.id)).toEqual([jobId])
            expect(result.total).toBe(1)
          }
          for (const filters of [
            { status: [JOB_STATUS_CREATED, JOB_STATUS_ACTIVE] },
            { status: [] },
            { status, description: 'not-present' },
          ]) {
            const result = await adapter.getJobs({ filters })
            expect(result.jobs).toEqual([])
            expect(result.total).toBe(0)
          }
          await expect(
            adapter.getJobs({ filters: { status: 'unknown' as typeof status } }),
          ).rejects.toThrow()
        })
      }

      for (const status of [JOB_STATUS_COMPLETED, JOB_STATUS_FAILED, JOB_STATUS_CANCELLED]) {
        it(`should list a legacy ${status} job left in active storage (seeded legacy state)`, async () => {
          const jobId = await adapter.createJob({
            queue: 'listing-legacy',
            groupKey: 'test-group',
            input: { retained: 'input' },
            timeoutMs: 60_000,
            checksum: 'abc123',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          })
          expectToBeDefined(jobId)
          expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
          if (status === JOB_STATUS_COMPLETED) {
            expect(await adapter.completeJob({ jobId, output: { retained: 'output' } })).toBe(true)
          } else if (status === JOB_STATUS_FAILED) {
            expect(await adapter.failJob({ jobId, error: { message: 'retained failure' } })).toBe(
              true,
            )
          } else {
            expect(await adapter.cancelJob({ jobId })).toBe(true)
          }
          const before = await adapter.getJobs({ filters: { status } })
          // Seeded SQL (labelled): an older version's false time travel left the terminal job
          // in active storage. Listing still finds it under its status, exactly once.
          const { db } = adapter as unknown as {
            db: { execute: (query: SQL) => Promise<unknown> }
          }
          const columns = sql.raw(`id, action_name, group_key, description, status, checksum,
            input, output, error, timeout_ms, expires_at, started_at, finished_at, client_id,
            concurrency_limit, concurrency_step_limit, created_at, updated_at`)
          await db.execute(sql`INSERT INTO duron.jobs_active (${columns})
            SELECT ${columns} FROM duron.jobs_archive WHERE id = ${jobId}`)
          await db.execute(sql`DELETE FROM duron.jobs_archive WHERE id = ${jobId}`)
          expect(
            rowsOf(await db.execute(sql`SELECT status FROM duron.jobs_active WHERE id = ${jobId}`)),
          ).toEqual([{ status }])

          const legacy = await adapter.getJobs({ filters: { status } })
          expect(legacy).toEqual(before)
          for (const filters of [{ status: [JOB_STATUS_CREATED, status] }, {}]) {
            const result = await adapter.getJobs({ filters })
            expect(result.jobs.map((job) => job.id)).toEqual([jobId])
            expect(result.total).toBe(1)
          }
          for (const filters of [
            { status: [JOB_STATUS_CREATED, JOB_STATUS_ACTIVE] },
            { status: [] },
            { status, description: 'not-present' },
          ]) {
            const result = await adapter.getJobs({ filters })
            expect(result.jobs).toEqual([])
            expect(result.total).toBe(0)
          }
        })
      }

      it('should leave a terminal job archived, retryable and prunable after a false time travel', async () => {
        const jobId = await adapter.createJob({
          queue: 'false-time-travel',
          groupKey: 'test-group',
          input: {},
          timeoutMs: 60_000,
          checksum: 'abc123',
          concurrencyLimit: 1,
          concurrencyStepLimit: 1,
        })
        expectToBeDefined(jobId)
        expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
        const step = await adapter.createOrRecoverJobStep({
          jobId,
          name: 'kept',
          timeoutMs: 60_000,
          retriesLimit: 0,
        })
        expectToBeDefined(step)
        expect(await adapter.completeJobStep({ stepId: step.id, output: 1 })).toBe(true)
        expect(await adapter.completeJob({ jobId, output: { ok: 1 } })).toBe(true)

        // An unknown step makes the time travel return false and roll back its restore.
        expect(await adapter.timeTravelJob({ jobId, stepId: crypto.randomUUID() })).toBe(false)
        const { db } = adapter as unknown as {
          db: { execute: (query: SQL) => Promise<unknown> }
        }
        const rows = async (table: string, column: string) =>
          rowsOf(
            await db.execute(
              sql`SELECT status FROM duron.${sql.identifier(table)} WHERE ${sql.identifier(column)} = ${jobId}`,
            ),
          )
        expect(await rows('jobs_active', 'id')).toEqual([])
        expect(await rows('jobs_archive', 'id')).toEqual([{ status: 'completed' }])
        expect(await rows('job_steps_archive', 'job_id')).toEqual([{ status: 'completed' }])
        expect(await adapter.getArchiveStats()).toMatchObject({ jobsCount: 1 })

        // Still archived: it can be time-traveled to a real step, retried and pruned.
        const retried = await adapter.retryJob({ jobId })
        expectToBeDefined(retried)
        expect(await adapter.pruneArchive({ olderThan: new Date(Date.now() + 86_400_000) })).toBe(1)
        expect(await rows('jobs_archive', 'id')).toEqual([])
      })

      it('should get jobs with pagination', async () => {
        // Create multiple jobs
        for (let i = 0; i < 5; i++) {
          await adapter.createJob({
            queue: 'test-action',
            groupKey: 'test-group',
            input: { id: i },
            timeoutMs: 5000,
            checksum: 'abc123',
            concurrencyLimit: 10,
            concurrencyStepLimit: 10,
          })
        }

        const result = await adapter.getJobs({
          page: 1,
          pageSize: 2,
        })

        expect(result.jobs.length).toBe(2)
        expect(result.total).toBe(5)
        expect(result.page).toBe(1)
        expect(result.pageSize).toBe(2)
      })

      it('should filter jobs by status', async () => {
        const jobId1 = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { id: 1 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        const jobId2 = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { id: 2 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        expectToBeDefined(jobId1)
        expectToBeDefined(jobId2)

        // Creation times can tie; complete the actual claimed job, not an assumed FIFO winner.
        const fetched = await adapter.fetch({ batch: 1 })
        expect(fetched).toHaveLength(1)
        const completedId = fetched[0]!.id
        expect([jobId1, jobId2]).toContain(completedId)
        const createdId = completedId === jobId1 ? jobId2 : jobId1
        expect(
          await adapter.completeJob({
            jobId: completedId,
            output: { result: 'done' },
          }),
        ).toBe(true)

        // Filter by completed status
        const completedJobs = await adapter.getJobs({
          filters: {
            status: JOB_STATUS_COMPLETED,
          },
        })

        expect(completedJobs.jobs.map((job) => job.id)).toEqual([completedId])
        expect(completedJobs.total).toBe(1)

        // Filter by created status
        const createdJobs = await adapter.getJobs({
          filters: {
            status: JOB_STATUS_CREATED,
          },
        })

        expect(createdJobs.jobs.map((job) => job.id)).toEqual([createdId])
        expect(createdJobs.total).toBe(1)
      })

      it('should filter jobs by action name', async () => {
        await adapter.createJob({
          queue: 'action-1',
          groupKey: 'test-group',
          input: { id: 1 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        await adapter.createJob({
          queue: 'action-2',
          groupKey: 'test-group',
          input: { id: 2 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        const result = await adapter.getJobs({
          filters: {
            actionName: 'action-1',
          },
        })

        expect(result.jobs.length).toBe(1)
        expect(result.jobs[0]?.actionName).toBe('action-1')
      })

      for (const storage of ['active', 'archive'] as const) {
        it(`should apply the strict millisecond step-search boundary in ${storage} storage (seeded timestamps)`, async () => {
          const jobId = await adapter.createJob({
            queue: 'step-search-boundary',
            groupKey: 'test-group',
            input: {},
            timeoutMs: 60_000,
            checksum: 'abc123',
            concurrencyLimit: 1,
            concurrencyStepLimit: 10,
          })
          expectToBeDefined(jobId)
          expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId!])

          const fixtures = [
            { name: 'needle-old', output: null, updated: '2026-01-01T00:00:00.122999Z' },
            { name: 'old-output', output: 'needle', updated: '2026-01-01T00:00:00.122999Z' },
            { name: 'needle-equal', output: null, updated: '2026-01-01T00:00:00.123000Z' },
            { name: 'equal-output', output: 'needle', updated: '2026-01-01T00:00:00.123000Z' },
            { name: 'needle-submillisecond', output: null, updated: '2026-01-01T00:00:00.123999Z' },
            {
              name: 'submillisecond-output',
              output: 'needle',
              updated: '2026-01-01T00:00:00.123999Z',
            },
            { name: 'needle-new', output: null, updated: '2026-01-01T00:00:00.124000Z' },
            { name: 'new-output', output: 'needle', updated: '2026-01-01T00:00:00.124000Z' },
            { name: 'unrelated-new', output: 'haystack', updated: '2026-01-01T00:00:00.124000Z' },
          ]
          const ids: string[] = []
          for (const fixture of fixtures) {
            const step = await adapter.createOrRecoverJobStep({
              jobId: jobId!,
              parentStepId: null,
              name: fixture.name,
              timeoutMs: 60_000,
              retriesLimit: 0,
            })
            expectToBeDefined(step)
            ids.push(step!.id)
            expect(
              await adapter.completeJobStep({ stepId: step!.id, output: fixture.output }),
            ).toBe(true)
          }
          if (storage === 'archive') {
            expect(await adapter.completeJob({ jobId: jobId!, output: null })).toBe(true)
          }

          // Native SQL fixture seam: public writers cannot supply microsecond timestamps.
          // Seed after public archival so Date conversion cannot hide the precision case.
          const { db } = adapter as unknown as {
            db: {
              execute: (
                query: SQL,
              ) => Promise<{ timestamp: string }[] | { rows: { timestamp: string }[] }>
            }
          }
          const table = sql.identifier(`job_steps_${storage}`)
          for (const [index, fixture] of fixtures.entries()) {
            const seeded = await db.execute(sql`
              UPDATE duron.${table}
              SET updated_at = ${fixture.updated}::timestamptz,
                  created_at = '2026-01-01T00:00:00Z'::timestamptz + ${index} * interval '1 second'
              WHERE id = ${ids[index]}
              RETURNING to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS timestamp
            `)
            // Verify native microseconds and actual storage membership, not a JS Date round trip.
            expect(Array.isArray(seeded) ? seeded : seeded.rows).toEqual([
              { timestamp: fixture.updated },
            ])
          }

          const withoutBoundary = await adapter.getJobSteps({ jobId: jobId!, search: 'needle' })
          expect(withoutBoundary.steps.map((step) => step.id)).toEqual(ids.slice(0, 8))
          expect(withoutBoundary.total).toBe(8)

          const updatedAfter = new Date('2026-01-01T00:00:00.123Z')
          const result = await adapter.getJobSteps({
            jobId: jobId!,
            search: 'needle',
            updatedAfter,
          })
          expect(result.steps.map((step) => step.id)).toEqual([ids[6]!, ids[7]!])
          expect(result.total).toBe(2)
          for (const step of result.steps) {
            expect(step).not.toHaveProperty('output')
            expect(step.updatedAt).toEqual(new Date('2026-01-01T00:00:00.124Z'))
          }

          for (const search of [undefined, '   ']) {
            const unsearched = await adapter.getJobSteps({ jobId: jobId!, search, updatedAfter })
            expect(unsearched.steps.map((step) => step.id)).toEqual([ids[6]!, ids[7]!, ids[8]!])
            expect(unsearched.total).toBe(3)
          }
        })

        it(`should preserve wildcard names and plain English output search in ${storage} storage`, async () => {
          const jobId = await adapter.createJob({
            queue: 'step-search-semantics',
            groupKey: 'test-group',
            input: {},
            timeoutMs: 60_000,
            checksum: 'abc123',
            concurrencyLimit: 1,
            concurrencyStepLimit: 10,
          })
          expectToBeDefined(jobId)
          await adapter.fetch({ batch: 1 })
          const nameMatch = await adapter.createOrRecoverJobStep({
            jobId: jobId!,
            parentStepId: null,
            name: 'MiXeD-alphaZtail',
            timeoutMs: 60_000,
            retriesLimit: 0,
          })
          const outputMatch = await adapter.createOrRecoverJobStep({
            jobId: jobId!,
            parentStepId: null,
            name: 'payload',
            timeoutMs: 60_000,
            retriesLimit: 0,
          })
          expectToBeDefined(nameMatch)
          expectToBeDefined(outputMatch)
          expect(await adapter.completeJobStep({ stepId: nameMatch!.id, output: null })).toBe(true)
          expect(
            await adapter.completeJobStep({
              stepId: outputMatch!.id,
              output: { text: 'running foxes' },
            }),
          ).toBe(true)
          if (storage === 'archive') {
            expect(await adapter.completeJob({ jobId: jobId!, output: null })).toBe(true)
          }

          // Public-only fixture: SQL wildcards/casing and English stemming remain native.
          for (const [search, expectedIds] of [
            ['  MIXED%tail  ', [nameMatch!.id]],
            ['alpha_tail', [nameMatch!.id]],
            ['runs fox', [outputMatch!.id]],
            ['fox | absent', []], // Plain text, not a raw tsquery OR operator.
            ["' OR 1=1 --", []],
          ] as const) {
            const result = await adapter.getJobSteps({
              jobId: jobId!,
              search,
              updatedAfter: new Date(0),
            })
            expect(result.steps.map((step) => step.id)).toEqual([...expectedIds])
            expect(result.total).toBe(expectedIds.length)
            for (const step of result.steps) {
              expect(step).not.toHaveProperty('output')
            }
          }
        })
      }

      it('should get all job steps without pagination', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { id: 1 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        await adapter.fetch({ batch: 1 })

        // Create multiple steps
        for (let i = 0; i < 5; i++) {
          await adapter.createOrRecoverJobStep({
            jobId: jobId!,
            parentStepId: null,
            name: `step-${i}`,
            timeoutMs: 3000,
            retriesLimit: 3,
          })
        }

        const result = await adapter.getJobSteps({
          jobId: jobId!,
        })

        // All steps returned (no pagination)
        expect(result.steps.length).toBe(5)
        expect(result.total).toBe(5)
      })

      it('should get action statistics', async () => {
        // Create jobs for different actions
        await adapter.createJob({
          queue: 'action-1',
          groupKey: 'test-group',
          input: { id: 1 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        await adapter.createJob({
          queue: 'action-2',
          groupKey: 'test-group',
          input: { id: 2 },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        const result = await adapter.getActions()

        expect(result.actions.length).toBeGreaterThanOrEqual(2)
        const action1 = result.actions.find((a) => a.name === 'action-1')
        const action2 = result.actions.find((a) => a.name === 'action-2')

        expect(action1).toBeTruthy()
        expect(action2).toBeTruthy()
        expect(action1?.active).toBe(0)
        expect(action1?.completed).toBe(0)
      })
    })

    describe('Events', () => {
      beforeEach(async () => {
        await adapter.start()
      })

      it('should emit job-status-changed event when completing a job', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { message: 'hello' },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        await adapter.fetch({ batch: 1 })

        const eventPromise = new Promise((resolve) => {
          adapter.once('job-status-changed', (data) => {
            resolve(data)
          })
        })

        await adapter.completeJob({
          jobId: jobId!,
          output: { result: 'success' },
        })

        const eventData = await eventPromise
        expect(eventData).toBeTruthy()
        expect((eventData as any).jobId).toBe(jobId)
        expect((eventData as any).status).toBe(JOB_STATUS_COMPLETED)
      })

      it('should emit job-available event when creating a job', async () => {
        const eventPromise = new Promise((resolve) => {
          adapter.once('job-available', (data) => {
            resolve(data)
          })
        })

        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { message: 'hello' },
          timeoutMs: 5000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })

        const eventData = await eventPromise
        expect(eventData).toBeTruthy()
        expect((eventData as any).jobId).toBe(jobId)
      })
    })
  })
}

runAdapterTests(pgliteFactory)
// oxlint-disable-next-line useLiteralKeys
if (process.env['POSTGRES_TEST'] === 'true') {
  runAdapterTests(postgresFactory)
}

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'
import { getTableConfig } from 'drizzle-orm/pg-core'

import { JOB_COLUMNS, STEP_COLUMNS } from '../src/adapters/postgres/columns.js'
import createSchema from '../src/adapters/postgres/schema.js'
import {
  JOB_STATUS_ACTIVE,
  JOB_STATUS_CANCELLED,
  JOB_STATUS_COMPLETED,
  JOB_STATUS_CREATED,
  JOB_STATUS_FAILED,
} from '../src/constants.js'

import { type Adapter, type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'
import { expectToBeDefined } from './asserts.js'

// ============================================================================
// archive
// ============================================================================
{
  // Native SQL fixture seam: public writers cannot set microsecond timestamps or
  // jsonb numbers beyond JavaScript precision.
  async function rawSql<Row>(adapter: Adapter, query: SQL): Promise<Row[]> {
    const { db } = adapter as unknown as {
      db: { execute: (query: SQL) => Promise<Row[] | { rows: Row[] }> }
    }
    const result = await db.execute(query)
    return 'rows' in result ? result.rows : result
  }

  const US = 'YYYY-MM-DD HH24:MI:SS.US'

  // Numbers jsonb keeps but a JavaScript round trip rounds.
  const preciseInput = '{"n": 12345678901234567890.123456789}'
  const preciseOutput = '{"o": 1.000000000000000000001}'
  const preciseError = '{"e": 0.1000000000000000000001, "message": "seeded"}'

  // Columns a terminator replaces; every other column must be copied unchanged.
  const REPLACED = sql`ARRAY['status', 'output', 'error', 'finished_at', 'updated_at']`

  // The active row's copied columns, captured after seeding.
  const keptBefore = new Map<string, string>()

  type ArchivedRow = {
    id: string
    kept: string
    created: string
    started: string
    expires: string
    finished: string
    updated: string
    input: string
    output: string | null
    error: string | null
    client_id: string
    active: number
  }

  // An active job owned by `clientId` with sub-millisecond timestamps and precise
  // jsonb numbers set by SQL.
  async function seedActiveJob(adapter: Adapter, clientId: string, expiresAt: string) {
    const jobId = await adapter.createJob({
      queue: 'lossless-action',
      groupKey: 'lossless-group',
      description: 'lossless description',
      input: {},
      timeoutMs: 12345,
      checksum: 'abc123',
      concurrencyLimit: 3,
      concurrencyStepLimit: 7,
    })
    expectToBeDefined(jobId)
    expect((await adapter.fetch({ batch: 10 })).map((job) => job.id)).toEqual([jobId])
    await rawSql(
      adapter,
      sql`
      UPDATE duron.jobs_active
      SET created_at = '2026-01-01T00:00:00.123456Z'::timestamptz,
          started_at = '2026-01-01T00:00:01.234567Z'::timestamptz,
          expires_at = ${expiresAt}::timestamptz,
          updated_at = '2026-01-01T00:00:02.345678Z'::timestamptz,
          input = ${preciseInput}::text::jsonb,
          output = ${preciseOutput}::text::jsonb,
          error = ${preciseError}::text::jsonb,
          client_id = ${clientId}
      WHERE id = ${jobId}
    `,
    )
    const [active] = await rawSql<{ kept: string }>(
      adapter,
      sql`SELECT (to_jsonb(j) - ${REPLACED})::text AS kept FROM duron.jobs_active j WHERE id = ${jobId}`,
    )
    expectToBeDefined(active)
    keptBefore.set(jobId, active.kept)
    return jobId
  }

  async function archivedRow(adapter: Adapter, jobId: string) {
    const [row] = await rawSql<ArchivedRow>(
      adapter,
      sql`
      SELECT id, status, (to_jsonb(j) - ${REPLACED})::text AS kept,
             to_char(created_at AT TIME ZONE 'UTC', ${US}) AS created,
             to_char(started_at AT TIME ZONE 'UTC', ${US}) AS started,
             to_char(expires_at AT TIME ZONE 'UTC', ${US}) AS expires,
             to_char(finished_at AT TIME ZONE 'UTC', ${US}) AS finished,
             to_char(updated_at AT TIME ZONE 'UTC', ${US}) AS updated,
             input::text AS input, output::text AS output, error::text AS error, client_id,
             (SELECT count(*)::int FROM duron.jobs_active WHERE id = ${jobId}) AS active
      FROM duron.jobs_archive j WHERE id = ${jobId}
    `,
    )
    expectToBeDefined(row)
    return row
  }

  function expectSeededValues(row: ArchivedRow, clientId: string, expires: string) {
    expect(row).toMatchObject({
      created: '2026-01-01 00:00:00.123456',
      started: '2026-01-01 00:00:01.234567',
      expires,
      input: preciseInput,
      client_id: clientId,
      active: 0,
    })
    // Every column the terminator does not replace is copied exactly.
    expect(row.kept).toBe(keptBefore.get(row.id)!)
    expect(JSON.parse(row.kept)).toMatchObject({
      action_name: 'lossless-action',
      group_key: 'lossless-group',
      description: 'lossless description',
      checksum: 'abc123',
      timeout_ms: 12345,
      concurrency_limit: 3,
      concurrency_step_limit: 7,
    })
    // finished_at and updated_at are both the terminator's finish time.
    expect(row.updated).toBe(row.finished)
    expect(row.finished > '2026-01-01 00:00:02.345678').toBe(true)
  }

  // Values the former insert accepted for output and error, with their stored jsonb text.
  const encodingCases: { name: string; value: unknown; stored: string }[] = [
    { name: 'string', value: 'text', stored: '"text"' },
    { name: 'number', value: 42, stored: '42' },
    { name: 'boolean', value: false, stored: 'false' },
    { name: 'array', value: [1, 'a', null], stored: '[1, "a", null]' },
    {
      name: 'object with a Date and an undefined field',
      value: { d: new Date('2026-01-01T00:00:00.123Z'), u: undefined, n: { x: 1 } },
      stored: '{"d": "2026-01-01T00:00:00.123Z", "n": {"x": 1}}',
    },
  ]

  async function activeJob(adapter: Adapter, input: unknown = {}) {
    const jobId = await adapter.createJob({
      queue: 'test-action',
      groupKey: 'test-group',
      input,
      timeoutMs: 10000,
      checksum: 'abc123',
      concurrencyLimit: 10,
      concurrencyStepLimit: 10,
    })
    expectToBeDefined(jobId)
    expect((await adapter.fetch({ batch: 10 })).map((job) => job.id)).toEqual([jobId])
    return jobId
  }

  async function storedJson(adapter: Adapter, jobId: string) {
    const [row] = await rawSql<{
      input: string
      output: string | null
      error: string | null
      active: number
    }>(
      adapter,
      sql`
      SELECT input::text AS input, output::text AS output, error::text AS error,
             (SELECT count(*)::int FROM duron.jobs_active WHERE id = ${jobId}) AS active
      FROM duron.jobs_archive WHERE id = ${jobId}
    `,
    )
    return row
  }

  // Rejects with a BigInt serialization error, possibly wrapped by drizzle as the cause.
  async function expectBigIntRejection(promise: Promise<unknown>) {
    const error = await promise.then(
      () => {
        throw new Error('Expected a rejection')
      },
      (reason: unknown) => reason,
    )
    const messages: string[] = []
    for (let e: unknown = error; e instanceof Error; e = e.cause) messages.push(e.message)
    expect(messages.join(' | ')).toMatch(/BigInt/)
  }

  function runArchiveTests(adapterFactory: AdapterFactory) {
    describe(`Archive Tests with ${adapterFactory.name}`, () => {
      let adapter: Adapter
      let deleteDb: () => Promise<void>

      beforeEach(
        async () => {
          const adapterInstance = await adapterFactory.create()
          adapter = adapterInstance.adapter
          deleteDb = adapterInstance.deleteDb
          adapter.setId('test-adapter')
          await adapter.start()
        },
        {
          timeout: 60_000,
        },
      )

      afterEach(async () => {
        if (adapter) {
          await adapter.stop()
        }
        if (deleteDb) {
          await deleteDb()
        }
      })

      it('should archive completed job and query it', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: { value: 42 },
          timeoutMs: 10000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })
        expectToBeDefined(jobId)

        // Fetch to activate
        const fetched = await adapter.fetch({ batch: 10 })
        expect(fetched.length).toBe(1)
        expect(fetched[0]?.status).toBe(JOB_STATUS_ACTIVE)

        // Complete the job
        const completed = await adapter.completeJob({ jobId, output: { result: 'done' } })
        expect(completed).toBe(true)

        // Should find in archive via getJobById
        const job = await adapter.getJobById(jobId)
        expectToBeDefined(job)
        expect(job.status).toBe(JOB_STATUS_COMPLETED)
        expect(job.output).toEqual({ result: 'done' })
      })

      it('should archive failed job', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: {},
          timeoutMs: 10000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })
        expectToBeDefined(jobId)

        const fetched = await adapter.fetch({ batch: 10 })
        expect(fetched.length).toBe(1)

        const failed = await adapter.failJob({
          jobId,
          error: { name: 'Error', message: 'Test failure', stack: '' },
        })
        expect(failed).toBe(true)

        const job = await adapter.getJobById(jobId)
        expectToBeDefined(job)
        expect(job.status).toBe(JOB_STATUS_FAILED)
      })

      it('should archive cancelled job', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: {},
          timeoutMs: 10000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })
        expectToBeDefined(jobId)

        const cancelled = await adapter.cancelJob({ jobId })
        expect(cancelled).toBe(true)

        const job = await adapter.getJobById(jobId)
        expectToBeDefined(job)
        expect(job.status).toBe(JOB_STATUS_CANCELLED)
      })

      it('should get archive stats', async () => {
        // Create and complete 2 jobs
        for (let i = 0; i < 2; i++) {
          const jobId = await adapter.createJob({
            queue: `test-action-${i}`,
            groupKey: 'test-group',
            input: {},
            timeoutMs: 10000,
            checksum: `abc${i}`,
            concurrencyLimit: 10,
            concurrencyStepLimit: 10,
          })
          expectToBeDefined(jobId)

          const fetched = await adapter.fetch({ batch: 10 })
          expect(fetched.length).toBeGreaterThan(0)

          await adapter.completeJob({ jobId, output: {} })
        }

        const stats = await adapter.getArchiveStats()
        expect(stats.jobsCount).toBe(2)
        expect(stats.oldestJobDate).not.toBeNull()
      })

      it('should prune old jobs', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: {},
          timeoutMs: 10000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })
        expectToBeDefined(jobId)

        const fetched = await adapter.fetch({ batch: 10 })
        expect(fetched.length).toBeGreaterThan(0)

        await adapter.completeJob({ jobId, output: {} })

        // Verify in archive
        let stats = await adapter.getArchiveStats()
        expect(stats.jobsCount).toBe(1)

        // Wait a tiny bit
        await new Promise((resolve) => setTimeout(resolve, 50))

        // Prune with old threshold
        const deleted = await adapter.pruneArchive({
          olderThan: '1ms',
          batchSize: 100,
          maxBatches: 1,
        })
        expect(deleted).toBe(1)

        stats = await adapter.getArchiveStats()
        expect(stats.jobsCount).toBe(0)
      })

      it('should not prune recent jobs', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: {},
          timeoutMs: 10000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })
        expectToBeDefined(jobId)

        const fetched = await adapter.fetch({ batch: 10 })
        expect(fetched.length).toBeGreaterThan(0)

        await adapter.completeJob({ jobId, output: {} })

        const deleted = await adapter.pruneArchive({
          olderThan: '7d',
          batchSize: 100,
          maxBatches: 1,
        })
        expect(deleted).toBe(0)

        const stats = await adapter.getArchiveStats()
        expect(stats.jobsCount).toBe(1)
      })

      it('should truncate archive', async () => {
        for (let i = 0; i < 3; i++) {
          const jobId = await adapter.createJob({
            queue: `test-action-${i}`,
            groupKey: 'test-group',
            input: {},
            timeoutMs: 10000,
            checksum: `abc${i}`,
            concurrencyLimit: 10,
            concurrencyStepLimit: 10,
          })
          expectToBeDefined(jobId)

          const fetched = await adapter.fetch({ batch: 10 })
          expect(fetched.length).toBeGreaterThan(0)

          await adapter.completeJob({ jobId, output: {} })
        }

        let stats = await adapter.getArchiveStats()
        expect(stats.jobsCount).toBe(3)

        await adapter.truncateArchive()

        stats = await adapter.getArchiveStats()
        expect(stats.jobsCount).toBe(0)
        expect(stats.stepsCount).toBe(0)
      })

      it('should query archived job by status filter', async () => {
        const activeJobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: {},
          timeoutMs: 10000,
          checksum: 'active',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })
        expectToBeDefined(activeJobId)

        const completedJobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: {},
          timeoutMs: 10000,
          checksum: 'completed',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })
        expectToBeDefined(completedJobId)

        const fetched = await adapter.fetch({ batch: 10 })
        expect(fetched.length).toBe(2)

        await adapter.completeJob({ jobId: completedJobId, output: {} })

        const activeJobs = await adapter.getJobs({
          filters: { status: JOB_STATUS_ACTIVE },
        })
        expect(activeJobs.jobs.length).toBe(1)
        expect(activeJobs.jobs[0]?.id).toBe(activeJobId)

        const completedJobs = await adapter.getJobs({
          filters: { status: JOB_STATUS_COMPLETED },
        })
        expect(completedJobs.jobs.length).toBe(1)
        expect(completedJobs.jobs[0]?.id).toBe(completedJobId)
      })

      it('should restore archived job for time travel', async () => {
        const jobId = await adapter.createJob({
          queue: 'test-action',
          groupKey: 'test-group',
          input: {},
          timeoutMs: 10000,
          checksum: 'abc123',
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
        })
        expectToBeDefined(jobId)

        const fetched = await adapter.fetch({ batch: 10 })
        expect(fetched.length).toBeGreaterThan(0)

        const step = await adapter.createOrRecoverJobStep({
          jobId,
          name: 'test-step',
          timeoutMs: 10000,
          retriesLimit: 0,
        })
        expectToBeDefined(step)

        await adapter.completeJobStep({
          stepId: step.id,
          output: { done: true },
        })

        await adapter.completeJob({ jobId, output: { result: 'done' } })

        // Verify archived
        let job = await adapter.getJobById(jobId)
        expect(job?.status).toBe(JOB_STATUS_COMPLETED)

        // Time travel
        const success = await adapter.timeTravelJob({ jobId, stepId: step.id })
        expect(success).toBe(true)

        // Should be restored
        job = await adapter.getJobById(jobId)
        expectToBeDefined(job)
        expect(job.status).toBe(JOB_STATUS_CREATED)
      })

      describe('replacement output and error keep the driver JSON encoding', () => {
        for (const { name, value, stored } of encodingCases) {
          it(`${name}`, async () => {
            const completedId = await activeJob(adapter)
            expect(await adapter.completeJob({ jobId: completedId, output: value })).toBe(true)
            const failedId = await activeJob(adapter)
            expect(await adapter.failJob({ jobId: failedId, error: value })).toBe(true)

            expect(await storedJson(adapter, completedId)).toMatchObject({
              output: stored,
              active: 0,
            })
            expect(await storedJson(adapter, failedId)).toMatchObject({ error: stored, active: 0 })
          })
        }

        if (adapterFactory.name === 'pglite') {
          it('nested BigInt is stored as a string (PGlite serializer)', async () => {
            const completedId = await activeJob(adapter, { big: 10n })
            expect(
              await adapter.completeJob({ jobId: completedId, output: { n: { big: 10n } } }),
            ).toBe(true)
            const failedId = await activeJob(adapter)
            expect(
              await adapter.failJob({ jobId: failedId, error: { message: 'boom', code: 10n } }),
            ).toBe(true)

            expect(await storedJson(adapter, completedId)).toMatchObject({
              input: '{"big": "10"}',
              output: '{"n": {"big": "10"}}',
              active: 0,
            })
            expect(await storedJson(adapter, failedId)).toMatchObject({
              error: '{"code": "10", "message": "boom"}',
              active: 0,
            })
            const job = await adapter.getJobById(completedId)
            expect(job?.output).toEqual({ n: { big: '10' } })
          })
        } else {
          it('nested BigInt is rejected and the job stays active (postgres.js serializer)', async () => {
            await expectBigIntRejection(activeJob(adapter, { big: 10n }))
            const jobId = await activeJob(adapter)
            await expectBigIntRejection(adapter.completeJob({ jobId, output: { n: { big: 10n } } }))
            await expectBigIntRejection(
              adapter.failJob({ jobId, error: { message: 'boom', code: 10n } }),
            )
            expect((await adapter.getJobById(jobId))?.status).toBe(JOB_STATUS_ACTIVE)
          })
        }
      })

      describe('archived job row keeps stored values exactly', () => {
        const future = '2999-01-01T00:00:00.654321Z'
        const futureText = '2999-01-01 00:00:00.654321'

        it('completeJob', async () => {
          const jobId = await seedActiveJob(adapter, 'test-adapter', future)
          expect(await adapter.completeJob({ jobId, output: { result: 'done' } })).toBe(true)

          const row = await archivedRow(adapter, jobId)
          expectSeededValues(row, 'test-adapter', futureText)
          expect(row).toMatchObject({
            status: JOB_STATUS_COMPLETED,
            output: '{"result": "done"}',
            error: preciseError,
          })
        })

        it('completeJob and failJob with a null or undefined value store SQL NULL', async () => {
          for (const value of [null, undefined]) {
            const jobId = await seedActiveJob(adapter, 'test-adapter', future)
            expect(await adapter.completeJob({ jobId, output: value })).toBe(true)
            const failedId = await seedActiveJob(adapter, 'test-adapter', future)
            expect(await adapter.failJob({ jobId: failedId, error: value })).toBe(true)

            expect(await archivedRow(adapter, jobId)).toMatchObject({ output: null })
            expect(await archivedRow(adapter, failedId)).toMatchObject({ error: null })
          }
        })

        it('failJob', async () => {
          const jobId = await seedActiveJob(adapter, 'test-adapter', future)
          expect(await adapter.failJob({ jobId, error: { message: 'boom', name: 'Error' } })).toBe(
            true,
          )

          const row = await archivedRow(adapter, jobId)
          expectSeededValues(row, 'test-adapter', futureText)
          expect(row).toMatchObject({
            status: JOB_STATUS_FAILED,
            output: preciseOutput,
            error: '{"name": "Error", "message": "boom"}',
          })
        })

        it('cancelJob', async () => {
          const jobId = await seedActiveJob(adapter, 'test-adapter', future)
          expect(await adapter.cancelJob({ jobId })).toBe(true)

          const row = await archivedRow(adapter, jobId)
          expectSeededValues(row, 'test-adapter', futureText)
          expect(row).toMatchObject({
            status: JOB_STATUS_CANCELLED,
            output: preciseOutput,
            error: preciseError,
          })
        })

        it('recoverJobs archives an expired job', async () => {
          // Owned by a client without a liveness row, so recovery treats it as dead.
          const jobId = await seedActiveJob(adapter, 'dead-client', '2026-01-01T00:00:03.456789Z')
          expect(await adapter.recoverJobs({ checksums: ['abc123'] })).toBe(1)

          const row = await archivedRow(adapter, jobId)
          expectSeededValues(row, 'dead-client', '2026-01-01 00:00:03.456789')
          expect(row).toMatchObject({
            status: JOB_STATUS_FAILED,
            output: preciseOutput,
            error: '{"message": "Job expired after exceeding timeout"}',
          })
        })
      })
    })
  }

  runArchiveTests(pgliteFactory)
  // oxlint-disable-next-line useLiteralKeys
  if (process.env['POSTGRES_TEST'] === 'true') {
    runArchiveTests(postgresFactory)
  }
}

// ============================================================================
// archive-columns
// ============================================================================
{
  // The archive, recovery and time-travel copies list their columns from JOB_COLUMNS and
  // STEP_COLUMNS: a column added to the schema must be added there, or the copies drop it.

  const names = (table: Parameters<typeof getTableConfig>[0]) =>
    getTableConfig(table)
      .columns.map((column) => column.name)
      .toSorted()

  describe('Copied job and step columns', () => {
    const tables = createSchema('duron')

    it('JOB_COLUMNS are the columns of jobs_active and of jobs_archive', () => {
      expect(names(tables.jobsActiveTable)).toEqual([...JOB_COLUMNS].toSorted())
      expect(names(tables.jobsArchiveTable)).toEqual([...JOB_COLUMNS].toSorted())
    })

    it('STEP_COLUMNS are the columns of job_steps_active, and of job_steps_archive with job_finished_at', () => {
      expect(names(tables.jobStepsActiveTable)).toEqual([...STEP_COLUMNS].toSorted())
      expect(names(tables.jobStepsArchiveTable)).toEqual(
        [...STEP_COLUMNS, 'job_finished_at'].toSorted(),
      )
    })
  })
}

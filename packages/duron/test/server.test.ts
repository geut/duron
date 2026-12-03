import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'
import { SignJWT } from 'jose'
import { z } from 'zod/mini'

import { defineAction } from '../src/action.js'
import { ActionStatsSchema, JobSchema, JobStepSchema } from '../src/adapters/schemas.js'
import { Client } from '../src/client.js'
import {
  JOB_STATUS_ACTIVE,
  JOB_STATUS_CANCELLED,
  JOB_STATUS_COMPLETED,
  JOB_STATUS_CREATED,
  JOB_STATUS_FAILED,
} from '../src/constants.js'
import {
  CancelJobResponseSchema,
  createServer,
  ErrorResponseSchema,
  GetActionsResponseSchema,
  GetJobStepsResponseSchema,
  GetJobsResponseSchema,
  RetryJobResponseSchema,
} from '../src/server.js'

import { type Adapter, type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'
import { expectToBeDefined } from './asserts.js'

// Helper schemas for JSON responses (dates come as strings in JSON)
const JobResponseSchema = z.extend(JobSchema, {
  expiresAt: z.nullable(z.string()),
  startedAt: z.nullable(z.string()),
  finishedAt: z.nullable(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const JobStepResponseSchema = z.extend(JobStepSchema, {
  startedAt: z.string(),
  finishedAt: z.nullable(z.string()),
  expiresAt: z.nullable(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const JobStepWithoutOutputResponseSchema = z.extend(z.omit(JobStepSchema, { output: true }), {
  startedAt: z.string(),
  finishedAt: z.nullable(z.string()),
  expiresAt: z.nullable(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const GetJobStepsResponseParsedSchema = z.extend(GetJobStepsResponseSchema, {
  steps: z.array(JobStepWithoutOutputResponseSchema),
})

const GetJobsResponseParsedSchema = z.extend(GetJobsResponseSchema, {
  jobs: z.array(JobResponseSchema),
})

const ActionStatsResponseSchema = z.extend(ActionStatsSchema, {
  lastJobCreated: z.nullable(z.string()),
})

const GetActionsResponseParsedSchema = z.extend(GetActionsResponseSchema, {
  actions: z.array(ActionStatsResponseSchema),
})

type JobResponse = z.infer<typeof JobResponseSchema>
type JobStepResponse = z.infer<typeof JobStepResponseSchema>
type GetJobStepsResponse = z.infer<typeof GetJobStepsResponseParsedSchema>
type GetJobsResponse = z.infer<typeof GetJobsResponseParsedSchema>
type GetActionsResponse = z.infer<typeof GetActionsResponseParsedSchema>
type ErrorResponse = z.infer<typeof ErrorResponseSchema>
type CancelJobResponse = z.infer<typeof CancelJobResponseSchema>
type RetryJobResponse = z.infer<typeof RetryJobResponseSchema>

function runServerTests(adapterFactory: AdapterFactory) {
  describe(`Server Tests with ${adapterFactory.name}`, () => {
    let client: Client<any, any>
    let server: ReturnType<typeof createServer>
    let database: Adapter
    let deleteDb: () => Promise<void>

    const testAction = defineAction()({
      name: 'test-action',
      version: '1.0.0',
      input: z.object({
        message: z.string(),
        value: z.optional(z.number()),
      }),
      output: z.object({
        result: z.string(),
      }),
      handler: async (ctx) => {
        await ctx.step('step-1', async () => {
          return { processed: true }
        })
        return {
          result: `Processed: ${ctx.input.message}`,
        }
      },
    })

    const failingAction = defineAction()({
      name: 'failing-action',
      version: '1.0.0',
      input: z.object({
        shouldFail: z.boolean(),
      }),
      output: z.object({
        result: z.string(),
      }),
      handler: async (ctx) => {
        if (ctx.input.shouldFail) {
          throw new Error('Action failed intentionally')
        }
        return { result: 'success' }
      },
    })

    beforeEach(
      async () => {
        const adapterInstance = await adapterFactory.create({})
        deleteDb = adapterInstance.deleteDb
        database = adapterInstance.adapter

        client = new Client({
          database: adapterInstance.adapter,
          actions: {
            testAction,
            failingAction,
          },
          syncPattern: false,
          recoverJobsOnStart: false,
          logger: 'error',
        })

        await client.start()

        server = createServer({
          client,
        })
      },
      {
        timeout: 60_000,
      },
    )

    afterEach(async () => {
      if (client) {
        await client.stop()
      }
      if (deleteDb) {
        await deleteDb()
      }
    })

    describe('GET /api/jobs/:id', () => {
      it('should get a job by ID', async () => {
        const jobId = await client.runAction('testAction', {
          message: 'Server test',
          value: 42,
        })

        const response = await server.handle(new Request(`http://localhost/api/jobs/${jobId}`))
        expect(response.status).toBe(200)

        const job = JobResponseSchema.parse(await response.json()) as JobResponse

        expect(job.id).toBe(jobId)
        expect(job.actionName).toBe('test-action')
        expect(job.status).toBe(JOB_STATUS_CREATED)
        expect(job.input).toEqual({ message: 'Server test', value: 42 })
      })

      it('should return 404 for non-existent job', async () => {
        const response = await server.handle(
          new Request('http://localhost/api/jobs/123e4567-e89b-12d3-a456-426614174000'),
        )
        expect(response.status).toBe(404)

        const error = ErrorResponseSchema.parse(await response.json()) as ErrorResponse
        expect(error.error).toBe('Not found')
      })
    })

    describe('GET /api/jobs/:id/steps', () => {
      it('should expose the same nonpaginated filtered step contract through Client and REST', async () => {
        const jobId = await client.runAction('testAction', { message: 'Step list contract' })
        await client.fetch({ batchSize: 1 })
        expect((await client.waitForJob(jobId, { timeout: 5000 }))?.status).toBe(
          JOB_STATUS_COMPLETED,
        )

        const outputMatches = await client.getJobSteps({ jobId, search: 'processed' })
        expect(outputMatches.steps.map((step) => step.name)).toEqual(['step-1'])
        expect(outputMatches.total).toBe(1)
        expect(outputMatches.steps[0]).not.toHaveProperty('output')
        const boundary = outputMatches.steps[0]!.updatedAt

        for (const search of ['processed', 'step-1']) {
          for (const updatedAfter of [new Date(0), boundary]) {
            const expectedTotal = updatedAfter === boundary ? 0 : 1
            const direct = await client.getJobSteps({ jobId, search, updatedAfter })
            expect(Object.keys(direct).toSorted()).toEqual(['steps', 'total'])
            expect(direct.total).toBe(expectedTotal)
            expect(direct.steps.map((step) => step.name)).toEqual(expectedTotal ? ['step-1'] : [])

            const query = new URLSearchParams({ search, fUpdatedAfter: updatedAfter.toISOString() })
            const response = await server.handle(
              new Request(`http://localhost/api/jobs/${jobId}/steps?${query}`),
            )
            expect(response.status).toBe(200)
            // Check the raw response: schema parsing could hide extra pagination/output fields.
            const body = (await response.json()) as {
              steps: Record<string, unknown>[]
              total: number
            }
            expect(body).toEqual(JSON.parse(JSON.stringify(direct)))
            expect(Object.keys(body).toSorted()).toEqual(['steps', 'total'])
            for (const step of body.steps) {
              expect(step).not.toHaveProperty('output')
            }
          }
        }
      })
    })

    describe('GET /api/jobs', () => {
      it('should serve global listing pages with output and serialized dates (seeded creation times)', async () => {
        const ids: string[] = []
        for (let index = 0; index < 6; index++) {
          ids.push(await client.runAction('testAction', { message: `Listing ${index}` }))
        }
        expect((await database.fetch({ batch: 6 })).length).toBe(6)
        const { db } = database as unknown as { db: { execute: (query: SQL) => Promise<unknown> } }
        for (const [index, id] of ids.entries()) {
          const storage = index % 2 === 0 ? 'active' : 'archive'
          if (storage === 'archive') {
            expect(
              await database.completeJob({ jobId: id, output: { result: `Saved ${index}` } }),
            ).toBe(true)
          }
          await db.execute(sql`UPDATE duron.${sql.identifier(`jobs_${storage}`)}
            SET created_at = ${`2026-01-0${6 - index}T00:00:00Z`}::timestamptz
            WHERE id = ${id}`)
        }
        for (let page = 1; page <= 4; page++) {
          const response = await server.handle(
            new Request(`http://localhost/api/jobs?page=${page}&pageSize=2&sort=createdAt:desc`),
          )
          expect(response.status).toBe(200)
          const result = GetJobsResponseParsedSchema.parse(await response.json())
          expect(result.jobs.map((job) => job.id)).toEqual(ids.slice((page - 1) * 2, page * 2))
          expect(result).toMatchObject({ total: 6, page, pageSize: 2 })
          for (const job of result.jobs) {
            const index = ids.indexOf(job.id)
            expect(job.input).toEqual({ message: `Listing ${index}` })
            expect(job.output).toEqual(index % 2 === 0 ? null : { result: `Saved ${index}` })
            expect(job.status).toBe(index % 2 === 0 ? JOB_STATUS_ACTIVE : JOB_STATUS_COMPLETED)
            expect(job.createdAt).toBe(`2026-01-0${6 - index}T00:00:00.000Z`)
            if (index % 2 !== 0) expect(typeof job.durationMs).toBe('number')
            expect(job).not.toHaveProperty('steps')
          }
        }
      })

      it('should filter jobs by status', async () => {
        const jobId1 = await client.runAction('testAction', {
          message: 'Job 1',
        })

        await client.runAction('testAction', {
          message: 'Job 2',
        })

        // Process first job
        await client.fetch({ batchSize: 10 })
        await new Promise((resolve) => setTimeout(resolve, 500))

        const response = await server.handle(
          new Request(`http://localhost/api/jobs?fStatus=${JOB_STATUS_COMPLETED}`),
        )
        expect(response.status).toBe(200)

        const result = GetJobsResponseParsedSchema.parse(await response.json()) as GetJobsResponse

        expect(result.jobs.length).toBeGreaterThan(0)
        expect(result.jobs.some((job) => job.id === jobId1)).toBe(true)
      })

      it('should filter jobs by action name', async () => {
        await client.runAction('testAction', {
          message: 'Test action',
        })

        await client.runAction('failingAction', {
          shouldFail: false,
        })

        const response = await server.handle(
          new Request('http://localhost/api/jobs?fActionName=test-action'),
        )
        expect(response.status).toBe(200)

        const result = GetJobsResponseParsedSchema.parse(await response.json()) as GetJobsResponse

        expect(result.jobs.length).toBeGreaterThan(0)
        expect(result.jobs.every((job) => job.actionName === 'test-action')).toBe(true)
      })

      it('should filter jobs by multiple statuses', async () => {
        const completedId = await client.runAction('testAction', { message: 'Job 1' })
        const failedId = await client.runAction('failingAction', { shouldFail: true })
        await client.fetch({ batchSize: 10 })
        expect((await client.waitForJob(completedId, { timeout: 5000 }))?.status).toBe(
          JOB_STATUS_COMPLETED,
        )
        expect((await client.waitForJob(failedId, { timeout: 5000 }))?.status).toBe(
          JOB_STATUS_FAILED,
        )
        // Left in the created state: the filter must exclude it.
        await client.runAction('testAction', { message: 'Job 3' })

        const response = await server.handle(
          new Request(
            `http://localhost/api/jobs?fStatus=${JOB_STATUS_COMPLETED}&fStatus=${JOB_STATUS_FAILED}`,
          ),
        )
        expect(response.status).toBe(200)

        const result = GetJobsResponseParsedSchema.parse(await response.json()) as GetJobsResponse

        expect(result.jobs.map((job) => job.id).toSorted()).toEqual(
          [completedId, failedId].toSorted(),
        )
      })

      it('should filter jobs by date range (seeded creation times)', async () => {
        const ids = [
          await client.runAction('testAction', { message: 'Before range' }),
          await client.runAction('testAction', { message: 'In range' }),
          await client.runAction('testAction', { message: 'After range' }),
        ]
        const { db } = database as unknown as { db: { execute: (query: SQL) => Promise<unknown> } }
        for (const [index, id] of ids.entries()) {
          await db.execute(sql`UPDATE duron.jobs_active
            SET created_at = ${`2026-01-0${index * 2 + 1}T00:00:00Z`}::timestamptz
            WHERE id = ${id}`)
        }

        const response = await server.handle(
          new Request(
            'http://localhost/api/jobs?fCreatedAt=2026-01-02T00:00:00.000Z,2026-01-04T00:00:00.000Z',
          ),
        )
        expect(response.status).toBe(200)

        const result = GetJobsResponseParsedSchema.parse(await response.json()) as GetJobsResponse

        expect(result.jobs.map((job) => job.id)).toEqual([ids[1]!])
      })
    })

    describe('GET /api/steps/:id', () => {
      it('should get a step by ID', async () => {
        const jobId = await client.runAction('testAction', {
          message: 'Get step',
        })

        await client.fetch({ batchSize: 10 })
        await new Promise((resolve) => setTimeout(resolve, 500))

        // Get steps first to find a step ID
        const stepsResponse = await server.handle(
          new Request(`http://localhost/api/jobs/${jobId}/steps`),
        )
        const stepsResult = GetJobStepsResponseParsedSchema.parse(
          await stepsResponse.json(),
        ) as GetJobStepsResponse

        expectToBeDefined(stepsResult.steps[0])

        const stepId = stepsResult.steps[0]!.id

        const response = await server.handle(new Request(`http://localhost/api/steps/${stepId}`))
        expect(response.status).toBe(200)

        const step = JobStepResponseSchema.parse(await response.json()) as JobStepResponse

        expect(step.id).toBe(stepId)
        expect(step.jobId).toBe(jobId)
        expect(step.name).toBe('step-1')
      })

      it('should return 404 for non-existent step', async () => {
        const response = await server.handle(
          new Request('http://localhost/api/steps/123e4567-e89b-12d3-a456-426614174000'),
        )
        expect(response.status).toBe(404)

        const error = ErrorResponseSchema.parse(await response.json()) as ErrorResponse
        expect(error.error).toBe('Not found')
      })
    })

    describe('POST /api/jobs/:id/cancel', () => {
      it('should cancel a job', async () => {
        const jobId = await client.runAction('testAction', {
          message: 'Cancel me',
        })

        const response = await server.handle(
          new Request(`http://localhost/api/jobs/${jobId}/cancel`, {
            method: 'POST',
          }),
        )

        expect(response.status).toBe(200)

        const result = CancelJobResponseSchema.parse(await response.json()) as CancelJobResponse

        expect(result.success).toBe(true)
        expect(result.message).toContain(jobId)

        // Verify job is cancelled
        const jobResponse = await server.handle(new Request(`http://localhost/api/jobs/${jobId}`))
        const job = JobResponseSchema.parse(await jobResponse.json()) as JobResponse

        expect(job.status).toBe(JOB_STATUS_CANCELLED)
      })

      it('should handle cancelling non-existent job', async () => {
        const response = await server.handle(
          new Request('http://localhost/api/jobs/123e4567-e89b-12d3-a456-426614174000/cancel', {
            method: 'POST',
          }),
        )

        // Should still return success (idempotent operation)
        expect(response.status).toBe(200)
      })
    })

    describe('POST /api/jobs/:id/retry', () => {
      it('should retry a failed job', async () => {
        const jobId = await client.runAction('failingAction', {
          shouldFail: true,
        })

        await client.fetch({ batchSize: 10 })
        await new Promise((resolve) => setTimeout(resolve, 500))

        // Verify job failed
        const jobBefore = await client.getJobById(jobId)
        expect(jobBefore?.status).toBe(JOB_STATUS_FAILED)

        const response = await server.handle(
          new Request(`http://localhost/api/jobs/${jobId}/retry`, {
            method: 'POST',
          }),
        )

        expect(response.status).toBe(200)

        const result = RetryJobResponseSchema.parse(await response.json()) as RetryJobResponse

        expect(result.success).toBe(true)
        expect(result.newJobId).toBeTruthy()
        expect(result.newJobId).not.toBe(jobId)

        // Verify new job was created
        const newJobResponse = await server.handle(
          new Request(`http://localhost/api/jobs/${result.newJobId}`),
        )
        const newJob = JobResponseSchema.parse(await newJobResponse.json()) as JobResponse

        expect(newJob.status).toBe(JOB_STATUS_CREATED)
        expect(newJob.input).toEqual({ shouldFail: true })
      })

      it('should return error for non-retryable job', async () => {
        const jobId = await client.runAction('testAction', {
          message: 'Not failed',
        })

        const response = await server.handle(
          new Request(`http://localhost/api/jobs/${jobId}/retry`, {
            method: 'POST',
          }),
        )

        // Should return error since job is not in failed state
        expect(response.status).toBe(500)

        const error = ErrorResponseSchema.parse(await response.json()) as ErrorResponse
        expect(error.error).toBe('Internal server error')
      })
    })

    describe('GET /api/actions', () => {
      it('should get action statistics', async () => {
        await client.runAction('testAction', {
          message: 'Stats',
        })

        await client.runAction('failingAction', {
          shouldFail: false,
        })

        const response = await server.handle(new Request('http://localhost/api/actions'))
        expect(response.status).toBe(200)

        const result = GetActionsResponseParsedSchema.parse(
          await response.json(),
        ) as GetActionsResponse

        expect(result.actions).toBeInstanceOf(Array)
        expect(result.actions.length).toBeGreaterThanOrEqual(2)

        const testActionStats = result.actions.find((a) => a.name === 'test-action')
        const failingActionStats = result.actions.find((a) => a.name === 'failing-action')

        expect(testActionStats).toBeTruthy()
        expect(failingActionStats).toBeTruthy()
      })
    })

    describe('Error Handling', () => {
      it('should handle validation errors', async () => {
        const response = await server.handle(new Request('http://localhost/api/jobs?page=invalid'))
        expect(response.status).toBe(400)
      })

      it('should handle invalid query parameters', async () => {
        const response = await server.handle(
          new Request('http://localhost/api/jobs?pageSize=10000'),
        ) // Exceeds max
        expect(response.status).toBe(400)
      })
    })

    describe('Authentication', () => {
      const credentials = { email: 'admin@example.com', password: 'secret' }

      function createAuthServer() {
        return createServer({
          client,
          login: {
            jwtSecret: 'test-jwt-secret',
            onLogin: async ({ email, password }) =>
              email === credentials.email && password === credentials.password,
          },
        })
      }

      async function login(app: ReturnType<typeof createAuthServer>) {
        const response = await app.handle(
          new Request('http://localhost/api/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(credentials),
          }),
        )
        expect(response.status).toBe(200)
        return (await response.json()) as { accessToken: string; refreshToken: string }
      }

      function getActions(app: ReturnType<typeof createAuthServer>, token?: string) {
        return app.handle(
          new Request('http://localhost/api/actions', {
            headers: token ? { authorization: `Bearer ${token}` } : {},
          }),
        )
      }

      it('rejects a request without a token', async () => {
        const app = createAuthServer()
        expect((await getActions(app)).status).toBe(401)
      })

      it('accepts an access token on a protected route', async () => {
        const app = createAuthServer()
        const { accessToken } = await login(app)
        expect((await getActions(app, accessToken)).status).toBe(200)
      })

      it('rejects a refresh token on a protected route', async () => {
        const app = createAuthServer()
        const { refreshToken } = await login(app)
        expect((await getActions(app, refreshToken)).status).toBe(401)
        const jobResponse = await app.handle(
          new Request(`http://localhost/api/jobs/${crypto.randomUUID()}`, {
            headers: { authorization: `Bearer ${refreshToken}` },
          }),
        )
        expect(jobResponse.status).toBe(401)
      })

      it('rejects a token signed with another algorithm or without the access type', async () => {
        const app = createAuthServer()
        const secret = new TextEncoder().encode('test-jwt-secret')
        const sign = (payload: Record<string, unknown>, alg: string) =>
          new SignJWT(payload)
            .setProtectedHeader({ alg })
            .setIssuedAt()
            .setExpirationTime('1h')
            .sign(secret)

        // The control: the same secret and claims with HS256 is accepted.
        const valid = await sign({ email: credentials.email, type: 'access' }, 'HS256')
        expect((await getActions(app, valid)).status).toBe(200)

        const hs512 = await sign({ email: credentials.email, type: 'access' }, 'HS512')
        expect((await getActions(app, hs512)).status).toBe(401)
        const untyped = await sign({ email: credentials.email }, 'HS256')
        expect((await getActions(app, untyped)).status).toBe(401)
        const noEmail = await sign({ email: 42, type: 'access' }, 'HS256')
        expect((await getActions(app, noEmail)).status).toBe(401)
      })

      it('exchanges only a refresh token for a new access token', async () => {
        const app = createAuthServer()
        const { accessToken, refreshToken } = await login(app)

        const refresh = (token: string) =>
          app.handle(
            new Request('http://localhost/api/refresh', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ refreshToken: token }),
            }),
          )

        const refreshed = await refresh(refreshToken)
        expect(refreshed.status).toBe(200)
        const { accessToken: newAccessToken } = (await refreshed.json()) as {
          accessToken: string
        }
        expect((await getActions(app, newAccessToken)).status).toBe(200)

        expect((await refresh(accessToken)).status).toBe(401)
      })
    })

    describe('Client-Server Integration', () => {
      it('should process job via client and check status via server', async () => {
        const jobId = await client.runAction('testAction', {
          message: 'Process and check',
        })

        await client.fetch({ batchSize: 10 })
        await new Promise((resolve) => setTimeout(resolve, 500))

        const response = await server.handle(new Request(`http://localhost/api/jobs/${jobId}`))
        const job = JobResponseSchema.parse(await response.json()) as JobResponse

        expect(job.status).toBe(JOB_STATUS_COMPLETED)
        expect(job.output).toEqual({ result: 'Processed: Process and check' })
      })

      it('should retry job via server and process via client', async () => {
        const jobId = await client.runAction('failingAction', {
          shouldFail: true,
        })

        await client.fetch({ batchSize: 10 })
        await new Promise((resolve) => setTimeout(resolve, 500))

        const retryResponse = await server.handle(
          new Request(`http://localhost/api/jobs/${jobId}/retry`, {
            method: 'POST',
          }),
        )
        const retryResult = RetryJobResponseSchema.parse(
          await retryResponse.json(),
        ) as RetryJobResponse

        const newJobId = retryResult.newJobId

        // Process the retried job
        await client.fetch({ batchSize: 10 })
        await new Promise((resolve) => setTimeout(resolve, 500))

        const newJob = await client.getJobById(newJobId)
        // The retried job should still fail since shouldFail is true
        expect(newJob?.status).toBe(JOB_STATUS_FAILED)
      })
    })
  })
}

runServerTests(pgliteFactory)
// oxlint-disable-next-line useLiteralKeys
if (process.env['POSTGRES_TEST'] === 'true') {
  runServerTests(postgresFactory)
}

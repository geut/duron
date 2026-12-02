import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

import { z } from 'zod/mini'

import { defineAction } from '../src/action.js'
import { Client } from '../src/client.js'

import { type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'

function runSqlInjectionTests(adapterFactory: AdapterFactory) {
  describe(`SQL Injection Tests with ${adapterFactory.name}`, () => {
    let client: Client<any, any>
    let deleteDb: () => Promise<void>

    const testAction = defineAction()({
      name: 'test-action',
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

    beforeEach(
      async () => {
        const adapterInstance = await adapterFactory.create({})
        deleteDb = adapterInstance.deleteDb

        client = new Client({
          database: adapterInstance.adapter,
          actions: {
            testAction,
          },
          syncPattern: false,
          recoverJobsOnStart: false,
          logger: 'error',
        })

        await client.start()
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

    describe('Finding #1: SQL injection via groupKey array filter', () => {
      it('should safely handle groupKey with SQL injection attempt (single quote)', async () => {
        const jobId = await client.runAction('testAction', {
          message: 'normal job',
        })

        // The single quote would break out of an interpolated string literal.
        const maliciousGroupKey = "'; DROP TABLE jobs_active; --"

        // The value is compared as data: nothing matches it, and the table is intact.
        const result = await client.getJobs({
          filters: {
            groupKey: [maliciousGroupKey],
          },
        })
        expect(result.jobs).toEqual([])
        expect(result.total).toBe(0)

        const normalResult = await client.getJobs({ filters: {} })
        expect(normalResult.jobs.map((job) => job.id)).toEqual([jobId])
      })

      it('should safely handle groupKey with SQL injection attempt (escape characters)', async () => {
        await client.runAction('testAction', {
          message: 'test job',
        })

        // Each pattern would match every job if it were interpolated into the SQL.
        const maliciousKeys = [
          "test' OR '1'='1",
          "test') OR ('1'='1",
          "test'; SELECT * FROM users; --",
          "test' UNION SELECT null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null --",
        ]

        for (const maliciousKey of maliciousKeys) {
          const result = await client.getJobs({
            filters: {
              groupKey: [maliciousKey],
            },
          })
          expect(result.jobs).toEqual([])
          expect(result.total).toBe(0)
        }
      })
    })

    describe('Finding #2: SQL injection via inputFilter/outputFilter JSONB', () => {
      it('should safely handle inputFilter with single quote in string value', async () => {
        // Create a job with input containing a single quote
        await client.runAction('testAction', {
          message: "it's a test",
        })

        // Filter using a value with a single quote: it must match the stored input.
        const result = await client.getJobs({
          filters: {
            inputFilter: {
              message: "it's",
            },
          },
        })

        expect(result.jobs.length).toBe(1)
        expect(result.jobs[0]!.input.message).toBe("it's a test")
      })

      it('should safely handle inputFilter with SQL injection in JSONB value', async () => {
        const jobId = await client.runAction('testAction', {
          message: 'normal message',
        })

        // SQL injection attempt via JSONB filter value
        const result = await client.getJobs({
          filters: {
            inputFilter: {
              message: "'; DROP TABLE jobs_active; --",
            },
          },
        })
        expect(result.jobs).toEqual([])
        expect(result.total).toBe(0)

        // The table is intact.
        const normalResult = await client.getJobs({ filters: {} })
        expect(normalResult.jobs.map((job) => job.id)).toEqual([jobId])
      })

      // The outputFilter uses the same JSONB condition builder as inputFilter.
    })
  })
}

describe('SQL Injection Tests', () => {
  runSqlInjectionTests(pgliteFactory)
  // oxlint-disable-next-line useLiteralKeys
  if (process.env['POSTGRES_TEST'] === 'true') {
    runSqlInjectionTests(postgresFactory)
  }
})

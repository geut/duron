import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

import { z } from 'zod/mini'

import { defineAction } from '../src/action.js'
import { Client } from '../src/client.js'
import { JOB_STATUS_ACTIVE } from '../src/constants.js'

import { type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'

function runDeleteJobsSafetyTests(adapterFactory: AdapterFactory) {
  describe(`Delete Jobs Safety Tests with ${adapterFactory.name}`, () => {
    let client: Client<any, any>
    let deleteDb: () => Promise<void>
    // Holds every running handler, so a claimed job stays active until the test releases it.
    let handlers: PromiseWithResolvers<void>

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
        await handlers.promise
        return { result: `Processed: ${ctx.input.message}` }
      },
    })

    beforeEach(
      async () => {
        handlers = Promise.withResolvers<void>()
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
      handlers?.resolve()
      if (client) {
        await client.stop()
      }
      if (deleteDb) {
        await deleteDb()
      }
    })

    // Claims one queued job; its handler holds it active.
    async function claimOne(): Promise<string> {
      const claimed = await client.fetch({ batchSize: 1 })
      expect(claimed).toHaveLength(1)
      expect((await client.getJobById(claimed[0]!.id))?.status).toBe(JOB_STATUS_ACTIVE)
      return claimed[0]!.id
    }

    describe('Finding #3: Bulk DELETE cannot destroy running jobs', () => {
      it('should not delete active jobs when DELETE /jobs is called with no filters', async () => {
        const jobIds: string[] = []
        for (let i = 0; i < 3; i++) {
          jobIds.push(await client.runAction('testAction', { message: `job ${i}` }))
        }
        const activeId = await claimOne()

        // Delete ALL jobs with no filters (the dangerous case): only the queued ones go.
        expect(await client.deleteJobs({})).toBe(2)

        expect((await client.getJobById(activeId))?.status).toBe(JOB_STATUS_ACTIVE)
        for (const jobId of jobIds.filter((id) => id !== activeId)) {
          expect(await client.getJobById(jobId)).toBeNull()
        }
      })

      it('should not delete active jobs even when status filter explicitly includes active', async () => {
        await client.runAction('testAction', { message: 'active job' })
        const activeId = await claimOne()

        expect(await client.deleteJobs({ filters: { status: ['active'] } })).toBe(0)

        expect((await client.getJobById(activeId))?.status).toBe(JOB_STATUS_ACTIVE)
      })
    })
  })
}

describe('Delete Jobs Safety Tests', () => {
  runDeleteJobsSafetyTests(pgliteFactory)
  // oxlint-disable-next-line useLiteralKeys
  if (process.env['POSTGRES_TEST'] === 'true') {
    runDeleteJobsSafetyTests(postgresFactory)
  }
})

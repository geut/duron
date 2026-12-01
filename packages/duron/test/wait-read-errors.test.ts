import { describe, expect, it } from 'bun:test'

import { defineAction } from '../src/action.js'
import { Client } from '../src/client.js'
import { WaitReadFailedError, WaitReadTimeoutError } from '../src/errors.js'

import { pgliteFactory, postgresFactory } from './adapters.js'

// runActionAndWait's first wait read can expire (waitReadTimeout) or fail while the job
// exists. That must surface as a wait-read error, not as "Job not found".

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`runActionAndWait initial wait read with ${factory.name}`, () => {
    for (const fault of ['expires', 'fails'] as const) {
      it(`rejects with a wait-read error, not "Job not found", when the read ${fault}`, async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        const action = defineAction()({ name: 'slow-read', handler: async () => ({}) })
        const client = new Client({
          database: adapter,
          actions: { action },
          // Nothing claims the job: it stays created while the caller waits.
          syncPattern: false,
          recoverJobsOnStart: false,
          waitReadTimeout: 40,
          logger: 'silent',
        })
        const status = adapter.getJobStatus.bind(adapter)
        const release = Promise.withResolvers<void>()
        adapter.getJobStatus = async (id) => {
          if (fault === 'fails') throw new Error('injected status read failure')
          await release.promise
          return status(id)
        }
        try {
          expect(await client.start()).toBe(true)
          const error = await client.runActionAndWait('action', {}, { timeout: 10_000 }).then(
            () => null,
            (reason: unknown) => reason,
          )
          release.resolve()
          if (fault === 'expires') {
            expect(error).toBeInstanceOf(WaitReadTimeoutError)
            expect((error as Error).message).toContain('40ms')
          } else {
            expect(error).toBeInstanceOf(WaitReadFailedError)
            expect(((error as Error).cause as Error).message).toBe('injected status read failure')
          }
          expect((error as Error).message).not.toBe('Job not found')
          // The job exists: the caller's read gave up, the job did not disappear.
          const jobs = await adapter.getJobs({ filters: { actionName: 'slow-read' } })
          expect(jobs.total).toBe(1)
        } finally {
          release.resolve()
          await client.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      }, 20_000)
    }
  })
}

describe('runActionAndWait while the Client stops', () => {
  it('rejects with the stop-gate refusal, not "Job not found"', async () => {
    const instance = await pgliteFactory.create()
    const action = defineAction()({ name: 'unclaimed', handler: async () => ({}) })
    const client = new Client({
      database: instance.adapter,
      actions: { action },
      syncPattern: false,
      recoverJobsOnStart: false,
      logger: 'silent',
    })
    try {
      expect(await client.start()).toBe(true)
      const waiting = client.runActionAndWait('action', {}).then(
        () => null,
        (error: unknown) => error,
      )
      // The job is created and the wait is pending (nothing claims the job).
      const end = performance.now() + 5_000
      while ((await instance.adapter.getJobs()).total === 0 && performance.now() < end) {
        await Bun.sleep(10)
      }
      await Bun.sleep(50)
      expect(await client.stop()).toBe(true)
      expect(((await waiting) as Error).message).toBe('Lifecycle is not accepting work')
    } finally {
      await client.stop().catch(() => undefined)
      await instance.deleteDb()
    }
  }, 20_000)
})

import { describe, expect, it, spyOn } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'

import { Client } from '../src/client.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

const jobOptions = {
  queue: 'wait-test',
  groupKey: 'wait-test',
  input: { requested: true },
  timeoutMs: 30_000,
  checksum: 'wait-test',
  concurrencyLimit: 1,
  concurrencyStepLimit: 1,
}

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Wait reconciliation with ${factory.name}`, () => {
    it('discovers real recovery-produced failure without an event or worker fetch (seeded expiry)', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as Adapter & {
        db: { execute: (query: SQL) => Promise<unknown> }
      }
      const client = new Client({
        database: adapter,
        syncPattern: false,
        pullInterval: 20,
        logger: 'silent',
      })
      const initial = Promise.withResolvers<void>()
      const status = adapter.getJobStatus.bind(adapter)
      adapter.getJobStatus = async (id) => {
        const result = await status(id)
        initial.resolve()
        return result
      }
      try {
        await client.start()
        const id = (await adapter.createJob(jobOptions))!
        expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([id])
        const fetch = spyOn(adapter, 'fetch')
        const events: unknown[] = []
        adapter.on('job-status-changed', (event) => events.push(event))
        const waiting = client.waitForJob(id, { timeout: 1000 })
        await initial.promise
        // Seed only ownership/expiry; actual recovery executes its native archival path.
        await adapter.db.execute(sql`UPDATE duron.jobs_active
          SET client_id = 'wait-dead-owner', expires_at = now() - interval '1 minute'
          WHERE id = ${id}`)
        expect(await adapter.recoverJobs({ checksums: ['wait-test'] })).toBe(1)
        expect(await waiting).toMatchObject({
          id,
          status: 'failed',
          error: { message: expect.any(String) },
        })
        expect(events).toEqual([])
        expect(fetch).not.toHaveBeenCalled()
        fetch.mockRestore()
      } finally {
        await client.stop()
        await instance.deleteDb()
      }
    })

    for (const terminal of ['completed', 'failed', 'cancelled'] as const) {
      it(`discovers retained ${terminal} detail after hint loss without actions or worker fetch`, async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as Adapter & {
          _notify: (event: string, payload: unknown) => Promise<void>
        }
        const client = new Client({
          database: adapter,
          syncPattern: terminal === 'completed' ? 'hybrid' : false,
          pullInterval: 20,
          logger: 'silent',
        })
        const initial = Promise.withResolvers<void>()
        const status = adapter.getJobStatus.bind(adapter)
        adapter.getJobStatus = async (id) => {
          const result = await status(id)
          initial.resolve()
          return result
        }
        const fetch = spyOn(adapter, 'fetch')
        // Injected loss at the notification boundary; mutation and reads use real SQL.
        const notify = adapter._notify.bind(adapter)
        adapter._notify = async (event, payload) => {
          if (event !== 'job-status-changed') await notify(event, payload)
        }
        try {
          await client.start()
          const id = (await adapter.createJob(jobOptions))!
          // Explicit fixture claim, before observing the actionless Client's behavior.
          await adapter.fetch({ batch: 1 })
          fetch.mockClear()
          const waiting = client.waitForJob(id, { timeout: 500 })
          await initial.promise
          expect(
            terminal === 'completed'
              ? await adapter.completeJob({ jobId: id, output: { saved: true } })
              : terminal === 'failed'
                ? await adapter.failJob({ jobId: id, error: { message: 'retained failure' } })
                : await adapter.cancelJob({ jobId: id }),
          ).toBe(true)
          expect(await waiting).toEqual({
            id,
            actionName: 'wait-test',
            groupKey: 'wait-test',
            description: null,
            status: terminal,
            input: { requested: true },
            output: terminal === 'completed' ? { saved: true } : null,
            error: terminal === 'failed' ? { message: 'retained failure' } : null,
          })
          expect(fetch).not.toHaveBeenCalled()
        } finally {
          await client.stop()
          fetch.mockRestore()
          await instance.deleteDb()
        }
      })
    }
  })
}

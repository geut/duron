import { describe, expect, it } from 'bun:test'

import { Client } from '../src/client.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Wait cancellation with ${factory.name}`, () => {
    for (const stage of ['status', 'detail'] as const) {
      for (const boundary of ['timeout', 'abort', 'stop'] as const) {
        it(`keeps ${boundary} reachable during ${stage} and omits obsolete next stages`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter as Adapter & {
            _notify: (event: string, data: unknown) => Promise<void>
          }
          const client = new Client({ database: adapter, syncPattern: false, logger: 'silent' })
          const entered = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          const abort = new AbortController()
          const notify = adapter._notify.bind(adapter)
          adapter._notify = async (event, data) => {
            if (event !== 'job-status-changed') await notify(event, data)
          }
          const status = adapter.getJobStatus.bind(adapter)
          const detail = adapter.getJobById.bind(adapter)
          let detailCalls = 0
          let settlements = 0
          adapter.getJobStatus = async (id) => {
            const result = await status(id)
            if (stage === 'status') {
              entered.resolve()
              await release.promise
            }
            return result
          }
          adapter.getJobById = async (id) => {
            detailCalls++
            const result = await detail(id)
            if (stage === 'detail') {
              entered.resolve()
              await release.promise
            }
            return result
          }
          let stopping: Promise<boolean> | undefined
          try {
            await client.start()
            const id = (await adapter.createJob({
              queue: 'cancellation',
              groupKey: 'cancellation',
              input: {},
              timeoutMs: 30000,
              checksum: 'cancellation',
              concurrencyLimit: 1,
              concurrencyStepLimit: 1,
            }))!
            await adapter.cancelJob({ jobId: id })
            const waiting = client
              .waitForJob(id, { signal: abort.signal, timeout: boundary === 'timeout' ? 80 : 2000 })
              .then((result) => {
                settlements++
                return result
              })
            await entered.promise
            if (boundary === 'abort') abort.abort()
            if (boundary === 'stop') stopping = client.stop()
            expect(await waiting).toBeNull()
            expect(settlements).toBe(1)
            release.resolve()
            await (stopping ?? client.stop())
            expect(settlements).toBe(1)
            expect(detailCalls).toBe(stage === 'detail' ? 1 : 0)
          } finally {
            abort.abort()
            release.resolve()
            await stopping
            await client.stop()
            await instance.deleteDb()
          }
        })
      }
    }
  })
}

import { describe, expect, it } from 'bun:test'

import { Client } from '../src/client.js'

import { pgliteFactory, postgresFactory } from './adapters.js'

const jobOptions = {
  queue: 'wait-results',
  groupKey: 'wait-results',
  input: {},
  timeoutMs: 30000,
  checksum: 'wait-results',
  concurrencyLimit: 1,
  concurrencyStepLimit: 1,
}

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Wait result rules with ${factory.name}`, () => {
    for (const fault of [
      'initial status rejection',
      'initial detail rejection',
      'missing detail',
    ] as const) {
      it(`returns null on ${fault} without leaking registration`, async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        const client = new Client({
          database: adapter,
          syncPattern: false,
          pullInterval: 20,
          logger: 'silent',
        })
        const failure = new Error(fault)
        let calls = 0
        try {
          await client.start()
          const id = (await adapter.createJob(jobOptions))!
          await adapter.cancelJob({ jobId: id })
          if (fault === 'initial status rejection')
            adapter.getJobStatus = async () => {
              calls++
              throw failure
            }
          else
            adapter.getJobById = async () => {
              calls++
              if (fault === 'initial detail rejection') throw failure
              return null
            }
          expect(await client.waitForJob(id, { timeout: 1000 })).toBeNull()
          const settledCalls = calls
          await Bun.sleep(50)
          expect(calls).toBe(settledCalls)
          expect(calls).toBe(1)
        } finally {
          await client.stop()
          await instance.deleteDb()
        }
      })
    }

    it('retries a failed hint detail through periodic status without another hint', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter
      const client = new Client({
        database: adapter,
        syncPattern: false,
        pullInterval: 30,
        logger: 'silent',
      })
      const status = adapter.getJobStatus.bind(adapter)
      const detail = adapter.getJobById.bind(adapter)
      const initial = Promise.withResolvers<void>()
      let details = 0
      adapter.getJobStatus = async (id) => {
        const value = await status(id)
        initial.resolve()
        return value
      }
      adapter.getJobById = async (id) => {
        if (++details === 1) throw new Error('injected hint detail failure')
        return detail(id)
      }
      try {
        await client.start()
        const id = (await adapter.createJob(jobOptions))!
        const waiting = client.waitForJob(id, { timeout: 1000 })
        await initial.promise
        await Bun.sleep(5)
        expect(await adapter.cancelJob({ jobId: id })).toBe(true)
        expect(await waiting).toMatchObject({ id, status: 'cancelled' })
        expect(details).toBe(2)
      } finally {
        await client.stop()
        await instance.deleteDb()
      }
    })
  })
}

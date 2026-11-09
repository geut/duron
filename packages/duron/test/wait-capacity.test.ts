import { describe, expect, it } from 'bun:test'

import { Client } from '../src/client.js'

import { pgliteFactory, postgresFactory } from './adapters.js'

async function eventually(check: () => boolean, timeout = 2_000): Promise<void> {
  const end = performance.now() + timeout
  while (!check()) {
    if (performance.now() >= end)
      throw new Error('Wait capacity condition exceeded bounded observation')
    await Bun.sleep(2)
  }
}

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Wait capacity with ${factory.name}`, () => {
    it('rotates more than ten established IDs without repeatedly selecting the head', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter
      const client = new Client({
        database: adapter,
        syncPattern: false,
        pullInterval: 200,
        logger: 'silent',
      })
      const ids = Array.from({ length: 23 }, () => crypto.randomUUID())
      const reads: string[] = []
      const status = adapter.getJobStatus.bind(adapter)
      adapter.getJobStatus = async (id) => {
        reads.push(id)
        return status(id)
      }
      const abort = new AbortController()
      try {
        await client.start()
        const waits = ids.map((id) => client.waitForJob(id, { signal: abort.signal }))
        await eventually(() => reads.length >= 46)
        expect(reads.slice(0, 23)).toEqual(ids)
        expect(reads.slice(23, 46)).toEqual(ids)
        abort.abort()
        expect(await Promise.all(waits)).toEqual(ids.map(() => null))
        const afterAbort = reads.length
        await Bun.sleep(250)
        expect(reads).toHaveLength(afterAbort)
      } finally {
        abort.abort()
        await client.stop()
        await instance.deleteDb()
      }
    })

    it('retains four actual expired chains, excludes queue time, and isolates replacement cohorts', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter
      const client = new Client({
        database: adapter,
        syncPattern: false,
        pullInterval: 1000,
        waitReadTimeout: 60,
        logger: 'silent',
      })
      const ids: string[] = []
      const reads: string[] = []
      const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>())
      const status = adapter.getJobStatus.bind(adapter)
      const reports: unknown[] = []
      client.logger.error = (fields: unknown) => {
        reports.push(fields)
      }
      let active = 0
      let maximum = 0
      let fifthSettled = false
      try {
        await client.start()
        for (let index = 0; index < 5; index++) {
          const id = (await adapter.createJob({
            queue: 'capacity',
            groupKey: String(index),
            input: {},
            timeoutMs: 30000,
            checksum: 'capacity',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          }))!
          await adapter.cancelJob({ jobId: id })
          ids.push(id)
        }
        // Fault-injected public override: each underlying SQL read completes, then
        // its JavaScript reply is held. This is not a native execution-timeout test.
        adapter.getJobStatus = async (id) => {
          const call = reads.length
          reads.push(id)
          maximum = Math.max(maximum, ++active)
          try {
            const result = await status(id)
            await gates[call]?.promise
            return result
          } finally {
            active--
          }
        }
        const first = ids.slice(0, 4).map((id) => client.waitForJob(id, { timeout: 2000 }))
        const fifth = client.waitForJob(ids[4]!, { timeout: 2000 }).then((result) => {
          fifthSettled = true
          return result
        })
        await eventually(() => reads.length === 4)
        expect(await Promise.all(first)).toEqual([null, null, null, null])
        expect(fifthSettled).toBe(false)
        expect(reads).toEqual(ids.slice(0, 4))
        expect(reports).toHaveLength(4)
        const replacement = client.waitForJob(ids[0]!, { timeout: 500 })
        await Bun.sleep(20)
        expect(reads).toHaveLength(4)
        gates[0]!.resolve()
        expect(await fifth).toMatchObject({ id: ids[4], status: 'cancelled' })
        expect(await replacement).toMatchObject({ id: ids[0], status: 'cancelled' })
        expect(reads.slice(4)).toEqual([ids[4]!, ids[0]!])
        expect(maximum).toBe(4)
        expect(active).toBe(3)
      } finally {
        for (const gate of gates) gate.resolve()
        await client.stop()
        await instance.deleteDb()
      }
    })
  })
}

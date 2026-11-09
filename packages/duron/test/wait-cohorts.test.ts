import { describe, expect, it } from 'bun:test'

import { Client } from '../src/client.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

const jobOptions = {
  queue: 'cohort',
  groupKey: 'cohort',
  input: {},
  timeoutMs: 30000,
  checksum: 'cohort',
  concurrencyLimit: 1,
  concurrencyStepLimit: 1,
}
async function eventually(check: () => boolean, timeout = 2_000): Promise<void> {
  const end = performance.now() + timeout
  while (!check()) {
    if (performance.now() >= end) throw new Error('Cohort condition exceeded bounded observation')
    await Bun.sleep(2)
  }
}

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Wait cohorts with ${factory.name}`, () => {
    for (const late of ['success', 'error'] as const) {
      it(`discards expired established detail and starts cooldown after actual late ${late}`, async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        const client = new Client({
          database: adapter,
          syncPattern: false,
          pullInterval: 100,
          waitReadTimeout: 60,
          logger: 'silent',
        })
        const status = adapter.getJobStatus.bind(adapter)
        const detail = adapter.getJobById.bind(adapter)
        const held = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const next = Promise.withResolvers<void>()
        const nextRelease = Promise.withResolvers<void>()
        const failure = new Error('injected late detail error')
        const calls: number[] = []
        const reports: Array<{ fields: unknown; message: unknown }> = []
        client.logger.error = (fields: unknown, message?: unknown) => {
          reports.push({ fields, message })
        }
        let details = 0
        let settled = false
        adapter.getJobStatus = async (id) => {
          calls.push(performance.now())
          if (calls.length === 2) {
            next.resolve()
            await nextRelease.promise
          }
          return status(id)
        }
        adapter.getJobById = async (id) => {
          const result = await detail(id)
          if (++details === 1) {
            held.resolve()
            await release.promise
            if (late === 'error') throw failure
          }
          return result
        }
        try {
          await client.start()
          const id = (await adapter.createJob(jobOptions))!
          const first = client.waitForJob(id, { timeout: 2000 }).then((result) => {
            settled = true
            return result
          })
          await eventually(() => calls.length === 1)
          await Bun.sleep(10)
          await adapter.cancelJob({ jobId: id })
          await held.promise
          await eventually(() =>
            reports.some((report) => report.message === '[Duron] Wait read expired'),
          )
          const second = client.waitForJob(id, { timeout: 2000 })
          await Bun.sleep(30)
          expect(details).toBe(1)
          expect(calls).toHaveLength(1)
          expect(settled).toBe(false)
          const releasedAt = performance.now()
          release.resolve()
          await next.promise
          expect(calls[1]! - releasedAt).toBeGreaterThanOrEqual(90)
          expect(settled).toBe(false)
          nextRelease.resolve()
          expect(await first).toMatchObject({ id, status: 'cancelled' })
          expect(await second).toMatchObject({ id, status: 'cancelled' })
          expect(
            reports.filter((report) => report.message === '[Duron] Wait read expired'),
          ).toHaveLength(1)
          const failures = reports.filter((report) => report.message === '[Duron] Wait read failed')
          expect(failures).toHaveLength(late === 'error' ? 1 : 0)
          if (late === 'error')
            expect(failures[0]!.fields).toMatchObject({ error: failure, late: true })
        } finally {
          release.resolve()
          nextRelease.resolve()
          await client.stop()
          await instance.deleteDb()
        }
      })
    }

    it('coalesces initial members but excludes late arrivals from a frozen terminal observation', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter
      const client = new Client({
        database: adapter,
        syncPattern: false,
        pullInterval: 500,
        logger: 'silent',
      })
      const detail = adapter.getJobById.bind(adapter)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const abort = new AbortController()
      const lateAbort = new AbortController()
      let detailCalls = 0
      let lateSettled = false
      adapter.getJobById = async (id) => {
        const snapshot = await detail(id)
        if (++detailCalls === 1) {
          entered.resolve()
          await release.promise
        }
        return snapshot
      }
      try {
        await client.start()
        const id = (await adapter.createJob(jobOptions))!
        await adapter.fetch({ batch: 1 })
        const step = await adapter.createOrRecoverJobStep({
          jobId: id,
          name: 'target',
          timeoutMs: 30000,
          retriesLimit: 1,
        })
        await adapter.completeJobStep({ stepId: step!.id, output: {} })
        await adapter.completeJob({ jobId: id, output: { snapshot: true } })
        const cancelled = client.waitForJob(id, { signal: abort.signal })
        const sibling = client.waitForJob(id, { timeout: 2000 })
        await entered.promise
        abort.abort()
        expect(await cancelled).toBeNull()
        const late = client.waitForJob(id, { signal: lateAbort.signal }).then((result) => {
          lateSettled = true
          return result
        })
        await adapter.timeTravelJob({ jobId: id, stepId: step!.id })
        for (let index = 0; index < 8; index++)
          adapter.emit('job-status-changed', {
            jobId: id,
            status: 'completed',
            clientId: adapter.id,
          })
        expect(detailCalls).toBe(1)
        release.resolve()
        expect(await sibling).toMatchObject({ id, status: 'completed', output: { snapshot: true } })
        await Bun.sleep(50)
        expect(lateSettled).toBe(false)
        // One coalesced direct-detail follow-up after the new initial status check.
        expect(detailCalls).toBe(2)
        lateAbort.abort()
        expect(await late).toBeNull()
      } finally {
        abort.abort()
        lateAbort.abort()
        release.resolve()
        await client.stop()
        await instance.deleteDb()
      }
    })

    for (const path of ['initial', 'hint'] as const) {
      it(`validates ${path} detail after real same-ID time travel`, async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        const client = new Client({
          database: adapter,
          syncPattern: false,
          pullInterval: 30,
          logger: 'silent',
        })
        const detail = adapter.getJobById.bind(adapter)
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const abort = new AbortController()
        let settled = false
        let detailCalls = 0
        adapter.getJobById = async (id) => {
          if (++detailCalls === 1) {
            entered.resolve()
            await release.promise
          }
          return detail(id)
        }
        try {
          await client.start()
          const id = (await adapter.createJob(jobOptions))!
          await adapter.fetch({ batch: 1 })
          const step = await adapter.createOrRecoverJobStep({
            jobId: id,
            name: 'target',
            timeoutMs: 30000,
            retriesLimit: 1,
          })
          expect(await adapter.completeJobStep({ stepId: step!.id, output: {} })).toBe(true)
          let waiting: Promise<unknown>
          if (path === 'initial') {
            await adapter.completeJob({ jobId: id, output: { old: true } })
            waiting = client.waitForJob(id, { signal: abort.signal }).then((result) => {
              settled = true
              return result
            })
          } else {
            waiting = client.waitForJob(id, { signal: abort.signal }).then((result) => {
              settled = true
              return result
            })
            await Bun.sleep(10)
            await adapter.completeJob({ jobId: id, output: { old: true } })
          }
          await entered.promise
          expect(await adapter.timeTravelJob({ jobId: id, stepId: step!.id })).toBe(true)
          release.resolve()
          await Bun.sleep(60)
          expect(await detail(id)).toMatchObject({ status: 'created' })
          expect(settled).toBe(false)
          abort.abort()
          expect(await waiting).toBeNull()
        } finally {
          abort.abort()
          release.resolve()
          await client.stop()
          await instance.deleteDb()
        }
      })
    }

    it('nulls only initial members on a shared failure and prevents hint/new-member cooldown bypass', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as Adapter & {
        _notify: (event: string, data: unknown) => Promise<void>
      }
      const client = new Client({
        database: adapter,
        syncPattern: false,
        pullInterval: 100,
        logger: 'silent',
      })
      const status = adapter.getJobStatus.bind(adapter)
      const notify = adapter._notify.bind(adapter)
      adapter._notify = async (event, data) => {
        if (event !== 'job-status-changed') await notify(event, data)
      }
      const failure = new Error('injected shared status failure')
      const released = Promise.withResolvers<void>()
      const calls: number[] = []
      const reports: unknown[] = []
      client.logger.error = (fields: unknown) => {
        reports.push(fields)
      }
      let establishedSettled = false
      adapter.getJobStatus = async (id) => {
        calls.push(performance.now())
        if (calls.length === 2) {
          await released.promise
          throw failure
        }
        return status(id)
      }
      try {
        await client.start()
        const id = (await adapter.createJob(jobOptions))!
        const established = client.waitForJob(id, { timeout: 2000 }).then((result) => {
          establishedSettled = true
          return result
        })
        await eventually(() => calls.length === 1)
        await Bun.sleep(10)
        const initial = client.waitForJob(id, { timeout: 2000 })
        await eventually(() => calls.length === 2)
        released.resolve()
        expect(await initial).toBeNull()
        expect(establishedSettled).toBe(false)
        expect(reports).toEqual([
          {
            error: failure,
            jobId: id,
            trigger: 'initial',
            stage: 'status',
            affected: { initial: 1, established: 1 },
            late: false,
          },
        ])
        const failedAt = performance.now()
        const later = client.waitForJob(id, { timeout: 2000 })
        for (let index = 0; index < 5; index++)
          adapter.emit('job-status-changed', {
            jobId: id,
            status: 'cancelled',
            clientId: adapter.id,
          })
        await adapter.cancelJob({ jobId: id })
        await Bun.sleep(30)
        expect(calls).toHaveLength(2)
        expect(await established).toMatchObject({ id, status: 'cancelled' })
        expect(await later).toMatchObject({ id, status: 'cancelled' })
        expect(calls[2]! - failedAt).toBeGreaterThanOrEqual(90)
      } finally {
        released.resolve()
        await client.stop()
        await instance.deleteDb()
      }
    })
  })
}

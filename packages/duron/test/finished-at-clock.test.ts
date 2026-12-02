import { describe, expect, it, setSystemTime } from 'bun:test'

import { sql } from 'drizzle-orm'

import { type Adapter, type AdapterFactory, postgresFactory } from './adapters.js'

// finished_at (jobs, steps, and the archived steps' job_finished_at) comes from the database
// clock like started_at, created_at and updated_at: a JavaScript clock that is off (here set
// to the year 2000) must not change it. Native only: PGlite's now() reads the same process
// clock as JavaScript, so there the two clocks cannot differ (it runs the same SQL).

function rowsOf(result: unknown): Array<Record<string, any>> {
  return Array.isArray(result) ? [...result] : (result as { rows: Array<Record<string, any>> }).rows
}

async function archived(adapter: Adapter, jobId: string) {
  const db = (adapter as unknown as { db: { execute: (q: unknown) => Promise<unknown> } }).db
  const [job] = rowsOf(
    await db.execute(sql`
      SELECT started_at, finished_at, updated_at, now() AS db_now
      FROM duron.jobs_archive WHERE id = ${jobId}`),
  )
  const steps = rowsOf(
    await db.execute(sql`
      SELECT finished_at, job_finished_at FROM duron.job_steps_archive WHERE job_id = ${jobId}`),
  )
  return { job: job!, steps }
}

const year = (value: unknown) => new Date(value as string).getUTCFullYear()

function run(factory: AdapterFactory) {
  describe(`finished_at from the database clock with ${factory.name}`, () => {
    for (const end of ['complete', 'fail', 'cancel'] as const) {
      it(`${end} stores the database time`, async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        adapter.setId('finished-clock')
        try {
          await adapter.start()
          const jobId = (await adapter.createJob({
            queue: 'clock',
            groupKey: 'clock',
            input: {},
            timeoutMs: 60_000,
            checksum: 'clock',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          }))!
          expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
          await adapter.createOrRecoverJobStep({
            jobId,
            name: 'step',
            timeoutMs: 60_000,
            retriesLimit: 0,
            parentStepId: null,
            parallel: false,
          })
          // The JavaScript clock is 26 years behind the database's.
          setSystemTime(new Date('2000-01-01T00:00:00Z'))
          try {
            if (end === 'complete')
              expect(await adapter.completeJob({ jobId, output: {} })).toBe(true)
            if (end === 'fail') expect(await adapter.failJob({ jobId, error: {} })).toBe(true)
            if (end === 'cancel') expect(await adapter.cancelJob({ jobId })).toBe(true)
          } finally {
            setSystemTime()
          }
          const { job, steps } = await archived(adapter, jobId)
          expect(year(job['finished_at'])).toBe(year(job['db_now']))
          expect(new Date(job['finished_at']).getTime()).toBeGreaterThanOrEqual(
            new Date(job['started_at']).getTime(),
          )
          expect(year(job['updated_at'])).toBe(year(job['db_now']))
          expect(steps).toHaveLength(1)
          expect(year(steps[0]!['job_finished_at'])).toBe(year(job['db_now']))
          if (end === 'cancel') expect(year(steps[0]!['finished_at'])).toBe(year(job['db_now']))
        } finally {
          setSystemTime()
          await adapter.stop()
          await instance.deleteDb()
        }
      })
    }
  })
}

if (process.env['POSTGRES_TEST'] === 'true') run(postgresFactory)

import { describe, expect, it } from 'bun:test'

import postgres from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { getPostgresConnection } from './docker.js'

async function eventually(check: () => boolean | Promise<boolean>, timeout = 2_000): Promise<void> {
  const end = performance.now() + timeout
  while (!(await check())) {
    if (performance.now() >= end)
      throw new Error('Native wait condition exceeded bounded observation')
    await Bun.sleep(5)
  }
}

const suite = process.env['POSTGRES_TEST'] === 'true' ? describe : describe.skip
suite('Native PostgreSQL wait deadlines', () => {
  it('interrupts real finite SQL execution rather than only observing elapsed time (owned seeded view)', async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
      containerName: 'duron-postgres-test',
      port: 5440,
    })
    const adapter = new PostgresAdapter({ connection: CONNECTION_URL })
    const client = new Client({
      database: adapter,
      syncPattern: false,
      waitReadTimeout: 100,
      logger: 'silent',
    })
    const admin = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 2000 } })
    const errors: unknown[] = []
    client.logger.error = (error: unknown) => {
      errors.push(error)
    }
    try {
      await client.start()
      const id = (await adapter.createJob({
        queue: 'execution',
        groupKey: 'execution',
        input: {},
        timeoutMs: 30000,
        checksum: 'execution',
        concurrencyLimit: 1,
        concurrencyStepLimit: 1,
      }))!
      // SQL-only fault fixture in this fresh owned DB. The volatile subquery adds
      // finite server execution to the real built-in lookup without overriding it.
      await admin`ALTER TABLE duron.jobs_active RENAME TO wait_execution_jobs`
      await admin`CREATE VIEW duron.jobs_active AS SELECT jobs.* FROM duron.wait_execution_jobs jobs
        CROSS JOIN (SELECT pg_sleep(0.4)) execution_delay`
      expect(await client.waitForJob(id, { timeout: 1000 })).toBeNull()
      await eventually(() => JSON.stringify(errors).includes('57014'))
      expect(JSON.stringify(errors)).toContain('statement timeout')
      await client.stop()
      const remaining =
        await admin`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`
      expect(remaining[0]!['count']).toBe(0)
    } finally {
      await client.stop()
      await admin.end({ timeout: 5 })
      await deleteDb()
    }
  }, 30_000)

  for (const seam of [
    'Client.start',
    'Client.getJobStatus',
    'Adapter.getJobStatus',
    'Adapter._getJobStatus',
  ] as const) {
    it(`preserves ${seam} overrides without pinning a transaction around their arbitrary SQL`, async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
        containerName: 'duron-postgres-test',
        port: 5440,
      })
      const adapter = new PostgresAdapter({ connection: CONNECTION_URL })
      const client = new Client({ database: adapter, syncPattern: false, logger: 'silent' })
      const queries: string[] = []
      client.logger.trace = (fields: unknown) => {
        queries.push((fields as { query: string }).query)
      }
      let starts = 0
      try {
        await client.start()
        queries.length = 0
        if (seam === 'Client.start') {
          const start = client.start.bind(client)
          client.start = async () => {
            starts++
            return start()
          }
        } else if (seam === 'Client.getJobStatus') {
          const read = client.getJobStatus.bind(client)
          client.getJobStatus = async (id) => {
            starts++
            return read(id)
          }
        } else if (seam === 'Adapter.getJobStatus') {
          const read = adapter.getJobStatus.bind(adapter)
          adapter.getJobStatus = async (id) => {
            starts++
            return read(id)
          }
        } else {
          const probe = adapter as unknown as { _getJobStatus: typeof adapter.getJobStatus }
          const read = probe._getJobStatus.bind(adapter)
          probe._getJobStatus = async (id) => {
            starts++
            return read(id)
          }
        }
        expect(await client.waitForJob(crypto.randomUUID(), { timeout: 40 })).toBeNull()
        expect(starts).toBeGreaterThan(0)
        expect(queries.filter((query) => query.trim().toLowerCase() === 'begin')).toEqual([])
      } finally {
        await client.stop()
        await deleteDb()
      }
    })
  }

  it('bounds a real table-lock read and restores inherited timeout after rollback', async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
      containerName: 'duron-postgres-test',
      port: 5440,
    })
    const url = new URL(CONNECTION_URL)
    const adapter = new PostgresAdapter({
      connection: {
        host: url.hostname,
        port: Number(url.port),
        database: url.pathname.slice(1),
        user: url.username,
        password: url.password,
        max: 1,
        connection: { statement_timeout: 2000 },
      },
    })
    const client = new Client({
      database: adapter,
      syncPattern: false,
      waitReadTimeout: 80,
      pullInterval: 20,
      logger: 'silent',
    })
    const admin = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 2000 } })
    const blocker = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 2000 } })
    const locked = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const errors: unknown[] = []
    client.logger.error = (error: unknown) => {
      errors.push(error)
    }
    let holding: Promise<unknown> | undefined
    try {
      await client.start()
      holding = blocker.begin(async (tx) => {
        await tx`LOCK TABLE duron.jobs_active IN ACCESS EXCLUSIVE MODE`
        locked.resolve()
        await release.promise
      })
      await locked.promise
      expect(await client.waitForJob(crypto.randomUUID(), { timeout: 500 })).toBeNull()
      // Native supplement: server timeout must actually end the blocked SELECT,
      // not merely settle the public observer while retaining a blocked backend.
      await eventually(async () => {
        const rows = await admin`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
        return rows[0]!['count'] === 0
      }, 500)
      expect(errors.some((entry) => JSON.stringify(entry).includes('57014'))).toBe(true)
      release.resolve()
      await holding
      const driver = (adapter as unknown as { db: { $client: postgres.Sql } }).db.$client
      expect(
        (await driver`SELECT current_setting('statement_timeout') AS timeout`)[0]!['timeout'],
      ).toBe('2s')
      expect(await client.getJobStatus(crypto.randomUUID())).toBeNull()
    } finally {
      release.resolve()
      await holding?.catch(() => undefined)
      await client.stop()
      await blocker.end({ timeout: 5 })
      const remaining = await admin`SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()`
      expect(remaining[0]!['count']).toBe(0)
      await admin.end({ timeout: 5 })
      await deleteDb()
    }
  }, 30_000)
})

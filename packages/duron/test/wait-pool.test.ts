import { describe, expect, it } from 'bun:test'

import postgres from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { getPostgresConnection } from './docker.js'

const suite = process.env['POSTGRES_TEST'] === 'true' ? describe : describe.skip
suite('Native wait pool and inherited settings', () => {
  for (const scenario of ['pool queue', 'stricter inherited timeout'] as const) {
    it(
      scenario,
      async () => {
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
          waitReadTimeout: scenario === 'pool queue' ? 60 : 300,
          logger: 'silent',
        })
        const driver = (adapter as unknown as { db: { $client: postgres.Sql } }).db.$client
        const admin = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 2000 } })
        const locked = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const queries: string[] = []
        const reports: Array<{ fields: unknown; message: unknown }> = []
        client.logger.trace = (fields: unknown) => {
          queries.push((fields as { query: string }).query)
        }
        client.logger.error = (fields: unknown, message?: unknown) => {
          reports.push({ fields, message })
        }
        let holding: Promise<unknown> | undefined
        try {
          await client.start()
          if (scenario === 'stricter inherited timeout') await driver`SET statement_timeout = 30`
          const holder = scenario === 'pool queue' ? driver : admin
          holding = holder.begin(async (tx) => {
            if (scenario === 'stricter inherited timeout')
              await tx`LOCK TABLE duron.jobs_active IN ACCESS EXCLUSIVE MODE`
            else await tx`SELECT 1`
            locked.resolve()
            await release.promise
          })
          await locked.promise
          queries.length = 0
          expect(await client.waitForJob(crypto.randomUUID(), { timeout: 1000 })).toBeNull()
          if (scenario === 'pool queue') {
            expect(queries).toEqual([])
            expect(
              reports.filter((report) => report.message === '[Duron] Wait read expired'),
            ).toHaveLength(1)
          } else {
            expect(
              reports.filter((report) => report.message === '[Duron] Wait read expired'),
            ).toHaveLength(0)
            expect(
              reports.filter((report) => report.message === '[Duron] Wait read failed'),
            ).toHaveLength(1)
            expect(JSON.stringify(reports)).toContain('57014')
            expect((await driver`SHOW statement_timeout`)[0]!['statement_timeout']).toBe('30ms')
          }
          release.resolve()
          await holding
          await client.stop()
          if (scenario === 'pool queue') {
            // The already-queued BEGIN may execute late. No lookup may follow it.
            expect(queries.some((query) => query.includes('"jobs_active"'))).toBe(false)
            expect(queries.some((query) => query.trim() === 'rollback')).toBe(true)
          }
        } finally {
          release.resolve()
          await holding?.catch(() => undefined)
          await client.stop()
          const remaining =
            await admin`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`
          expect(remaining[0]!['count']).toBe(0)
          await admin.end({ timeout: 5 })
          await deleteDb()
        }
      },
      30_000,
    )
  }
})

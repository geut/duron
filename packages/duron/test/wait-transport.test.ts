import { describe, expect, it } from 'bun:test'

import postgres from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { getPostgresConnection } from './docker.js'
import { PruneRelay } from './prune-relay.js'

async function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
  const end = performance.now() + 2_000
  while (!(await check())) {
    if (performance.now() >= end)
      throw new Error('Wait transport condition exceeded bounded observation')
    await Bun.sleep(5)
  }
}

const suite = process.env['POSTGRES_TEST'] === 'true' ? describe : describe.skip
suite('Owned native wait transport controls', () => {
  for (const phase of ['read error response', 'rollback response'] as const) {
    it(`retains actual capacity and drain accounting through withheld ${phase}`, async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
        containerName: 'duron-postgres-test',
        port: 5440,
      })
      // Reuse the existing diagnostic relay; only this new database's owned
      // adapter traffic traverses it. No cancellation packet or native cut.
      const relay = new PruneRelay()
      const url = new URL(CONNECTION_URL)
      const adapter = new PostgresAdapter({
        connection: {
          host: '127.0.0.1',
          port: relay.port,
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
        waitReadTimeout: 150,
        logger: 'silent',
      })
      const driver = (adapter as unknown as { db: { $client: postgres.Sql } }).db.$client
      const admin = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 2000 } })
      const blocker = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 2000 } })
      const locked = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const reports: Array<{ fields: unknown; message: unknown }> = []
      client.logger.error = (fields: unknown, message?: unknown) => {
        reports.push({ fields, message })
      }
      let holding: Promise<unknown> | undefined
      let stopping: Promise<boolean> | undefined
      let fifthSettled = false
      let stopped = false
      try {
        await client.start()
        const pid = Number((await driver`SELECT pg_backend_pid() AS pid`)[0]!['pid'])
        holding = blocker.begin(async (tx) => {
          await tx`LOCK TABLE duron.jobs_active IN ACCESS EXCLUSIVE MODE`
          locked.resolve()
          await release.promise
        })
        await locked.promise
        let sawError = false
        let withholding = false
        relay.hold = (tag, connection) => {
          if (connection.pid !== pid) return false
          if (tag === 'E') {
            sawError = true
            if (phase === 'read error response') withholding = true
          }
          if (sawError && tag === 'C' && phase === 'rollback response') withholding = true
          return withholding
        }
        const first = Array.from({ length: 4 }, () =>
          client.waitForJob(crypto.randomUUID(), { timeout: 2000 }),
        )
        const fifth = client.waitForJob(crypto.randomUUID(), { timeout: 2000 }).then((result) => {
          fifthSettled = true
          return result
        })
        expect(await Promise.all(first)).toEqual([null, null, null, null])
        await eventually(() => relay.held.length > 0)
        expect(fifthSettled).toBe(false)
        expect(
          reports.filter((report) => report.message === '[Duron] Wait read expired'),
        ).toHaveLength(4)
        expect(
          reports.filter((report) => report.message === '[Duron] Wait read failed'),
        ).toHaveLength(0)
        // First-use extended-query errors need the driver's Sync. Withholding
        // ErrorResponse leaves the server active/ClientRead, NOT executing SQL.
        // Rollback acknowledgement withholding instead leaves the server idle.
        expect(relay.held.some(({ frame }) => frame.toString().includes('57014'))).toBe(
          phase === 'read error response',
        )
        await eventually(async () => {
          const states = await admin`SELECT state,wait_event FROM pg_stat_activity WHERE pid=${pid}`
          return phase === 'rollback response'
            ? states[0]?.['state'] === 'idle'
            : states[0]?.['state'] === 'active' && states[0]?.['wait_event'] === 'ClientRead'
        })
        stopping = client.stop().then((result) => {
          stopped = true
          return result
        })
        expect(await fifth).toBeNull()
        await Bun.sleep(50)
        expect(stopped).toBe(false)
        relay.flush()
        release.resolve()
        await holding
        expect(await stopping).toBe(true)
        const lateErrors = reports.filter((report) => report.message === '[Duron] Wait read failed')
        expect(lateErrors).toHaveLength(1)
        expect(lateErrors[0]!.fields).toMatchObject({ late: true })
        expect(JSON.stringify(lateErrors)).toContain('57014')
        expect(relay.errors).toEqual([])
      } finally {
        relay.flush()
        release.resolve()
        await holding?.catch(() => undefined)
        await stopping?.catch(() => undefined)
        await client.stop()
        await blocker.end({ timeout: 5 })
        await relay.close()
        expect(relay.sockets).toBe(0)
        await eventually(
          async () =>
            Number(
              (
                await admin`SELECT count(*) AS count FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`
              )[0]!['count'],
            ) === 0,
        )
        await admin.end({ timeout: 5 })
        await deleteDb()
      }
    }, 30_000)
  }
})

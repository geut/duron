import { describe, expect, it } from 'bun:test'

import { sql } from 'drizzle-orm'
import postgres from 'postgres'

import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { getPostgresConnection } from './docker.js'

// Concurrent cold starts on an empty database: every adapter migrates under one advisory lock,
// so their DDL does not race (duplicate schema, table or type errors) and each one starts.
// The migration transaction is READ COMMITTED whatever the default isolation is: under
// REPEATABLE READ or SERIALIZABLE its snapshot would be taken at the lock statement, before the
// wait, so a later migrator would not see the migrations of the first one and would apply them
// again.

type MigrateProbe = {
  db: { execute: (query: unknown) => Promise<unknown> }
  _migrateLocked: (
    schema: string,
    migrate: (tx: { execute: (query: unknown) => Promise<unknown> }) => Promise<unknown>,
  ) => Promise<void>
}

function rowsOf(result: unknown): Array<Record<string, any>> {
  return Array.isArray(result) ? [...result] : (result as { rows: Array<Record<string, any>> }).rows
}

describe('Migration transaction with pglite', () => {
  it('runs READ COMMITTED when the default isolation is REPEATABLE READ', async () => {
    const adapter = new PGLiteAdapter({ connection: ':memory:', migrateOnStart: true })
    adapter.setId('migrate-isolation')
    const probe = adapter as unknown as MigrateProbe
    try {
      await adapter.start()
      await probe.db.execute(sql`SET default_transaction_isolation = 'repeatable read'`)
      let isolation: unknown
      await probe._migrateLocked('duron', async (tx) => {
        const [row] = rowsOf(
          await tx.execute(sql`SELECT current_setting('transaction_isolation') AS level`),
        )
        isolation = row!['level']
      })
      expect(isolation).toBe('read committed')
    } finally {
      await adapter.stop()
    }
  })
})

if (process.env['POSTGRES_TEST'] === 'true') {
  describe('Concurrent migrations with postgres', () => {
    for (const isolation of ['read committed', 'repeatable read'] as const) {
      it(`starts several adapters at once on an empty database (default ${isolation})`, async () => {
        const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
        const observer = postgres(CONNECTION_URL, { max: 1, onnotice: () => undefined })
        const url = new URL(CONNECTION_URL)
        const adapters = Array.from({ length: 6 }, (_, index) => {
          const adapter = new PostgresAdapter({
            connection: {
              host: url.hostname,
              port: Number(url.port),
              user: decodeURIComponent(url.username),
              password: decodeURIComponent(url.password),
              database: url.pathname.slice(1),
              connection: { default_transaction_isolation: isolation },
            },
          })
          adapter.setId(`migrator-${index}`)
          return adapter
        })
        try {
          const results = await Promise.allSettled(adapters.map((adapter) => adapter.start()))
          const failures = results.filter((result) => result.status === 'rejected')
          expect(
            failures.map((failure) => String((failure as PromiseRejectedResult).reason)),
          ).toEqual([])
          expect(
            results.map((result) => (result as PromiseFulfilledResult<boolean>).value),
          ).toEqual(Array(adapters.length).fill(true))
          // Each migration is recorded once.
          const [row] = await observer`
            SELECT count(*)::int AS count, count(DISTINCT hash)::int AS distinct
            FROM duron.migrations`
          expect(row!['count']).toBe(row!['distinct'])
          expect(row!['count']).toBeGreaterThan(0)
        } finally {
          for (const adapter of adapters) await adapter.stop().catch(() => undefined)
          await observer.end({ timeout: 5 })
          await deleteDb()
        }
      }, 60_000)
    }
  })
}

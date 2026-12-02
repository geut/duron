import { describe, expect, it } from 'bun:test'

import postgres from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { getPostgresConnection } from './docker.js'

// Concurrent cold starts on an empty database: every adapter migrates under one advisory lock,
// so their DDL does not race (duplicate schema, table or type errors) and each one starts.

if (process.env['POSTGRES_TEST'] === 'true') {
  describe('Concurrent migrations with postgres', () => {
    it('starts several adapters at once on an empty database', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const observer = postgres(CONNECTION_URL, { max: 1, onnotice: () => undefined })
      const adapters = Array.from({ length: 6 }, (_, index) => {
        const adapter = new PostgresAdapter({ connection: CONNECTION_URL })
        adapter.setId(`migrator-${index}`)
        return adapter
      })
      try {
        const results = await Promise.allSettled(adapters.map((adapter) => adapter.start()))
        const failures = results.filter((result) => result.status === 'rejected')
        expect(
          failures.map((failure) => String((failure as PromiseRejectedResult).reason)),
        ).toEqual([])
        expect(results.map((result) => (result as PromiseFulfilledResult<boolean>).value)).toEqual(
          Array(adapters.length).fill(true),
        )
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
  })
}

import { describe, expect, it } from 'bun:test'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sql } from 'drizzle-orm'
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite'
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator'
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js'
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'

import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { getPostgresConnection } from './docker.js'

// The claim lock migration applies to a database that already ran the earlier migrations
// and holds jobs: it adds the empty claim_lock table, keeps the jobs, and claims work.

const MIGRATIONS = join(import.meta.dirname, '..', 'migrations', 'postgres')
const CLAIM_LOCK_MIGRATION = '20261202120334_silent_thunderbolt'
const MIGRATION_CONFIG = { migrationsTable: 'migrations', migrationsSchema: 'duron' }

// A copy of the migrations folder without the claim lock migration and the later ones.
async function earlierMigrations(): Promise<{ folder: string; remove: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'duron-migrations-'))
  const folder = join(root, 'postgres')
  const names = (await readdir(MIGRATIONS)).filter((name) => name < CLAIM_LOCK_MIGRATION)
  expect(names.length).toBeGreaterThan(0)
  for (const name of names)
    await cp(join(MIGRATIONS, name), join(folder, name), { recursive: true })
  return { folder, remove: () => rm(root, { recursive: true, force: true }) }
}

const insertJob = sql`
  INSERT INTO duron.jobs_active (action_name, group_key, checksum, timeout_ms,
    concurrency_limit, concurrency_step_limit)
  VALUES ('upgrade-action', 'upgrade-group', 'upgrade', 60000, 1, 1)
  RETURNING id`
const claimLockExists = sql`SELECT to_regclass('duron.claim_lock') IS NOT NULL AS present`
const appliedMigrations = sql`SELECT count(*)::int AS count FROM duron.migrations`

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  return Array.isArray(result)
    ? [...result]
    : (result as { rows: Array<Record<string, unknown>> }).rows
}

describe('Claim lock migration with pglite', () => {
  it('applies on an existing database with jobs', async () => {
    const earlier = await earlierMigrations()
    const dataDir = await mkdtemp(join(tmpdir(), 'duron-pglite-'))
    try {
      const old = drizzlePglite({ connection: dataDir })
      await migratePglite(old, { migrationsFolder: earlier.folder, ...MIGRATION_CONFIG })
      expect(rowsOf(await old.execute(claimLockExists))[0]!['present']).toBe(false)
      const id = rowsOf(await old.execute(insertJob))[0]!['id'] as string
      const before = rowsOf(await old.execute(appliedMigrations))[0]!['count'] as number
      await old.$client.close()

      const adapter = new PGLiteAdapter({ connection: dataDir, migrateOnStart: true })
      adapter.setId('upgrade-adapter')
      await adapter.start()
      try {
        const db = (adapter as unknown as { db: { execute: (query: unknown) => Promise<unknown> } })
          .db
        expect(rowsOf(await db.execute(claimLockExists))[0]!['present']).toBe(true)
        expect(rowsOf(await db.execute(appliedMigrations))[0]!['count']).toBe(before + 1)
        expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([id])
      } finally {
        await adapter.stop()
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true })
      await earlier.remove()
    }
  }, 30_000)
})

if (process.env['POSTGRES_TEST'] === 'true') {
  describe('Claim lock migration with postgres', () => {
    it('applies on an existing database with jobs', async () => {
      const earlier = await earlierMigrations()
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const client = postgres(CONNECTION_URL, { max: 1, onnotice: () => undefined })
      try {
        const old = drizzlePostgres({ client })
        await migratePostgres(old, { migrationsFolder: earlier.folder, ...MIGRATION_CONFIG })
        expect(rowsOf(await old.execute(claimLockExists))[0]!['present']).toBe(false)
        const id = rowsOf(await old.execute(insertJob))[0]!['id'] as string
        const before = rowsOf(await old.execute(appliedMigrations))[0]!['count'] as number

        const adapter = new PostgresAdapter({ connection: CONNECTION_URL, migrateOnStart: true })
        adapter.setId('upgrade-adapter')
        await adapter.start()
        try {
          expect(rowsOf(await old.execute(claimLockExists))[0]!['present']).toBe(true)
          expect(rowsOf(await old.execute(appliedMigrations))[0]!['count']).toBe(before + 1)
          expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([id])
        } finally {
          await adapter.stop()
        }
      } finally {
        await client.end({ timeout: 5 })
        await deleteDb()
        await earlier.remove()
      }
    }, 30_000)
  })
}

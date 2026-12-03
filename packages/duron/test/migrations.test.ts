import { describe, expect, it } from 'bun:test'
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sql } from 'drizzle-orm'
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite'
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator'
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js'
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator'
import { z } from 'zod/mini'

import { defineAction } from '../src/action.js'
import type { Adapter } from '../src/adapters/adapter.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'
import { JOB_STATUS_COMPLETED } from '../src/constants.js'

import { getPostgresConnection } from './docker.js'

// Migrations at start: the Client and the adapter `migrateOnStart` options, and the built-in
// migrations applied to the adapter's schema.

const MIGRATIONS = join(import.meta.dirname, '..', 'migrations', 'postgres')
const MIGRATION_NAMES = (await readdir(MIGRATIONS))
  .filter((name) => /^\d{14}_/.test(name))
  .toSorted()

type Execute = (query: unknown) => Promise<unknown>

function rowsOf(result: unknown): Array<Record<string, any>> {
  return Array.isArray(result) ? [...result] : (result as { rows: Array<Record<string, any>> }).rows
}

function dbOf(adapter: Adapter): { execute: Execute } {
  return (adapter as unknown as { db: { execute: Execute } }).db
}

async function query(adapter: Adapter, statement: unknown) {
  return rowsOf(await dbOf(adapter).execute(statement))
}

/** The names of the migrations recorded in `<schema>.migrations` (empty when there is no table). */
async function appliedMigrations(adapter: Adapter, schema: string): Promise<string[]> {
  const [table] = await query(
    adapter,
    sql`SELECT to_regclass(format('%I.%I', ${schema}::text, 'migrations')) IS NOT NULL AS present`,
  )
  if (!table!['present']) return []
  const rows = await query(
    adapter,
    sql`SELECT name FROM ${sql.identifier(schema)}.${sql.identifier('migrations')} ORDER BY name`,
  )
  return rows.map((row) => row['name'] as string)
}

async function schemaExists(adapter: Adapter, schema: string): Promise<boolean> {
  const [row] = await query(
    adapter,
    sql`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = ${schema}) AS present`,
  )
  return row!['present'] as boolean
}

/** A copy of the migrations folder with only the first migration. */
async function firstMigrationOnly(): Promise<{ folder: string; remove: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'duron-migrations-'))
  const folder = join(root, 'postgres')
  await cp(join(MIGRATIONS, MIGRATION_NAMES[0]!), join(folder, MIGRATION_NAMES[0]!), {
    recursive: true,
  })
  return { folder, remove: () => rm(root, { recursive: true, force: true }) }
}

const MIGRATION_CONFIG = { migrationsTable: 'migrations', migrationsSchema: 'duron' }

const echo = defineAction()({
  name: 'echo',
  input: z.object({ value: z.string() }),
  output: z.object({ value: z.string() }),
  handler: async (ctx) => ({ value: ctx.input.value }),
})

function clientFor(database: Adapter, options: { migrateOnStart?: boolean } = {}) {
  return new Client({
    database,
    actions: { echo },
    logger: 'error',
    pullInterval: 50,
    ...options,
  })
}

/** A Client without actions: it does not claim jobs (the claim needs the later migrations). */
function idleClientFor(database: Adapter, options: { migrateOnStart?: boolean } = {}) {
  return new Client({
    database,
    logger: 'error',
    pullInterval: 50,
    ...options,
  })
}

interface OpenOptions {
  schema?: string
  migrateOnStart?: boolean
  migrationsFolder?: string
}

interface Engine {
  name: string
  /** A database with only the first migration applied (in the `duron` schema). */
  partlyMigrated: () => Promise<{
    open: (options: OpenOptions) => Adapter
    remove: () => Promise<void>
  }>
  /** An empty database (no Duron schema). */
  empty: () => Promise<{
    open: (options: OpenOptions) => Adapter
    remove: () => Promise<void>
  }>
}

const pgliteEngine: Engine = {
  name: 'pglite',
  partlyMigrated: async () => {
    const first = await firstMigrationOnly()
    const dataDir = await mkdtemp(join(tmpdir(), 'duron-pglite-'))
    const old = drizzlePglite({ connection: dataDir })
    await migratePglite(old, { migrationsFolder: first.folder, ...MIGRATION_CONFIG })
    await old.$client.close()
    await first.remove()
    return {
      open: (options) => new PGLiteAdapter({ connection: dataDir, ...options }),
      remove: () => rm(dataDir, { recursive: true, force: true }),
    }
  },
  empty: async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'duron-pglite-'))
    return {
      open: (options) => new PGLiteAdapter({ connection: dataDir, ...options }),
      remove: () => rm(dataDir, { recursive: true, force: true }),
    }
  },
}

const postgresEngine: Engine = {
  name: 'postgres',
  partlyMigrated: async () => {
    const first = await firstMigrationOnly()
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    const old = drizzlePostgres({ connection: { url: CONNECTION_URL, max: 1, onnotice: () => {} } })
    try {
      await migratePostgres(old, { migrationsFolder: first.folder, ...MIGRATION_CONFIG })
    } finally {
      await old.$client.end()
      await first.remove()
    }
    return {
      open: (options) => new PostgresAdapter({ connection: CONNECTION_URL, ...options }),
      remove: deleteDb,
    }
  },
  empty: async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    return {
      open: (options) => new PostgresAdapter({ connection: CONNECTION_URL, ...options }),
      remove: deleteDb,
    }
  },
}

// For another schema, the bundled SQL is applied with every "duron" identifier replaced
// (see src/adapters/postgres/migrations.ts). That is only correct while "duron" appears only
// as the schema of a qualified name or as the CREATE SCHEMA target, not in a literal or comment.
describe('Bundled migration SQL', () => {
  it('uses the quoted "duron" token only as a schema', async () => {
    for (const name of MIGRATION_NAMES) {
      const migration = await readFile(join(MIGRATIONS, name, 'migration.sql'), 'utf8')
      const tokens = migration.match(/"duron"/g) ?? []
      const schemaPositions =
        migration.match(/"duron"\.(?="[^"]+")|CREATE SCHEMA IF NOT EXISTS "duron";/g) ?? []
      expect({ name, tokens: schemaPositions.length }).toEqual({ name, tokens: tokens.length })
      // The unquoted word appears nowhere else (a comment, a literal or an unquoted name).
      expect({ name, words: migration.match(/duron/g)?.length ?? 0 }).toEqual({
        name,
        words: tokens.length,
      })
    }
  })
})

function runMigrationTests(engine: Engine) {
  describe(`migrateOnStart with ${engine.name}`, () => {
    const cases = [
      { client: undefined, adapter: undefined, migrates: true },
      { client: true, adapter: true, migrates: true },
      { client: false, adapter: undefined, migrates: false },
      { client: false, adapter: true, migrates: false },
      { client: undefined, adapter: false, migrates: false },
      { client: true, adapter: false, migrates: false },
    ] as const

    for (const { client: clientOption, adapter: adapterOption, migrates } of cases) {
      it(`Client ${clientOption ?? 'unset'}, adapter ${adapterOption ?? 'unset'}: ${
        migrates ? 'migrates' : 'does not migrate'
      }`, async () => {
        const database = await engine.partlyMigrated()
        const adapter = database.open(
          adapterOption === undefined ? {} : { migrateOnStart: adapterOption },
        )
        const client = idleClientFor(
          adapter,
          clientOption === undefined ? {} : { migrateOnStart: clientOption },
        )
        try {
          expect(await client.start()).toBe(true)
          expect(await appliedMigrations(adapter, 'duron')).toEqual(
            migrates ? MIGRATION_NAMES : MIGRATION_NAMES.slice(0, 1),
          )
        } finally {
          await client.stop()
          await database.remove()
        }
      })
    }
  })

  describe(`migrationsFolder with ${engine.name}`, () => {
    it('applies the migrations of the given folder', async () => {
      const first = await firstMigrationOnly()
      const database = await engine.empty()
      const adapter = database.open({ migrationsFolder: first.folder })
      const client = idleClientFor(adapter)
      try {
        expect(await client.start()).toBe(true)
        expect(await appliedMigrations(adapter, 'duron')).toEqual(MIGRATION_NAMES.slice(0, 1))
      } finally {
        await client.stop()
        await database.remove()
        await first.remove()
      }
    })
  })

  describe(`Adapter schema other than duron with ${engine.name}`, () => {
    it('migrates the schema, runs a job and stops', async () => {
      const database = await engine.empty()
      const adapter = database.open({ schema: 'duron_dev' })
      const client = clientFor(adapter)
      try {
        expect(await client.start()).toBe(true)
        const result = await client.runActionAndWait('echo', { value: 'dev' })
        expect(result.status).toBe(JOB_STATUS_COMPLETED)
        expect(result.output).toEqual({ value: 'dev' })
        expect(await appliedMigrations(adapter, 'duron_dev')).toEqual(MIGRATION_NAMES)
        expect(await schemaExists(adapter, 'duron')).toBe(false)
        const [jobs] = await query(
          adapter,
          sql`SELECT count(*)::int AS count FROM duron_dev.jobs_archive`,
        )
        expect(jobs!['count']).toBe(1)
        expect(await client.stop()).toBe(true)
      } finally {
        await client.stop().catch(() => undefined)
        await database.remove()
      }
    })

    it('keeps two schemas in one database independent', async () => {
      const database = await engine.empty()
      try {
        // One schema after the other: a PGlite data directory has one engine at a time.
        for (const [schema, value] of [
          ['duron_a', 'a'],
          ['Duron "b"', 'b'],
        ] as const) {
          const adapter = database.open({ schema })
          const client = clientFor(adapter)
          try {
            const result = await client.runActionAndWait('echo', { value })
            expect(result.output).toEqual({ value })
            const { jobs } = await client.getJobs()
            expect(jobs.map((job) => job.input)).toEqual([{ value }])
            expect(await appliedMigrations(adapter, schema)).toEqual(MIGRATION_NAMES)
          } finally {
            await client.stop()
          }
        }
        // The first schema keeps its own job and migrations.
        const adapter = database.open({ schema: 'duron_a' })
        const client = clientFor(adapter)
        try {
          await client.start()
          const { jobs } = await client.getJobs()
          expect(jobs.map((job) => job.input)).toEqual([{ value: 'a' }])
          expect(await appliedMigrations(adapter, 'duron_a')).toEqual(MIGRATION_NAMES)
          expect(await schemaExists(adapter, 'duron')).toBe(false)
        } finally {
          await client.stop()
        }
      } finally {
        await database.remove()
      }
    })

    it('does not apply the migrations again on a migrated duron schema', async () => {
      const database = await engine.empty()
      try {
        for (let start = 0; start < 2; start++) {
          const adapter = database.open({})
          const client = clientFor(adapter)
          try {
            await client.start()
            const rows = await query(
              adapter,
              sql`SELECT name, hash FROM duron.migrations ORDER BY id`,
            )
            expect(rows.map((row) => row['name'])).toEqual(MIGRATION_NAMES)
          } finally {
            await client.stop()
          }
        }
      } finally {
        await database.remove()
      }
    })
  })
}

runMigrationTests(pgliteEngine)
// oxlint-disable-next-line useLiteralKeys
if (process.env['POSTGRES_TEST'] === 'true') {
  runMigrationTests(postgresEngine)
}

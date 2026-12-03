import { describe, expect, it } from 'bun:test'
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api-postgres'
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
import createSchema from '../src/adapters/postgres/schema.js'
import { Client } from '../src/client.js'
import { JOB_STATUS_COMPLETED } from '../src/constants.js'

import { getPostgresConnection } from './docker.js'

// Migrations at start: the Client and the adapter `migrateOnStart` options, the
// `migrationsFolder` option, and an adapter schema other than duron (the built-in migrations
// create only the duron schema).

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

/** The start error for a schema other than duron with the built-in migrations. */
function customSchemaMessage(schema: string): string {
  return (
    `Duron: the adapter schema is "${schema}", but Duron's built-in migrations only create the ` +
    `default "duron" schema. Include Duron's tables in your own Drizzle schema with ` +
    `createSchema('${schema}'), generate the migrations with drizzle-kit, and set ` +
    'migrateOnStart: false. See ' +
    'https://duron-docs.pages.dev/docs/adapters#integrating-duron-schema-into-your-own-drizzle-schema'
  )
}

/** The SQL statements that drizzle-kit generates for `createSchema(schema)` on an empty database. */
async function createSchemaSql(schema: string): Promise<string[]> {
  return generateMigration(
    await generateDrizzleJson({}),
    await generateDrizzleJson({ ...createSchema(schema) }),
  )
}

/** A migrations folder with one migration generated from `createSchema(schema)`. */
async function generatedMigrations(
  schema: string,
): Promise<{ folder: string; name: string; remove: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'duron-app-migrations-'))
  const name = '20270101000000_duron_app'
  await mkdir(join(root, name))
  await writeFile(
    join(root, name, 'migration.sql'),
    (await createSchemaSql(schema)).join('\n--> statement-breakpoint\n'),
  )
  return { folder: root, name, remove: () => rm(root, { recursive: true, force: true }) }
}

/** The schemas of a database, without the system schemas and `public`. */
const SCHEMAS_QUERY = sql`
  SELECT nspname AS name FROM pg_namespace
  WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ('information_schema', 'public')
  ORDER BY nspname
`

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
    /** Run SQL statements in order, outside an adapter (no adapter may be open). */
    apply: (statements: string[]) => Promise<void>
    /** The database's schemas (see SCHEMAS_QUERY; no adapter may be open). */
    schemas: () => Promise<string[]>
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
    // One PGlite engine per data directory at a time: each call opens and closes its own.
    const withDb = async <T>(run: (db: ReturnType<typeof drizzlePglite>) => Promise<T>) => {
      const db = drizzlePglite({ connection: dataDir })
      try {
        return await run(db)
      } finally {
        await db.$client.close()
      }
    }
    return {
      open: (options) => new PGLiteAdapter({ connection: dataDir, ...options }),
      apply: (statements) =>
        withDb(async (db) => {
          for (const statement of statements) await db.execute(sql.raw(statement))
        }),
      schemas: () =>
        withDb(async (db) =>
          rowsOf(await db.execute(SCHEMAS_QUERY)).map((row) => row['name'] as string),
        ),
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
    const withDb = async <T>(run: (db: ReturnType<typeof drizzlePostgres>) => Promise<T>) => {
      const db = drizzlePostgres({
        connection: { url: CONNECTION_URL, max: 1, onnotice: () => {} },
      })
      try {
        return await run(db)
      } finally {
        await db.$client.end()
      }
    }
    return {
      open: (options) => new PostgresAdapter({ connection: CONNECTION_URL, ...options }),
      apply: (statements) =>
        withDb(async (db) => {
          for (const statement of statements) await db.execute(sql.raw(statement))
        }),
      schemas: () =>
        withDb(async (db) =>
          rowsOf(await db.execute(SCHEMAS_QUERY)).map((row) => row['name'] as string),
        ),
      remove: deleteDb,
    }
  },
}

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
    it('fails at start with the built-in migrations, before it changes the database', async () => {
      const database = await engine.empty()
      try {
        const client = clientFor(database.open({ schema: 'duron_app' }))
        try {
          const error = await client.start().then(
            () => null,
            (reason: unknown) => reason,
          )
          expect(error).toBeInstanceOf(Error)
          expect((error as Error).message).toBe(customSchemaMessage('duron_app'))
        } finally {
          await client.stop().catch(() => undefined)
        }
        expect(await database.schemas()).toEqual([])
      } finally {
        await database.remove()
      }
    })

    for (const off of ['adapter', 'Client'] as const) {
      it(`runs a job on tables created from createSchema() with migrateOnStart: false on the ${off}`, async () => {
        const database = await engine.empty()
        try {
          await database.apply(await createSchemaSql('duron_app'))
          const adapter = database.open(
            off === 'adapter'
              ? { schema: 'duron_app', migrateOnStart: false }
              : { schema: 'duron_app' },
          )
          const client = clientFor(adapter, off === 'Client' ? { migrateOnStart: false } : {})
          try {
            expect(await client.start()).toBe(true)
            const result = await client.runActionAndWait('echo', { value: 'app' })
            expect(result.status).toBe(JOB_STATUS_COMPLETED)
            expect(result.output).toEqual({ value: 'app' })
            const [jobs] = await query(
              adapter,
              sql`SELECT count(*)::int AS count FROM duron_app.jobs_archive`,
            )
            expect(jobs!['count']).toBe(1)
          } finally {
            await client.stop()
          }
          expect(await database.schemas()).toEqual(['duron_app'])
        } finally {
          await database.remove()
        }
      })
    }

    it('applies a migrationsFolder generated from createSchema() and runs a job', async () => {
      // A drizzle-kit migration creates its schema without IF NOT EXISTS: it applies only when
      // the migrations table is in another schema.
      const generated = await generatedMigrations('duron_app')
      const database = await engine.empty()
      try {
        const adapter = database.open({ schema: 'duron_app', migrationsFolder: generated.folder })
        const client = clientFor(adapter)
        try {
          expect(await client.start()).toBe(true)
          const result = await client.runActionAndWait('echo', { value: 'app' })
          expect(result.output).toEqual({ value: 'app' })
          // The applied migrations are recorded in duron.migrations, whatever the schema.
          expect(await appliedMigrations(adapter, 'duron')).toEqual([generated.name])
        } finally {
          await client.stop()
        }
        expect(await database.schemas()).toEqual(['duron', 'duron_app'])
      } finally {
        await database.remove()
        await generated.remove()
      }
    })
  })

  describe(`Default schema with ${engine.name}`, () => {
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
        expect(await database.schemas()).toEqual(['duron'])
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

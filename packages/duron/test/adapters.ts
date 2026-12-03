import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { defineRelations } from 'drizzle-orm/relations'

import type { Adapter } from '../src/adapters/adapter.js'
import { type DB, PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { getPostgresConnection } from './docker.js'

export type { Adapter } from '../src/adapters/adapter.js'

export type AdapterInstance = {
  adapter: Adapter
  deleteDb: () => Promise<void>
  connectionUrl: string
}

/**
 * Factory options are adapter options plus `fresh`.
 *
 * The database starts with all migrations applied (copied from a template or snapshot that
 * was migrated once), so `migrateOnStart` only checks them. It starts empty, as a new
 * database, when `fresh: true` or `migrateOnStart: false`. Use `fresh: true` in a test that
 * observes the migrations themselves (their SQL, or the tables before they exist).
 */
export type FactoryOptions = { fresh?: boolean; [option: string]: any }

export interface AdapterFactory {
  name: 'postgres' | 'pglite'
  create: (options?: FactoryOptions) => Promise<AdapterInstance>
}

const wantsMigrated = ({ fresh = false, migrateOnStart }: FactoryOptions) =>
  !fresh && migrateOnStart !== false

export const postgresFactory: AdapterFactory = {
  name: 'postgres',
  create: async ({ fresh, ...options }: FactoryOptions = {}) => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
      migrated: wantsMigrated({ fresh, ...options }),
    })

    return {
      adapter: new PostgresAdapter({
        connection: CONNECTION_URL,
        migrateOnStart: true,
        ...options,
      }),
      deleteDb,
      connectionUrl: CONNECTION_URL,
    }
  },
}

/**
 * PGlite data directories, dumped once per process. Starting a PGlite engine from a dump
 * skips `initdb`, which is most of the cost of a new in-memory engine (about 450 ms of
 * 500 ms); the migrations themselves are cheap.
 */
const snapshots = new Map<'base' | 'migrated', Promise<File | Blob>>()
function pgliteSnapshot(kind: 'base' | 'migrated') {
  let snapshot = snapshots.get(kind)
  if (!snapshot) {
    snapshot = (async () => {
      const engine = new PGlite()
      try {
        // dumpDataDir does not wait for the engine to be ready (it never settles before).
        await engine.waitReady
        if (kind === 'migrated') {
          // The same migrator and options as PGLiteAdapter `migrateOnStart`.
          await migrate(drizzle({ client: engine }), {
            migrationsFolder: new URL('../migrations/postgres', import.meta.url).pathname,
            migrationsTable: 'migrations',
            migrationsSchema: 'duron',
          })
        }
        return await engine.dumpDataDir('none')
      } finally {
        await engine.close()
      }
    })()
    snapshot.catch(() => snapshots.delete(kind))
    snapshots.set(kind, snapshot)
  }
  return snapshot
}

/** Set only while `SnapshotPGLiteAdapter` is constructed (the base constructor calls `_initDb`). */
let constructingFrom: File | Blob | undefined

/**
 * `PGLiteAdapter` whose in-memory engine starts from a dumped data directory. Only `_initDb`
 * differs, and only in the engine it gives Drizzle: relations and the SQL gate logger are
 * the same as in `PGLiteAdapter._initDb` (src/adapters/postgres/pglite.ts); keep them equal.
 */
class SnapshotPGLiteAdapter extends PGLiteAdapter {
  // Duron reports `constructor.name` as the backend (for example in notification failures).
  static {
    Object.defineProperty(this, 'name', { value: PGLiteAdapter.name })
  }

  protected override _initDb() {
    const snapshot = constructingFrom
    if (!snapshot) return super._initDb()
    const { schema: _schema, ...tables } = this.tables
    const relations = defineRelations(tables)
    const logger = { logQuery: () => this._assertSql() }
    const client = new PGlite({ loadDataDir: snapshot })
    this.db = drizzle({ client, relations, logger }) as unknown as DB
  }
}

export const pgliteFactory: AdapterFactory = {
  name: 'pglite',
  create: async ({ fresh, ...options }: FactoryOptions = {}) => {
    const options_ = { connection: ':memory:', migrateOnStart: true, ...options }
    // A file-backed engine (a directory as `connection`) is not started from a snapshot.
    const snapshot =
      options_.connection === ':memory:'
        ? await pgliteSnapshot(wantsMigrated({ fresh, ...options }) ? 'migrated' : 'base')
        : undefined
    constructingFrom = snapshot
    let adapter: PGLiteAdapter
    try {
      adapter = new SnapshotPGLiteAdapter(options_)
    } finally {
      constructingFrom = undefined
    }
    return {
      adapter,
      deleteDb: () => Promise.resolve(),
      connectionUrl: ':memory:',
    }
  },
}

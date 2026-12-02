import { join } from 'node:path'

import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { defineRelations } from 'drizzle-orm/relations'

import { lifecycleFor } from '../../lifecycle.js'

import { type AdapterOptions, PostgresBaseAdapter } from './base.js'
import type createSchema from './schema.js'

// Only the table entries (exclude the `schema` PgSchema object)
export type DrizzleSchema = Omit<ReturnType<typeof createSchema>, 'schema'>

export type DB = ReturnType<typeof drizzle<ReturnType<typeof defineRelations<DrizzleSchema>>>>

/**
 * PGLite adapter implementation for Duron.
 * Extends PostgresAdapter to work with PGLite (in-memory PostgreSQL).
 *
 * @template Options - The adapter options type
 */
export class PGLiteAdapter extends PostgresBaseAdapter<DB, string | undefined> {
  #listenerCounts = new Map<string, number>()
  #removeListeners = new Set<() => void>()
  /**
   * Start the adapter.
   * Runs migrations if enabled and sets up database listeners.
   *
   * @returns Promise resolving to `true` if started successfully, `false` otherwise
   */
  protected override async _start() {
    if (this.migrateOnStart) {
      // One migrator at a time (see _migrateLocked); the transaction runs the migrations.
      await this._migrateLocked('duron', (tx) =>
        migrate(tx as unknown as typeof this.db, {
          migrationsFolder: join(import.meta.dirname, '..', '..', '..', 'migrations', 'postgres'),
          migrationsTable: 'migrations',
          migrationsSchema: 'duron',
        }),
      )
    }

    await super._start()
  }

  protected override async _close() {
    for (const remove of this.#removeListeners) remove()
    try {
      if (!this.db.$client.closed) await this.db.$client.close()
    } finally {
      // A rejected reply does not erase positive engine-closure evidence. Keep
      // that error for this attempt, but discharge the released listener resources.
      if (this.db.$client.closed) await super._close()
    }
  }

  /**
   * No idle timeout for claims: PGlite has one in-process session, so no other claim can wait
   * for a stalled claim, and when the timeout fires, the engine stops answering.
   */
  protected override _claimIdleTimeout(): string | undefined {
    return undefined
  }

  protected override _canCleanup(): boolean {
    return !this.db.$client.closed && super._canCleanup()
  }

  /**
   * Map database query results to the expected format.
   * PGLite returns results in a `rows` property, so we extract that.
   *
   * @param result - The raw database query result
   * @returns The mapped result (result.rows)
   */
  protected override _map(result: any) {
    return result.rows
  }

  /**
   * Initialize the PGLite database connection.
   * Creates a new Drizzle instance without connection options.
   */
  protected override _initDb() {
    let connection = ':memory:'
    // it means that the user is using a file path, so we need to use the file path
    if (typeof this.connection === 'string' && !this.connection.startsWith('postgres://')) {
      connection = this.connection
    }
    const { schema: _schema, ...tables } = this.tables
    const relations = defineRelations(tables)
    // Pinned Drizzle no-cache execution calls this immediately before issuing SQL,
    // including builders and migration/session queries. It is not cancellation.
    const logger = { logQuery: () => this._assertSql() }
    if (connection === ':memory:') {
      this.db = drizzle({ relations, logger }) as unknown as DB
    } else {
      this.db = drizzle({ connection, relations, logger }) as unknown as DB
    }
  }

  /**
   * Send a PGLite notification.
   *
   * @param event - The event name
   * @param data - The data to send
   * @returns Promise resolving to `void`
   */
  protected override async _notify(event: string, data: any): Promise<void> {
    if (!this._allowNotification(event, data)) return
    let stage: 'preparation' | 'submission' = 'preparation'
    try {
      const channel = `${this.schema}.${event}`
      const payload = JSON.stringify(data)
      stage = 'submission'
      await this.db.$client.query('SELECT pg_notify($1, $2)', [channel, payload])
    } catch (err) {
      this._reportNotificationFailure(event, data, stage, err)
    }
  }

  /**
   * Listen for PGLite notifications.
   *
   * @param event - The event name to listen for
   * @param callback - Callback function to handle notifications
   * @returns Promise resolving to an object with an `unlisten` function
   */
  protected override async _listen(
    event: string,
    callback: (payload: string) => void,
  ): Promise<{ unlisten: () => void }> {
    const channel = `${this.schema}.${event}`
    this._assertSql()
    const { rows } = await this.db.$client.query<{ identifier: string }>(
      'SELECT quote_ident($1) AS identifier',
      [channel],
    )
    const identifier = rows[0]!.identifier
    // Stop may win while quoting the identifier. Do not acquire another resource.
    if (!lifecycleFor(this).accepting) return { unlisten: () => undefined }

    const off = this.db.$client.onNotification((receivedChannel, payload) => {
      if (receivedChannel === channel && lifecycleFor(this).accepting) callback(payload)
    })
    this.#listenerCounts.set(channel, (this.#listenerCounts.get(channel) ?? 0) + 1)
    let localRemoved = false
    const remove = () => {
      if (localRemoved) return
      localRemoved = true
      off()
      this.#removeListeners.delete(remove)
      const count = (this.#listenerCounts.get(channel) ?? 1) - 1
      if (count) this.#listenerCounts.set(channel, count)
      else this.#listenerCounts.delete(channel)
    }
    this.#removeListeners.add(remove)

    let released = false
    let pending: Promise<void> | null = null
    const unlisten = (): Promise<void> => {
      if (released) return Promise.resolve()
      if (pending) return pending
      remove()
      pending = Promise.resolve()
        .then(async () => {
          // A replacement can register while this cleanup waits to issue SQL.
          // Check ownership here, not before the queued continuation.
          if (!this.#listenerCounts.has(channel)) {
            this._assertSql()
            await this.db.$client.query(`UNLISTEN ${identifier}`)
          }
          released = true
        })
        .catch((error: unknown) => {
          pending = null
          throw error
        })
      return pending
    }

    try {
      this._assertSql()
      await this.db.$client.query(`LISTEN ${identifier}`)
      return { unlisten }
    } catch (error) {
      remove()
      // A failed reply cannot prove LISTEN did not execute. Keep SQL cleanup owed.
      this._registerListenerCleanup(event, unlisten)
      throw error
    }
  }
}

export const pgliteAdapter = (options: AdapterOptions<string | undefined>) => {
  return new PGLiteAdapter(options)
}

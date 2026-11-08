import { join } from 'node:path'

import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { defineRelations } from 'drizzle-orm/relations'
import type { Options as PostgresOptions } from 'postgres'

import { lifecycleFor } from '../../lifecycle.js'

import { type AdapterOptions, PostgresBaseAdapter } from './base.js'
import { PostgresPruneLock } from './prune-lock.js'
import type createSchema from './schema.js'

// Only the table entries (exclude the `schema` PgSchema object)
export type DrizzleSchema = Omit<ReturnType<typeof createSchema>, 'schema'>

// Re-export types for backward compatibility
export type { Job, JobStep } from '../adapter.js'

const noop = () => {
  // do nothing
}

export type DB = ReturnType<typeof drizzle<ReturnType<typeof defineRelations<DrizzleSchema>>>>

/**
 * PostgreSQL adapter implementation for Duron.
 * Uses Drizzle ORM to interact with PostgreSQL database.
 *
 * @template Options - The adapter options type
 */
export class PostgresAdapter extends PostgresBaseAdapter<DB, PostgresOptions<any> | string> {
  private pruneLock: PostgresPruneLock | undefined

  protected override _acquirePruneLock(): Promise<boolean> {
    this.pruneLock ??= new PostgresPruneLock(this.connection, lifecycleFor(this), (error) =>
      this._retirePruning(error),
    )
    return this.pruneLock.acquire()
  }

  protected override async _releasePruneLock(): Promise<void> {
    await this.pruneLock?.release()
  }

  protected override async _closePruneLock(): Promise<void> {
    await this.pruneLock?.faultClose()
  }

  /**
   * Initialize the database connection and Drizzle instance.
   */
  protected override _initDb() {
    const postgresConnection =
      typeof this.connection === 'string'
        ? {
            url: this.connection,
          }
        : this.connection

    const { schema: _schema, ...tables } = this.tables
    const relations = defineRelations(tables)
    this.db = drizzle({
      connection: {
        ...postgresConnection,
        onnotice: noop,
        debug: (connection: number, query: string, parameters: any[], paramTypes: any[]) => {
          this.logger?.trace({ connection, query, parameters, paramTypes }, `PostgresAdapter query`)
        },
      },
      relations,
      // Pinned Drizzle no-cache statement gate, including migration/session SQL.
      // Keep the driver's debug callback observational, never a query veto.
      logger: { logQuery: () => this._assertSql() },
    })
  }

  // ============================================================================
  // Lifecycle Methods
  // ============================================================================

  /**
   * Start the adapter.
   * Runs migrations if enabled and sets up database listeners.
   *
   * @returns Promise resolving to `true` if started successfully, `false` otherwise
   */
  protected override async _start() {
    if (this.migrateOnStart) {
      await migrate(this.db, {
        migrationsFolder: join(import.meta.dirname, '..', '..', '..', 'migrations', 'postgres'),
        migrationsTable: 'migrations',
        migrationsSchema: 'duron',
      })
    }
    await super._start()
  }

  /**
   * Stop the adapter.
   * Closes the database connection.
   *
   * @returns Promise resolving to `true` if stopped successfully, `false` otherwise
   */
  protected override async _close() {
    if (this.ownedClosed) return
    await this.db.$client.end({ timeout: 5 })
    await super._close()
  }

  // ============================================================================
  // Protected Methods
  // ============================================================================

  /**
   * Send a PostgreSQL notification.
   *
   * @param event - The event name
   * @param data - The data to send
   * @returns Promise resolving to `void`
   */
  protected override async _notify(event: string, data: any): Promise<void> {
    if (!this._allowNotification(event, data)) return
    this.logger?.debug({ event, data }, `[PostgresAdapter] Notify ${event}`)
    let stage: 'preparation' | 'submission' = 'preparation'
    try {
      const channel = `${this.schema}.${event}`
      const payload = JSON.stringify(data)
      stage = 'submission'
      await this.db.$client.notify(channel, payload)
    } catch (err) {
      this._reportNotificationFailure(event, data, stage, err)
    }
  }

  /**
   * Listen for PostgreSQL notifications.
   *
   * @param event - The event name to listen for
   * @param callback - Callback function to handle notifications
   * @returns Promise resolving to an object with an `unlisten` function
   */
  protected override async _listen(
    event: string,
    callback: (payload: string) => void,
  ): Promise<{ unlisten: () => void }> {
    this._assertSql()
    return await this.db.$client.listen(`${this.schema}.${event}`, (payload: string) => {
      if (lifecycleFor(this).accepting) callback(payload)
    })
  }
}

export const postgresAdapter = (options: AdapterOptions<PostgresOptions<any> | string>) => {
  return new PostgresAdapter(options)
}

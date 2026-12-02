import { join } from 'node:path'

import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { defineRelations } from 'drizzle-orm/relations'
import type { Options as PostgresOptions } from 'postgres'

import { driverEndTimeout, lifecycleFor } from '../../lifecycle.js'
import type { WaitReadBudget } from '../../wait-read.js'

import { type AdapterOptions, PostgresBaseAdapter, type PruneLockReplacement } from './base.js'
import { pruneLockKeyText } from './prune-key.js'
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
  /** The next lock replaces a lost one (see `_resetPruneLock`). */
  private pruneLockReplaced = false

  protected override async _executeWaitRead<T>(
    budget: WaitReadBudget,
    work: () => Promise<T>,
  ): Promise<T> {
    // Arbitrary overrides can use this.db themselves. Pinning a transaction around
    // those calls can deadlock a max:1 pool and would not bound their own SQL.
    if (!this._waitReadsAreBuiltIn()) return super._executeWaitRead(budget, work)
    budget.remaining('transaction acquisition')
    let callback: Promise<T> | undefined
    try {
      return await this.db.transaction((tx) => {
        callback = (async () => {
          budget.remaining('transaction setup')
          // Explicitly keep wait reads READ COMMITTED even with a different inherited
          // default. Do not supply Drizzle config, which runs before our budget gate.
          await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`)
          budget.remaining('transaction setup result')
          return this._withWaitRead(
            tx,
            budget,
            async (remaining) => {
              await tx.execute(sql`SELECT set_config('statement_timeout',
              (CASE WHEN setting::bigint > 0 AND setting::bigint < ${remaining}
                THEN setting::bigint ELSE ${remaining} END)::text, true)
              FROM pg_settings WHERE name = 'statement_timeout'`)
            },
            work,
          )
        })().finally(() => {
          budget.stage = 'transaction cleanup'
        })
        return callback
      })
    } finally {
      // postgres.js can reject begin() on connection close before its callback
      // finishes. Neither that race nor observer expiry discharges callback work.
      await callback?.catch(() => undefined)
    }
  }

  protected override _acquirePruneLock(): Promise<boolean> {
    this.pruneLock ??= new PostgresPruneLock(
      this.connection,
      lifecycleFor(this),
      (error) => this._retirePruning(error),
      this.pruneLockReplaced,
      pruneLockKeyText(this.schema),
    )
    return this.pruneLock.acquire()
  }

  protected override async _releasePruneLock(): Promise<void> {
    await this.pruneLock?.release()
  }

  protected override async _closePruneLock(): Promise<void> {
    await this.pruneLock?.faultClose()
  }

  protected override _pruneLockReplacement(): PruneLockReplacement {
    return this.pruneLock?.replacementKind ?? 'none'
  }

  protected override _resetPruneLock(): void {
    // Its session is confirmed closed and its obligations are done: forget them and the lock.
    this.pruneLock?.dispose()
    this.pruneLock = undefined
    this.pruneLockReplaced = true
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

  /**
   * Stop the adapter.
   * Closes the database connection.
   *
   * @returns Promise resolving to `true` if stopped successfully, `false` otherwise
   */
  protected override async _close() {
    if (this.ownedClosed) return
    await this.db.$client.end({ timeout: driverEndTimeout(lifecycleFor(this)) })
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

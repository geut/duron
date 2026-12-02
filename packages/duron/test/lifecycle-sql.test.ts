import { describe, expect, it } from 'bun:test'

import type { SQL } from 'drizzle-orm'

import type { Job } from '../src/adapters/adapter.js'
import { lifecycleFor } from '../src/lifecycle.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

/** Shutdown budget of the tests that wait for a phase to time out. */
const BUDGET = 300

type Row = Record<string, unknown>
type SqlProbe = Adapter & {
  _close: () => Promise<void>
  _transaction: <T>(work: (tx: unknown) => Promise<T>, config?: unknown) => Promise<T>
  _getJobFromTable: (id: string, table: unknown) => Promise<Job | null>
  db: {
    execute: (query: SQL) => Promise<unknown>
    dialect: { sqlToQuery: (query: SQL) => { sql: string } }
    transaction: <T>(work: (tx: unknown) => Promise<T>, config?: unknown) => Promise<T>
    $client: {
      query?: (text: string, params?: unknown[]) => Promise<{ rows: Row[] }>
      unsafe?: (text: string, params?: unknown[]) => PromiseLike<Row[]>
      closed?: boolean
      close?: () => Promise<void>
      end?: (options: { timeout: number }) => Promise<void>
    }
  }
}

// Public calls remain the primary seam. Holds delay a settled helper result or
// transaction callback; the close fault deliberately leaves native SQL usable.
// Native observer queries are test diagnostics, not application continuations.
for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Lifecycle SQL with ${factory.name}`, () => {
    it('gates imported migration continuations after startup settlement expires', async () => {
      // Fresh: holds a migration statement and checks that the tables do not exist yet.
      const instance = await factory.create({ fresh: true })
      const adapter = instance.adapter as SqlProbe
      adapter.setId('migration-cutoff')
      // The phase waits its whole budget: a short one keeps the test fast.
      lifecycleFor(adapter).shutdownTimeout = BUDGET
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const close = adapter._close.bind(adapter)
      const transaction = adapter.db.transaction.bind(adapter.db)
      const closeFailure = new Error('injected before owned close')
      const driver = adapter.db.$client
      let held = false
      // Migrations run on the migration transaction (see _migrateLocked): hold its statements.
      adapter.db.transaction = (work, config) =>
        transaction((tx) => {
          const probe = tx as { execute: (query: SQL) => Promise<unknown> }
          const execute = probe.execute.bind(tx)
          probe.execute = async (query) => {
            const result = await execute(query)
            if (
              !held &&
              adapter.db.dialect.sqlToQuery(query).sql.includes('CREATE SCHEMA IF NOT EXISTS')
            ) {
              held = true
              entered.resolve()
              await release.promise
            }
            return result
          }
          return work(tx)
        }, config)
      adapter._close = async () => {
        throw closeFailure
      }
      const started = adapter.start()
      // Observe immediately: the original startup is deliberately held beyond stop's budget.
      void started.catch(() => undefined)
      try {
        await entered.promise
        const stopped = await adapter.stop().catch((error: unknown) => error)
        expect(stopped).toBeInstanceOf(AggregateError)
        const errors = (stopped as AggregateError).errors
        expect(errors.some((error) => String(error).includes('startup settlement'))).toBe(true)
        expect(errors).toContain(closeFailure)
        release.resolve()
        const startError = await started.catch((error: unknown) => error)
        expect(startError).toBeInstanceOf(AggregateError)
        expect(String((startError as AggregateError).errors[0])).toContain(
          'ordinary work has drained',
        )
        const statement = "SELECT to_regclass('duron.clients') AS relation"
        // postgres.js 4 Result arrays fail toMatchObject against plain arrays; compare row copies.
        const rows = driver.query
          ? (await driver.query(statement)).rows
          : [...(await driver.unsafe!(statement))]
        expect(rows).toMatchObject([{ relation: null }])
        adapter._close = close
        expect(await adapter.stop()).toBe(true)
      } finally {
        release.resolve()
        await started.catch(() => undefined)
        adapter.db.transaction = transaction
        adapter._close = close
        await adapter.stop().catch(() => undefined)
        if (driver.close && !driver.closed) await driver.close()
        await driver.end?.({ timeout: 5 })
        await instance.deleteDb()
      }
    }, 30_000)

    it('blocks the next statement in an admitted read after drain even when close has failed', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as SqlProbe
      adapter.setId('sql-read-cutoff')
      // The phase waits its whole budget: a short one keeps the test fast.
      lifecycleFor(adapter).shutdownTimeout = BUDGET
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const close = adapter._close.bind(adapter)
      const read = adapter._getJobFromTable.bind(adapter)
      const closeFailure = new Error('injected before owned close')
      const driver = adapter.db.$client
      const native = async (text: string): Promise<Row[]> =>
        driver.query ? (await driver.query(text)).rows : [...(await driver.unsafe!(text))]
      let completedReads = 0
      let operation: Promise<Job | null> | undefined
      try {
        await adapter.start()
        adapter._getJobFromTable = async (id, table) => {
          const result = await read(id, table)
          if (++completedReads === 1) {
            entered.resolve()
            await release.promise
          }
          return result
        }
        adapter._close = async () => {
          throw closeFailure
        }
        operation = adapter.getJobById(crypto.randomUUID())
        await entered.promise
        const stopped = await adapter.stop().catch((error: unknown) => error)
        expect(stopped).toBeInstanceOf(AggregateError)
        expect((stopped as AggregateError).errors).toContain(closeFailure)
        expect((await native('SELECT 1 AS usable'))[0]?.['usable']).toBe(1)
        release.resolve()
        await expect(operation).rejects.toThrow('ordinary work has drained')
        expect(completedReads).toBe(1)
        adapter._close = close
        expect(await adapter.stop()).toBe(true)
      } finally {
        release.resolve()
        await operation?.catch(() => undefined)
        adapter._close = close
        adapter._getJobFromTable = read
        await adapter.stop().catch(() => undefined)
        if (driver.close && !driver.closed) await driver.close()
        await driver.end?.({ timeout: 5 })
        await instance.deleteDb()
      }
    }, 30_000)

    it('rolls back rather than committing a transaction callback that completes after drain', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as SqlProbe
      adapter.setId('sql-transaction-cutoff')
      // The phase waits its whole budget: a short one keeps the test fast.
      lifecycleFor(adapter).shutdownTimeout = BUDGET
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const close = adapter._close.bind(adapter)
      const transaction = adapter._transaction.bind(adapter)
      const closeFailure = new Error('injected before owned close')
      const driver = adapter.db.$client
      const native = async (text: string, params?: unknown[]): Promise<Row[]> =>
        driver.query
          ? (await driver.query(text, params)).rows
          : [...(await driver.unsafe!(text, params))]
      let operation: Promise<boolean> | undefined
      try {
        await adapter.start()
        const jobId = await adapter.createJob({
          queue: 'transaction-cutoff',
          groupKey: 'tx',
          input: {},
          timeoutMs: 30_000,
          checksum: 'tx',
          concurrencyLimit: 1,
          concurrencyStepLimit: 1,
        })
        // The cancellation's callback (inside the built-in transaction guard) completes only
        // after the drain: the guard rejects it, so the transaction rolls back.
        adapter._transaction = (work, config) =>
          transaction(async (tx) => {
            const result = await work(tx)
            entered.resolve()
            await release.promise
            return result
          }, config)
        adapter._close = async () => {
          throw closeFailure
        }
        operation = adapter.cancelJob({ jobId: jobId! })
        await entered.promise
        const stopped = await adapter.stop().catch((error: unknown) => error)
        expect(stopped).toBeInstanceOf(AggregateError)
        expect((stopped as AggregateError).errors).toContain(closeFailure)
        release.resolve()
        await expect(operation).rejects.toThrow('ordinary work has drained')
        // Native state proves rollback while the failed-close engine/session is usable.
        expect(
          await native('SELECT status FROM duron.jobs_active WHERE id = $1', [jobId]),
        ).toMatchObject([{ status: 'created' }])
        expect(await native('SELECT id FROM duron.jobs_archive WHERE id = $1', [jobId])).toEqual([])
        adapter._close = close
        expect(await adapter.stop()).toBe(true)
      } finally {
        release.resolve()
        await operation?.catch(() => undefined)
        adapter._close = close
        adapter._transaction = transaction
        await adapter.stop().catch(() => undefined)
        if (driver.close && !driver.closed) await driver.close()
        await driver.end?.({ timeout: 5 })
        await instance.deleteDb()
      }
    }, 40_000)
  })
}

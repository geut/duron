import { describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'
import postgres from 'postgres'

import { defineAction } from '../src/action.js'
import { Client } from '../src/client.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

type Row = Record<string, unknown>
type StartupProbe = Adapter & {
  _close: () => Promise<void>
  _listen: (
    event: string,
    callback: (payload: string) => void,
  ) => Promise<{ unlisten: () => void | Promise<void> }>
  db: {
    execute: (query: SQL) => Promise<unknown>
    transaction: <T>(work: (tx: unknown) => Promise<T>, config?: unknown) => Promise<T>
    dialect: { sqlToQuery: (query: SQL) => { sql: string } }
    $client: {
      query?: (text: string) => Promise<{ rows: Row[] }>
      unsafe?: (text: string) => PromiseLike<Row[]>
      closed?: boolean
      close?: () => Promise<void>
      end?: (options: { timeout: number }) => Promise<void>
    }
  }
}

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Partial startup with ${factory.name}`, () => {
    for (const stage of [
      'migration',
      'startup-GC',
      'first-listener',
      'second-listener',
      'recovery',
    ] as const) {
      it(`automatically cleans ${stage} failure with native resource proof`, async () => {
        // Fresh: the migration stage observes migration SQL and the tables before they exist.
        const instance = await factory.create({ fresh: true })
        const adapter = instance.adapter as StartupProbe
        const client = new Client({
          id: `failure-${stage}`,
          database: adapter,
          syncPattern: 'hybrid',
          logger: 'silent',
          actions: { noop: defineAction()({ name: 'startup-noop', handler: async () => ({}) }) },
        })
        const driver = adapter.db.$client
        const observer =
          factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
        const execute = adapter.db.execute.bind(adapter.db)
        const transaction = adapter.db.transaction.bind(adapter.db)
        const listen = adapter._listen.bind(adapter)
        const close = adapter._close.bind(adapter)
        const native = async (statement: string): Promise<Row[]> =>
          driver.query ? (await driver.query(statement)).rows : await driver.unsafe!(statement)
        let failure: unknown = new Error(`injected ${stage} reply failure`)
        let injected = false
        let registrations = 0
        let closes = 0
        let remaining: unknown
        const nativeFailure = async (run = execute): Promise<never> => {
          // Actual22012, or42P01 for an UNEXPECTED relation, at a labelled
          // substituted SQL boundary. Not an ACL/network/migration-content claim.
          try {
            await run(
              stage === 'startup-GC'
                ? sql`SELECT * FROM duron.unexpected_missing_relation`
                : sql`SELECT 1 / 0`,
            )
          } catch (error) {
            failure = error
            throw error
          }
          throw new Error('Expected native division-by-zero failure')
        }
        adapter.db.execute = async (query) => {
          const text = adapter.db.dialect.sqlToQuery(query).sql
          if (
            stage === 'startup-GC' &&
            text.includes('DELETE FROM "duron"."clients"') &&
            !injected
          ) {
            injected = true
            return nativeFailure()
          }
          return execute(query)
        }
        // Migrations run on the migration transaction (see _migrateLocked): fail its first
        // migration statement there.
        adapter.db.transaction = (work, config) =>
          transaction((tx) => {
            const probe = tx as { execute: (query: SQL) => Promise<unknown> }
            const run = probe.execute.bind(tx)
            probe.execute = async (query) => {
              const text = adapter.db.dialect.sqlToQuery(query).sql
              if (
                stage === 'migration' &&
                text.includes('CREATE SCHEMA IF NOT EXISTS') &&
                !injected
              ) {
                injected = true
                return nativeFailure(run)
              }
              return run(query)
            }
            return work(tx)
          }, config)
        adapter._listen = async (event, callback) => {
          const handle = await listen(event, callback)
          registrations++
          const target = stage === 'first-listener' ? 1 : stage === 'second-listener' ? 2 : 0
          if (registrations === target) {
            // Native allocation succeeded, but no handle reaches the base caller.
            injected = true
            throw failure
          }
          return handle
        }
        if (stage === 'recovery')
          adapter.recoverJobs = async () => {
            injected = true
            const before = await native('SELECT count(*)::int AS count FROM duron.clients')
            expect(before[0]?.['count']).toBe(1)
            return nativeFailure()
          }
        adapter._close = async () => {
          closes++
          const table = await native("SELECT to_regclass('duron.clients') AS relation")
          remaining =
            table[0]?.['relation'] === null
              ? null
              : (await native('SELECT count(*)::int AS count FROM duron.clients'))[0]?.['count']
          await close()
        }
        try {
          const result = await client.start().catch((error: unknown) => error)
          expect(injected).toBe(true)
          expect(result).toBe(failure)
          if (stage === 'migration' || stage === 'startup-GC' || stage === 'recovery') {
            expect((failure as Error).cause).toMatchObject({
              code: stage === 'startup-GC' ? '42P01' : '22012',
            })
          }
          expect(remaining).toBe(stage === 'migration' ? null : 0)
          expect(closes).toBe(1)
          if (stage === 'first-listener') expect(registrations).toBe(1)
          if (stage === 'second-listener') expect(registrations).toBe(2)
          expect(await client.stop()).toBe(true)
          expect(await client.start()).toBe(false)
          expect(closes).toBe(1)
          if (observer) {
            const sessions = await observer`
              SELECT count(*)::int AS count FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
            `
            expect(sessions[0]!['count']).toBe(0)
          } else expect(driver.closed).toBe(true)
        } finally {
          adapter.db.execute = execute
          adapter._listen = listen
          adapter._close = close
          await client.stop().catch(() => undefined)
          if (driver.close && !driver.closed) await driver.close()
          await driver.end?.({ timeout: 5 })
          await observer?.end({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)
    }
  })
}

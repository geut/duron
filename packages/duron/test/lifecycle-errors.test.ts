import { describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'
import postgres from 'postgres'

import { Client } from '../src/client.js'
import { lifecycleFor } from '../src/lifecycle.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

type ErrorProbe = Adapter & {
  _start: () => Promise<void>
  _stop: () => Promise<void>
  _close: () => Promise<void>
  db: {
    execute: (query: SQL) => Promise<unknown>
    $client: {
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
  describe(`Lifecycle errors with ${factory.name}`, () => {
    it('reports a quiesce hook failure in the stop attempt that observed it, not in later ones', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter
      adapter.setId('quiesce-failure')
      try {
        expect(await adapter.start()).toBe(true)
        lifecycleFor(adapter).onQuiesce(() => Promise.reject(new Error('injected quiesce failure')))
        await expect(adapter.stop()).rejects.toThrow('injected quiesce failure')
        // The failure was reported once; a repeated stop has nothing left to report.
        expect(await adapter.stop()).toBe(true)
      } finally {
        await adapter.stop().catch(() => undefined)
        await instance.deleteDb()
      }
    }, 20_000)

    it('does not suppress an expected-relation absence after successful initialization', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as ErrorProbe
      const client = new Client({
        id: 'missing-after-start',
        database: adapter,
        syncPattern: false,
        logger: 'silent',
      })
      const observer =
        factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
      try {
        await client.start()
        // Native fault confined to this test's owned database/engine.
        await adapter.db.execute(sql`DROP TABLE duron.clients`)
        const failure = await client.stop().catch((error: unknown) => error)
        expect(failure).toBeInstanceOf(Error)
        expect((failure as Error).cause).toMatchObject({ code: '42P01' })
        await expect(client.stop()).rejects.toBe(failure)
        if (observer) {
          const sessions = await observer`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
          `
          expect(sessions[0]!['count']).toBe(0)
        } else expect(adapter.db.$client.closed).toBe(true)
      } finally {
        await client.stop().catch(() => undefined)
        const driver = adapter.db.$client
        if (driver.close && !driver.closed) await driver.close()
        await driver.end?.({ timeout: 5 })
        await observer?.end({ timeout: 5 })
        await instance.deleteDb()
      }
    }, 30_000)

    for (const mode of ['stop', 'start-one', 'start-many', 'start-aggregate'] as const) {
      it(`preserves original errors with indexed phase context for ${mode}`, async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as ErrorProbe
        const client = new Client({
          id: `phase-${mode}`,
          database: adapter,
          syncPattern: false,
          logger: 'silent',
        })
        const cleanup = adapter._stop.bind(adapter)
        const close = adapter._close.bind(adapter)
        const startupFailure = new Error('injected initial heartbeat')
        const cleanupFailure =
          mode === 'start-aggregate'
            ? new AggregateError([new Error('nested original error')], 'injected cleanup aggregate')
            : new Error('injected cleanup')
        const closeFails = mode === 'stop' || mode === 'start-many'
        const closeFailure = new Error('injected after owned close')
        try {
          if (mode === 'stop') await client.start()
          else
            adapter.heartbeat = async () => {
              throw startupFailure
            }
          adapter._stop = async () => {
            throw cleanupFailure
          }
          adapter._close = async () => {
            await close()
            if (closeFails) throw closeFailure
          }
          const result = await (mode === 'stop' ? client.stop() : client.start()).catch(
            (error: unknown) => error,
          )
          expect(result).toBeInstanceOf(AggregateError)
          const errors =
            mode === 'stop'
              ? [cleanupFailure, closeFailure]
              : closeFails
                ? [startupFailure, cleanupFailure, closeFailure]
                : [startupFailure, cleanupFailure]
          expect((result as AggregateError).errors).toEqual(errors)
          const firstCleanup = mode === 'stop' ? 0 : 1
          if (mode !== 'stop') expect(String(result)).toContain('[0] startup')
          expect(String(result)).toContain(
            `[${firstCleanup}] database cleanup (adapter database cleanup)`,
          )
          if (closeFails) {
            expect(String(result)).toContain(
              `[${firstCleanup + 1}] owned close (adapter owned resources)`,
            )
          }
          adapter._stop = cleanup
          adapter._close = close
          // The stop caller never receives the historical startup failure.
          await expect(client.stop()).rejects.toBe(cleanupFailure)
        } finally {
          adapter._stop = cleanup
          adapter._close = close
          await client.stop().catch(() => undefined)
          const driver = adapter.db.$client
          if (driver.close && !driver.closed) await driver.close()
          await driver.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)
    }

    for (const attemptStart of [false, true]) {
      it(`closes an adapter without an ID after ${attemptStart ? 'failed startup' : 'construction'}`, async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as ErrorProbe
        const observer =
          factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
        try {
          if (attemptStart) {
            const failure = await adapter.start().catch((error: unknown) => error)
            expect(failure).toBeInstanceOf(Error)
            expect(failure).not.toBeInstanceOf(AggregateError)
            expect((failure as Error).message).toBe('Adapter ID is not set')
          }
          expect(await adapter.stop()).toBe(true)
          expect(await adapter.stop()).toBe(true)
          expect(await adapter.start()).toBe(false)
          if (observer) {
            const sessions = await observer`
              SELECT count(*)::int AS count FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
            `
            expect(sessions[0]!['count']).toBe(0)
          } else expect(adapter.db.$client.closed).toBe(true)
        } finally {
          await adapter.stop().catch(() => undefined)
          const driver = adapter.db.$client
          if (driver.close && !driver.closed) await driver.close()
          await driver.end?.({ timeout: 5 })
          await observer?.end({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)
    }
  })
}

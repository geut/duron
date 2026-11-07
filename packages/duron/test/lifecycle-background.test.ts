import { describe, expect, it } from 'bun:test'

import type { SQL } from 'drizzle-orm'

import { Client } from '../src/client.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

type BackgroundProbe = Adapter & {
  _close: () => Promise<void>
  db: {
    execute: (query: SQL) => Promise<unknown>
    dialect: { sqlToQuery: (query: SQL) => { sql: string } }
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
  describe(`Lifecycle background work with ${factory.name}`, () => {
    it('logs periodic heartbeat failure, retries at normal cadence, and does not poison stop', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as BackgroundProbe
      const heartbeat = adapter.heartbeat.bind(adapter)
      const failure = new Error('injected periodic heartbeat failure')
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const calls: number[] = []
      const reports: Array<{ fields: unknown; message: unknown }> = []
      const client = new Client({
        id: 'periodic-error',
        database: adapter,
        syncPattern: false,
        heartbeatInterval: 30,
        logger: 'silent',
      })
      client.logger.error = (fields: unknown, message?: unknown) => {
        reports.push({ fields, message })
      }
      adapter.heartbeat = async () => {
        calls.push(performance.now())
        if (calls.length === 2) throw failure
        if (calls.length === 3) {
          entered.resolve()
          await release.promise
        }
        await heartbeat()
      }
      try {
        expect(await client.start()).toBe(true)
        await entered.promise
        expect(reports).toEqual([
          {
            fields: { error: failure },
            message: '[Duron] Periodic heartbeat failed',
          },
        ])
        expect(calls[2]! - calls[1]!).toBeGreaterThanOrEqual(25)
        expect(await client.start()).toBe(true)
        const stopped = client.stop()
        release.resolve()
        expect(await stopped).toBe(true)
        expect(calls).toHaveLength(3)
      } finally {
        release.resolve()
        await client.stop().catch(() => undefined)
        const driver = adapter.db.$client
        if (driver.close && !driver.closed) await driver.close()
        await driver.end?.({ timeout: 5 })
        await instance.deleteDb()
      }
    }, 30_000)

    for (const [name, target] of [
      ['initial', 1],
      ['periodic', 2],
    ] as const) {
      it(`drains the actual ${name} prune callback and stops its timer immediately`, async () => {
        const instance = await factory.create({
          pruneArchive: { olderThan: '1d', intervalMs: 20 },
        })
        const adapter = instance.adapter as BackgroundProbe
        adapter.setId(`prune-${name}`)
        const execute = adapter.db.execute.bind(adapter.db)
        const close = adapter._close.bind(adapter)
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        let lockCalls = 0
        let closeCalls = 0
        let timer: ReturnType<typeof setTimeout> | undefined
        let stopped: Promise<boolean> | undefined
        // A labelled callback hold AFTER the native lock query settled. This does
        // not claim new prune-lock correctness or cancel an already-issued query.
        adapter.db.execute = async (query) => {
          const result = await execute(query)
          if (
            adapter.db.dialect.sqlToQuery(query).sql.includes('pg_try_advisory_lock') &&
            ++lockCalls === target
          ) {
            entered.resolve()
            await release.promise
          }
          return result
        }
        adapter._close = async () => {
          closeCalls++
          await close()
        }
        try {
          await adapter.start()
          await entered.promise
          stopped = adapter.stop()
          const state = await Promise.race([
            stopped.then(
              () => 'stopped',
              () => 'rejected',
            ),
            new Promise<string>((resolve) => {
              timer = setTimeout(() => resolve('draining'), 100)
            }),
          ])
          expect(state).toBe('draining')
          expect(closeCalls).toBe(0)
          expect(lockCalls).toBe(target)
          release.resolve()
          expect(await stopped).toBe(true)
          expect(closeCalls).toBe(1)
          expect(lockCalls).toBe(target)
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          release.resolve()
          await stopped?.catch(() => undefined)
          adapter.db.execute = execute
          adapter._close = close
          await adapter.stop().catch(() => undefined)
          const driver = adapter.db.$client
          if (driver.close && !driver.closed) await driver.close()
          await driver.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)
    }
  })
}

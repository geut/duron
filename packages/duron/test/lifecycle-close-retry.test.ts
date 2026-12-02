import { describe, expect, it } from 'bun:test'

import { Client } from '../src/client.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

type Row = Record<string, unknown>
type CloseProbe = Adapter & {
  _stop: () => Promise<void>
  _close: () => Promise<void>
  db: {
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
  describe(`Pending close retry with ${factory.name}`, () => {
    it('does not restart database cleanup while owned close is pending, but retries after a before-release failure', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as CloseProbe
      const client = new Client({
        id: 'pending-close',
        database: adapter,
        syncPattern: false,
        // Owned close waits its whole budget: a short one keeps the test fast.
        shutdownTimeout: 300,
        logger: 'silent',
      })
      const cleanup = adapter._stop.bind(adapter)
      const close = adapter._close.bind(adapter)
      const cleanupFailure = new Error('injected first cleanup failure')
      const closeFailure = new Error('injected close failure before native release')
      const release = Promise.withResolvers<void>()
      const driver = adapter.db.$client
      const nativeCount = async () => {
        const statement =
          "SELECT count(*)::int AS count FROM duron.clients WHERE client_id = 'pending-close'"
        const rows = driver.query
          ? (await driver.query(statement)).rows
          : await driver.unsafe!(statement)
        return rows[0]?.['count']
      }
      let cleanupCalls = 0
      let closeCalls = 0
      let beforeActualClose: unknown
      let second: Promise<unknown> | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      adapter._stop = async () => {
        if (++cleanupCalls === 1) throw cleanupFailure
        await cleanup()
      }
      adapter._close = async () => {
        if (++closeCalls === 1) {
          await release.promise
          throw closeFailure
        }
        beforeActualClose = await nativeCount()
        await close()
      }
      try {
        await client.start()
        const first = await client.stop().catch((error: unknown) => error)
        expect(first).toBeInstanceOf(AggregateError)
        expect((first as AggregateError).errors).toContain(cleanupFailure)
        expect(
          (first as AggregateError).errors.some((error) =>
            String(error).includes('owned close exceeded'),
          ),
        ).toBe(true)
        second = client.stop().catch((error: unknown) => error)
        const state = await Promise.race([
          second.then(() => 'settled'),
          new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve('pending'), 100)
          }),
        ])
        expect(state).toBe('pending')
        // The labelled close hold has not released the engine. No cleanup SQL may
        // restart merely because another stop entered its database-cleanup phase.
        expect(await nativeCount()).toBe(1)
        expect(cleanupCalls).toBe(1)
        expect(closeCalls).toBe(1)
        release.resolve()
        const retryFailure = await second
        expect(retryFailure).toBeInstanceOf(AggregateError)
        expect((retryFailure as AggregateError).errors).toEqual([cleanupFailure, closeFailure])
        expect(await client.stop()).toBe(true)
        expect(cleanupCalls).toBe(2)
        expect(closeCalls).toBe(2)
        expect(beforeActualClose).toBe(0)
        expect(await client.start()).toBe(false)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        release.resolve()
        await second?.catch(() => undefined)
        adapter._stop = cleanup
        adapter._close = close
        await client.stop().catch(() => undefined)
        if (driver.close && !driver.closed) await driver.close()
        await driver.end?.({ timeout: 5 })
        await instance.deleteDb()
      }
    }, 30_000)
  })
}

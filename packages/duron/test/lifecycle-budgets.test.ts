import { describe, expect, it } from 'bun:test'

import postgres from 'postgres'

import type { GetJobsOptions, GetJobsResult } from '../src/adapters/adapter.js'
import { Client } from '../src/client.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

type BudgetProbe = Adapter & {
  _start: () => Promise<void>
  _stop: () => Promise<void>
  _close: () => Promise<void>
  _getJobs: (options: GetJobsOptions) => Promise<GetJobsResult>
  _listen: (
    event: string,
    callback: (payload: string) => void,
  ) => Promise<{
    unlisten: () => void | Promise<void>
  }>
  db: {
    $client: {
      closed?: boolean
      close?: () => Promise<void>
      end?: (options: { timeout: number }) => Promise<void>
    }
  }
}

const BUDGET = 300

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Shared lifecycle budgets with ${factory.name}`, () => {
    it('shares four phase-wide budgets across Client and Adapter and reserves every later phase', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as BudgetProbe
      const client = new Client({
        id: 'four-budgets',
        database: adapter,
        syncPattern: false,
        // Each of the four phases waits its whole budget: a short one keeps the test fast.
        shutdownTimeout: BUDGET,
        logger: 'silent',
      })
      const observer =
        factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
      const startupEntered = Promise.withResolvers<void>()
      const ordinaryEntered = Promise.withResolvers<void>()
      const startupRelease = Promise.withResolvers<void>()
      const ordinaryRelease = Promise.withResolvers<void>()
      const cleanupRelease = Promise.withResolvers<void>()
      const closeRelease = Promise.withResolvers<void>()
      const start = adapter._start.bind(adapter)
      const stop = adapter._stop.bind(adapter)
      const close = adapter._close.bind(adapter)
      const getJobs = adapter._getJobs.bind(adapter)
      const listen = adapter._listen.bind(adapter)
      let starts = 0
      let cleanups = 0
      let closes = 0
      let unlistens = 0
      let firstListener = true
      let timer: ReturnType<typeof setTimeout> | undefined
      let operation: Promise<GetJobsResult> | undefined
      adapter._start = async () => {
        starts++
        await start()
        startupEntered.resolve()
        await startupRelease.promise
      }
      adapter._getJobs = async (options) => {
        const result = await getJobs(options)
        ordinaryEntered.resolve()
        await ordinaryRelease.promise
        return result
      }
      adapter._listen = async (event, callback) => {
        const handle = await listen(event, callback)
        const held = firstListener
        firstListener = false
        return {
          unlisten: async () => {
            unlistens++
            await handle.unlisten()
            if (held) await cleanupRelease.promise
          },
        }
      }
      adapter._stop = async () => {
        cleanups++
        await stop()
      }
      adapter._close = async () => {
        closes++
        await close()
        await closeRelease.promise
      }
      const started = client.start()
      void started.catch(() => undefined)
      try {
        await startupEntered.promise
        operation = adapter.getJobs({})
        await ordinaryEntered.promise
        const first = client.stop().catch((error: unknown) => error)
        const concurrent = client.stop().catch((error: unknown) => error)
        const nested = adapter.stop().catch((error: unknown) => error)
        const result = await Promise.race([
          first,
          new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve('observer deadline'), 4 * BUDGET + 3_000)
          }),
        ])
        // An observation threshold in this controlled test, not a wall-clock SLA.
        expect(result).toBeInstanceOf(AggregateError)
        expect(await concurrent).toBe(result)
        expect(await nested).toBe(result)
        const failures = (result as AggregateError).errors
        for (const phase of [
          'startup settlement',
          'admitted-work drain',
          'database cleanup',
          'owned close',
        ]) {
          expect(
            failures.some((error) =>
              String(error).includes(`${phase} exceeded the shutdown timeout (${BUDGET} ms)`),
            ),
          ).toBe(true)
        }
        const withheld = failures.find((error) =>
          String(error).includes('Liveness release withheld'),
        )
        expect(withheld).toBeInstanceOf(Error)
        expect(starts).toBe(1)
        expect(cleanups).toBe(1)
        expect(unlistens).toBe(2)
        expect(closes).toBe(1)
        if (observer) {
          const sessions = await observer`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
          `
          expect(sessions[0]!['count']).toBe(0)
        } else expect(adapter.db.$client.closed).toBe(true)

        startupRelease.resolve()
        ordinaryRelease.resolve()
        cleanupRelease.resolve()
        closeRelease.resolve()
        await expect(started).rejects.toBe(result)
        await operation
        // Late positive completion does not repair a deliberately withheld row release
        // after SQL has closed, and does not repeat successful resource work.
        await expect(client.stop()).rejects.toBe(withheld)
        expect(cleanups).toBe(1)
        expect(unlistens).toBe(2)
        expect(closes).toBe(1)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        startupRelease.resolve()
        ordinaryRelease.resolve()
        cleanupRelease.resolve()
        closeRelease.resolve()
        await started.catch(() => undefined)
        await operation?.catch(() => undefined)
        await client.stop().catch(() => undefined)
        const driver = adapter.db.$client
        if (driver.close && !driver.closed) await driver.close()
        await driver.end?.({ timeout: 5 })
        await observer?.end({ timeout: 5 })
        await instance.deleteDb()
      }
    }, 15_000)
  })
}

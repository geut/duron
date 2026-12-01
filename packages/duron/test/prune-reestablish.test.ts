import { expect, it } from 'bun:test'

import pino from 'pino'
import postgres from 'postgres'

import type { PruneArchiveOptions } from '../src/adapters/adapter.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { lifecycleFor } from '../src/lifecycle.js'

import { getPostgresConnection } from './docker.js'

// A lost coordination session (server restart, idle_session_timeout, pg_terminate_backend)
// retires the scheduler only until the old session is confirmed closed: a later tick builds
// a new lock session and pruning continues. Key 42 keeps one owner: the server released the
// old session's lock when it ended, and no pass overlaps the re-establishment.

async function eventually(check: () => Promise<void>, timeout = 10_000): Promise<void> {
  const deadline = performance.now() + timeout
  for (;;) {
    try {
      await check()
      return
    } catch (error) {
      if (performance.now() >= deadline) throw error
      await Bun.sleep(20)
    }
  }
}

if (process.env['POSTGRES_TEST'] === 'true') {
  it('re-establishes scheduled pruning on a new lock session after the old one was lost', async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    let hooks = 0
    class CountingPrune extends PostgresAdapter {
      protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
        hooks++
        return super._pruneArchive(options)
      }
    }
    const application = `reestablish-${crypto.randomUUID()}`
    const url = new URL(CONNECTION_URL)
    const adapter = new CountingPrune({
      connection: {
        host: url.hostname,
        port: Number(url.port),
        database: url.pathname.slice(1),
        user: url.username,
        password: url.password,
        connection: { application_name: application },
      },
      pruneArchive: { olderThan: new Date('2099-01-01'), intervalMs: 50 },
    })
    adapter.setId(application)
    const entries: Array<{ level: string; msg: string }> = []
    const logger = pino({ level: 'silent' })
    for (const level of ['error', 'warn', 'info'] as const) {
      logger[level] = ((value: unknown, message?: string) => {
        entries.push({
          level,
          msg: message ?? (value instanceof Error ? value.message : String(value)),
        })
      }) as never
    }
    adapter.setLogger(logger)
    const observer = postgres(CONNECTION_URL, { max: 1 })
    // The lock session is the backend whose last statement used advisory key 42.
    const lockSessions = () => observer<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = ${application}
        AND query LIKE '%advisory%lock(42)%'
    `
    try {
      expect(await adapter.start()).toBe(true)
      let lost = 0
      await eventually(async () => {
        const sessions = await lockSessions()
        expect(sessions).toHaveLength(1)
        lost = sessions[0]!.pid
      })
      await eventually(async () => expect(hooks).toBeGreaterThan(0))
      await observer`SELECT pg_terminate_backend(${lost})`
      // A benign loss of an established session is a warning, not an error.
      await eventually(async () =>
        expect(entries.some((entry) => entry.level === 'warn' && /lost/.test(entry.msg))).toBe(
          true,
        ),
      )
      const hooksAtLoss = hooks
      // A new lock session (another backend) serves later passes.
      await eventually(async () => {
        const sessions = await lockSessions()
        expect(sessions).toHaveLength(1)
        expect(sessions[0]!.pid).not.toBe(lost)
        expect(hooks).toBeGreaterThan(hooksAtLoss)
      })
      expect(entries.some((entry) => /re-established/.test(entry.msg))).toBe(true)

      // Repeated losses (an idle timeout shorter than the interval) must not accumulate the
      // replaced locks: their lifecycle obligations, clients and coordination errors.
      const internals = adapter as unknown as {
        pruneLock?: { client: { stats?: { connections: number; opening: number } } }
        pruneCoordinationErrors: unknown[]
      }
      const obligations = lifecycleFor(adapter).obligationCount
      const replaced: Array<{ stats?: { connections: number; opening: number } }> = []
      let current = (await lockSessions())[0]!.pid
      for (let loss = 0; loss < 4; loss++) {
        replaced.push(internals.pruneLock!.client)
        const hooksBefore = hooks
        await observer`SELECT pg_terminate_backend(${current})`
        await eventually(async () => {
          const sessions = await lockSessions()
          expect(sessions).toHaveLength(1)
          expect(sessions[0]!.pid).not.toBe(current)
          expect(hooks).toBeGreaterThan(hooksBefore)
          current = sessions[0]!.pid
        })
        expect(lifecycleFor(adapter).obligationCount).toBe(obligations)
        expect(internals.pruneCoordinationErrors.length).toBeLessThanOrEqual(1)
      }
      // Every replaced client was ended: no open or opening connection remains.
      for (const client of replaced) {
        expect(client.stats).toEqual(expect.objectContaining({ connections: 0, opening: 0 }))
      }
      expect(entries.filter((entry) => entry.level === 'error')).toEqual([])
      expect(await adapter.stop()).toBe(true)
    } finally {
      await adapter.stop().catch(() => undefined)
      await observer.end({ timeout: 5 })
      await deleteDb()
    }
  }, 30_000)

  it('retries a replacement lock whose bootstrap fails on later ticks with a growing backoff', async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    let hooks = 0
    class CountingPrune extends PostgresAdapter {
      protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
        hooks++
        return super._pruneArchive(options)
      }
    }
    const application = `replacement-retry-${crypto.randomUUID()}`
    const url = new URL(CONNECTION_URL)
    const connection = {
      host: url.hostname,
      port: Number(url.port),
      database: url.pathname.slice(1),
      user: url.username,
      password: url.password,
      connection: { application_name: application },
    }
    const adapter = new CountingPrune({
      connection,
      pruneArchive: { olderThan: new Date('2099-01-01'), intervalMs: 50 },
    })
    adapter.setId(application)
    const entries: Array<{ level: string; msg: string; at: number }> = []
    const logger = pino({ level: 'silent' })
    for (const level of ['error', 'warn', 'info'] as const) {
      logger[level] = ((value: unknown, message?: string) => {
        entries.push({
          level,
          msg: message ?? (value instanceof Error ? value.message : String(value)),
          at: performance.now(),
        })
      }) as never
    }
    adapter.setLogger(logger)
    const observer = postgres(CONNECTION_URL, { max: 1 })
    const lockSessions = () => observer<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = ${application}
        AND query LIKE '%advisory%lock(42)%'
    `
    try {
      expect(await adapter.start()).toBe(true)
      let lost = 0
      await eventually(async () => {
        const sessions = await lockSessions()
        expect(sessions).toHaveLength(1)
        lost = sessions[0]!.pid
      })
      // Replacement lock clients fail to authenticate (as during a failover window). The
      // query pool was created at start and keeps its own copy of the options.
      connection.password = 'deliberately-invalid-replacement-password'
      await observer`SELECT pg_terminate_backend(${lost})`
      const retries = () => entries.filter((entry) => /replacement .* retrying/.test(entry.msg))
      await eventually(async () => expect(retries().length).toBeGreaterThanOrEqual(3))
      // The backoff grows between failed replacement attempts.
      const [first, second, third] = retries()
      expect(third!.at - second!.at).toBeGreaterThan(second!.at - first!.at)
      const obligations = lifecycleFor(adapter).obligationCount
      // The server is reachable again: a later attempt establishes a new session.
      connection.password = url.password
      const hooksBefore = hooks
      await eventually(async () => {
        const sessions = await lockSessions()
        expect(sessions).toHaveLength(1)
        expect(sessions[0]!.pid).not.toBe(lost)
        expect(hooks).toBeGreaterThan(hooksBefore)
      }, 20_000)
      expect(lifecycleFor(adapter).obligationCount).toBeLessThanOrEqual(obligations)
      expect(await adapter.stop()).toBe(true)
    } finally {
      await adapter.stop().catch(() => undefined)
      await observer.end({ timeout: 5 })
      await deleteDb()
    }
  }, 40_000)
}

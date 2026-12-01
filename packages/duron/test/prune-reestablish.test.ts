import { expect, it } from 'bun:test'

import pino from 'pino'
import postgres from 'postgres'

import type { PruneArchiveOptions } from '../src/adapters/adapter.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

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
      await eventually(async () =>
        expect(entries.some((entry) => entry.level === 'error')).toBe(true),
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
      expect(await adapter.stop()).toBe(true)
    } finally {
      await adapter.stop().catch(() => undefined)
      await observer.end({ timeout: 5 })
      await deleteDb()
    }
  }, 30_000)
}

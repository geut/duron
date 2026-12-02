import { expect, it } from 'bun:test'

import pino from 'pino'
import postgres, { type ReservedSql, type Sql } from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { getPostgresConnection } from './docker.js'
import { PruneRelay } from './prune-relay.js'

// postgres 4.2 types reserve() as a cancellable Leasing. These stubs return a plain
// Promise, which is enough because PostgresPruneLock only awaits the reservation.
type ReserveStub = { reserve: () => Promise<ReservedSql> }

async function eventually(check: () => Promise<void>, timeout = 8_000): Promise<void> {
  const deadline = performance.now() + timeout
  for (;;) {
    try {
      await check()
      return
    } catch (error) {
      if (performance.now() >= deadline) throw error
      await Bun.sleep(10)
    }
  }
}

if (process.env['POSTGRES_TEST'] === 'true') {
  for (const phase of [
    'idle',
    'acquire reply',
    'unlock reply',
    'unlock reply after prune error',
  ] as const) {
    it(`post-boundary ${phase} loss never reconnects or returns the reservation`, async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const relay = new PruneRelay()
      const pruneFailure = new Error('injected original prune failure before lost unlock reply')
      const reports: unknown[] = []
      const statements: string[] = []
      let installed = false
      let hooks = 0
      let reserves = 0
      let returns = 0
      let closed = false
      let lost = false
      class TransportPrune extends PostgresAdapter {
        protected override _acquirePruneLock(): Promise<boolean> {
          const work = super._acquirePruneLock()
          if (!installed) {
            installed = true
            const { client } = (this as unknown as { pruneLock: { client: Sql } }).pruneLock
            client.options.host[0] = '127.0.0.1'
            client.options.port[0] = relay.port
            client.options.debug = (_, query) => {
              statements.push(query)
              if (
                (phase === 'acquire reply' && query.includes('pg_try_advisory_lock')) ||
                (phase.startsWith('unlock reply') && query.includes('pg_advisory_unlock'))
              )
                relay.hold = () => true
            }
            const reserve = client.reserve.bind(client)
            ;(client as ReserveStub).reserve = async () => {
              reserves++
              const session = await reserve()
              const release = session.release.bind(session)
              session.release = () => {
                returns++
                release()
              }
              return session
            }
            const end = client.end.bind(client)
            client.end = async (options) => {
              await end(options)
              closed = true
            }
          }
          return work
        }
        protected override _retirePruning(error: unknown): void {
          lost = true
          super._retirePruning(error)
        }
        protected override async _pruneArchive(): Promise<number> {
          hooks++
          if (phase === 'unlock reply after prune error') throw pruneFailure
          return 0
        }
      }
      const url = new URL(CONNECTION_URL)
      const adapter = new TransportPrune({
        connection: {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: url.username,
          password: url.password,
          max: 1,
        },
        pruneArchive: { olderThan: '1d', intervalMs: 60_000 },
      })
      adapter.setId(`transport-${phase}`)
      const logger = pino({ level: 'silent' })
      logger.error = (error: unknown) => {
        reports.push(error)
      }
      // The loss of an established session without a prune error is a benign warning.
      logger.warn = ((fields: { err?: unknown }) => {
        reports.push(fields?.err ?? fields)
      }) as never
      adapter.setLogger(logger)
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => {
          expect(relay.connections).toHaveLength(1)
          expect(relay.connections[0]!.pid).toBeGreaterThan(0)
          if (phase === 'idle') expect(hooks).toBe(1)
          else expect(relay.held.some(({ frame }) => frame[0] === 90)).toBe(true)
        })
        const pid = relay.connections[0]!.pid!
        // Independent server evidence: the acquire/unlock executed despite its
        // withheld reply. Idle loss occurs after the successful true unlock.
        await eventually(async () => {
          const locks = await observer`
            SELECT pid FROM pg_locks WHERE pid = ${pid} AND locktype = 'advisory'
              AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('duron:prune:duron', 0) AND objsubid = 1 AND granted
          `
          expect(locks).toHaveLength(phase === 'acquire reply' ? 1 : 0)
          expect(
            await observer`
            SELECT pid FROM pg_stat_activity WHERE datname = current_database()
              AND pid = ${pid} AND state = 'idle'
          `,
          ).toHaveLength(1)
        })
        relay.cut(relay.connections[0]!)
        await eventually(async () => expect(lost).toBe(true))
        await eventually(async () => expect(closed).toBe(true))
        await eventually(async () => expect(reports.length).toBeGreaterThan(0))
        const errors = reports.flatMap((error) =>
          error instanceof AggregateError ? error.errors : [error],
        )
        if (phase !== 'idle')
          expect(
            errors.some((error) => (error as { code?: string }).code === 'CONNECTION_CLOSED'),
          ).toBe(true)
        if (phase === 'unlock reply after prune error') expect(errors[0]).toBe(pruneFailure)
        expect(hooks).toBe(phase === 'acquire reply' ? 0 : 1)
        const stats = await adapter.getArchiveStats()
        if (phase === 'acquire reply' || phase === 'unlock reply after prune error')
          expect(stats.lastPrunedAt).toBeNull()
        else expect(stats.lastPrunedAt).toBeInstanceOf(Date)
        const issued = statements.length
        await Bun.sleep(250)
        expect(statements).toHaveLength(issued)
        expect(relay.connections).toHaveLength(1)
        expect(reserves).toBe(1)
        expect(returns).toBe(0)
        expect(relay.sockets).toBe(0)
        // Same single observation; identity columns make an unexpected count self-attributing.
        const sessions = await observer`
          SELECT pid, backend_type, application_name, backend_start, state
          FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `
        expect(sessions, JSON.stringify({ phase, cutPid: pid, sessions })).toHaveLength(2)
        const stopBegan = new Date()
        expect(await adapter.stop()).toBe(true)
        expect(returns).toBe(0)
        // Client backends only: background workers of this database (autovacuum) also appear
        // in pg_stat_activity with its datname. Identity columns make a failure self-attributing.
        const remaining = await observer`
          SELECT pid, backend_type, application_name, backend_start, state
          FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `
        expect(
          remaining,
          JSON.stringify({ phase, cutPid: pid, stopBegan, before: sessions, remaining }),
        ).toHaveLength(0)
        expect(relay.connections).toHaveLength(1)
        expect(relay.errors).toEqual([])
      } finally {
        relay.flush()
        await adapter.stop().catch(() => undefined)
        await relay.close()
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)
  }
}

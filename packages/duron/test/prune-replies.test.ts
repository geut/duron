import { expect, it } from 'bun:test'

import pino from 'pino'
import postgres, { type ReservedSql, type Sql } from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { getPostgresConnection } from './docker.js'

// postgres 4.2 types reserve() as a cancellable Leasing. These stubs return a plain
// Promise, which is enough because PostgresPruneLock only awaits the reservation.
type ReserveStub = { reserve: () => Promise<ReservedSql> }

async function eventually(check: () => Promise<void>): Promise<void> {
  const deadline = performance.now() + 8_000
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
  for (const phase of ['acquired', 'released'] as const) {
    it(`malformed ${phase} reply closes the real PostgreSQL session without returning it as reusable`, async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const observer = postgres(CONNECTION_URL, { max: 1 })
      const reports: unknown[] = []
      let installed = false
      let returns = 0
      let hooks = 0
      let nativeLocks = -1
      let endSettled = false
      class MalformedPrune extends PostgresAdapter {
        protected override _acquirePruneLock(): Promise<boolean> {
          const work = super._acquirePruneLock()
          if (!installed) {
            installed = true
            const { client } = (this as unknown as { pruneLock: { client: Sql } }).pruneLock
            const reserve = client.reserve.bind(client)
            ;(client as ReserveStub).reserve = async () => {
              const session = await reserve()
              const release = session.release.bind(session)
              session.release = () => {
                returns++
                release()
              }
              return new Proxy(session, {
                apply(target, receiver, args) {
                  return Reflect.apply(target, receiver, args).then(
                    async (rows: { pid: number; acquired?: boolean; released?: boolean }[]) => {
                      if (!(phase in (rows[0] ?? {}))) return rows
                      const locks = await observer`
                      SELECT pid FROM pg_locks WHERE pid = ${rows[0]!.pid} AND locktype = 'advisory'
                        AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('duron:prune:duron', 0) AND objsubid = 1 AND granted
                    `
                      nativeLocks = locks.length
                      // Only the observed result is corrupted after native SQL and
                      // an independent lock observation. Not a driver-origin claim.
                      return [{ ...rows[0], [phase]: 'unknown' }]
                    },
                  )
                },
              })
            }
            const end = client.end.bind(client)
            client.end = async (options) => {
              await end(options)
              endSettled = true
            }
          }
          return work
        }
        protected override async _pruneArchive(): Promise<number> {
          hooks++
          return 0
        }
      }
      const url = new URL(CONNECTION_URL)
      const adapter = new MalformedPrune({
        connection: {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: url.username,
          password: url.password,
          max: 1,
        },
        pruneArchive: { olderThan: '1d', intervalMs: 20 },
      })
      adapter.setId(`malformed-${phase}`)
      const logger = pino({ level: 'silent' })
      logger.error = (error: unknown) => {
        reports.push(error)
      }
      adapter.setLogger(logger)
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(reports).toHaveLength(1))
        const errors: Error[] =
          reports[0] instanceof AggregateError ? reports[0].errors : (reports as Error[])
        expect(errors[0]?.message).toBe(
          phase === 'acquired'
            ? 'Malformed scheduled prune acquisition or changed backend'
            : 'False or malformed scheduled prune unlock or changed backend',
        )
        for (const error of errors.slice(1))
          expect(error.message).toBe(
            'Incomplete shutdown: owned close exceeded the shutdown timeout (5000 ms)',
          )
        expect(nativeLocks).toBe(phase === 'acquired' ? 1 : 0)
        await eventually(async () => expect(endSettled).toBe(true))
        expect(hooks).toBe(phase === 'acquired' ? 0 : 1)
        expect(returns).toBe(0)
        const stats = await adapter.getArchiveStats()
        if (phase === 'acquired') expect(stats.lastPrunedAt).toBeNull()
        else expect(stats.lastPrunedAt).toBeInstanceOf(Date)
        expect(
          await observer`
          SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `,
        ).toHaveLength(2)
        await Bun.sleep(100)
        expect(reports).toHaveLength(1)
        expect(hooks).toBe(phase === 'acquired' ? 0 : 1)
        expect(await adapter.stop()).toBe(true)
        expect(returns).toBe(0)
        expect(
          await observer`
          SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `,
        ).toHaveLength(0)
      } finally {
        await adapter.stop().catch(() => undefined)
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)
  }
}

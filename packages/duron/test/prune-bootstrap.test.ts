import { expect, it } from 'bun:test'

import pino from 'pino'
import postgres, { type ReservedSql, type Sql } from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { lifecycleFor } from '../src/lifecycle.js'

import { getPostgresConnection } from './docker.js'
import { PruneRelay } from './prune-relay.js'

/** Shutdown budget of the tests that wait for a phase to time out. */
const BUDGET = 300

// postgres 4.2 types reserve() as a cancellable Leasing. These stubs return a plain
// Promise, which is enough because PostgresPruneLock only awaits the reservation.
type ReserveStub = { reserve: () => Promise<ReservedSql> }

async function eventually(check: () => Promise<void>, timeout = 7_000): Promise<void> {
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
  for (const mode of [
    'stop within drain',
    'stop beyond drain',
    'permitted retry',
    'stop during retry',
  ] as const) {
    it(`bootstrap ${mode} retains one ready reservation or stops without new work`, async () => {
      const late = mode === 'stop beyond drain'
      const retry = mode === 'permitted retry' || mode === 'stop during retry'
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const relay = new PruneRelay()
      relay.hold = (tag, connection) => tag === 'Z' && connection.ready === 1
      let reserves = 0
      let returns = 0
      let reservedPid = 0
      let hooks = 0
      let ends = 0
      let installed = false
      class PendingBootstrap extends PostgresAdapter {
        protected override _acquirePruneLock(): Promise<boolean> {
          const work = super._acquirePruneLock()
          if (!installed) {
            installed = true
            const { client } = (this as unknown as { pruneLock: { client: Sql } }).pruneLock
            client.options.host[0] = '127.0.0.1'
            client.options.port[0] = relay.port
            const reserve = client.reserve.bind(client)
            ;(client as ReserveStub).reserve = async () => {
              reserves++
              const session = await reserve()
              reservedPid = (await session<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!
                .pid
              const release = session.release.bind(session)
              session.release = () => {
                returns++
                release()
              }
              return session
            }
            const end = client.end.bind(client)
            client.end = async (options) => {
              ends++
              await end(options)
            }
          }
          return work
        }
        protected override async _pruneArchive(): Promise<number> {
          hooks++
          return 0
        }
      }
      const adapter = new PendingBootstrap({
        connection: CONNECTION_URL,
        pruneArchive: { olderThan: '1d', intervalMs: 20 },
      })
      adapter.setId(`pending-bootstrap-${mode}`)
      // The phase waits its whole budget: a short one keeps the test fast.
      lifecycleFor(adapter).shutdownTimeout = BUDGET
      const observer = postgres(CONNECTION_URL, { max: 1 })
      let stopped: Promise<PromiseSettledResult<boolean>> | undefined
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(relay.held.length).toBeGreaterThan(0))
        if (retry) {
          const first = relay.connections[0]!
          relay.cut(first)
          await eventually(async () => {
            expect(relay.connections).toHaveLength(2)
            expect(relay.connections[1]!.ready).toBe(1)
            expect(relay.connections[1]!.pid).toBeGreaterThan(0)
          })
          expect(relay.connections[1]!.pid).not.toBe(first.pid)
          expect(reserves).toBe(0)
          expect(hooks).toBe(0)
        }
        if (mode === 'permitted retry') {
          relay.flush()
          await eventually(async () => expect(hooks).toBeGreaterThan(0))
          expect(reservedPid).toBe(relay.connections[1]!.pid!)
        }
        stopped = Promise.allSettled([adapter.stop()]).then((results) => results[0]!)
        if (late) await eventually(async () => expect(ends).toBe(1), 12_000)
        relay.flush()
        const outcome = await stopped
        expect(outcome.status).toBe(late ? 'rejected' : 'fulfilled')
        if (outcome.status === 'rejected') {
          const errors: Error[] =
            outcome.reason instanceof AggregateError ? outcome.reason.errors : [outcome.reason]
          expect(
            errors.some((error) =>
              error.message.includes(
                `admitted-work drain exceeded the shutdown timeout (${BUDGET} ms)`,
              ),
            ),
          ).toBe(true)
        }
        expect(reserves).toBe(mode === 'permitted retry' ? 1 : 0)
        expect(returns).toBe(mode === 'permitted retry' ? 1 : 0)
        if (mode !== 'permitted retry') expect(hooks).toBe(0)
        expect(ends).toBe(1)
        await eventually(async () => {
          expect(
            await observer`
            SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
          `,
          ).toHaveLength(0)
        })
        expect(relay.connections).toHaveLength(retry ? 2 : 1)
        expect(relay.errors).toEqual([])
        if (late) await expect(adapter.stop()).rejects.toThrow('Liveness release withheld')
        else expect(await adapter.stop()).toBe(true)
      } finally {
        relay.flush()
        await stopped
        await adapter.stop().catch(() => undefined)
        await relay.close()
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 30_000)
  }
  it('bootstrap startup stalled past the driver end timeout still settles the owned close', async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    const relay = new PruneRelay()
    // Startup never reaches ready and the held reply is never released.
    relay.hold = (tag, connection) => tag === 'Z' && connection.ready === 1
    let ends = 0
    let endSettled = false
    type PruneLockProbe = { client: Sql; close: () => Promise<void> }
    let lock: PruneLockProbe | undefined
    class StalledBootstrap extends PostgresAdapter {
      protected override _acquirePruneLock(): Promise<boolean> {
        const work = super._acquirePruneLock()
        if (!lock) {
          lock = (this as unknown as { pruneLock: PruneLockProbe }).pruneLock
          const { client } = lock
          client.options.host[0] = '127.0.0.1'
          client.options.port[0] = relay.port
          const end = client.end.bind(client)
          client.end = async (options) => {
            ends++
            try {
              await end(options)
            } finally {
              endSettled = true
            }
          }
        }
        return work
      }
      protected override async _pruneArchive(): Promise<number> {
        return 0
      }
    }
    const adapter = new StalledBootstrap({
      connection: CONNECTION_URL,
      pruneArchive: { olderThan: '1d', intervalMs: 20 },
    })
    adapter.setId('stalled-bootstrap-end-timeout')
    // The phase waits its whole budget: a short one keeps the test fast.
    lifecycleFor(adapter).shutdownTimeout = BUDGET
    const observer = postgres(CONNECTION_URL, { max: 1 })
    let stopped: Promise<PromiseSettledResult<boolean>> | undefined
    try {
      expect(await adapter.start()).toBe(true)
      await eventually(async () => expect(relay.held.length).toBeGreaterThan(0))
      stopped = Promise.allSettled([adapter.stop()]).then((results) => results[0]!)
      // Stop drains and cleans up (one budget each) before the owned close; the driver's end
      // timeout (80% of the budget) then destroys the stalled startup attempt.
      await eventually(async () => expect(endSettled).toBe(true), 25_000)
      expect(ends).toBe(1)
      // postgres.js 4 sends no close notice before ready; the owned close must still settle.
      const settled = await Promise.race([
        lock!.close().then(
          () => 'settled',
          () => 'settled',
        ),
        Bun.sleep(3_000).then(() => 'pending'),
      ])
      expect(settled).toBe('settled')
      const stats = (lock!.client as unknown as { stats: { connections: number; opening: number } })
        .stats
      expect(stats).toMatchObject({ connections: 0, opening: 0 })
      // The drain and cleanup phases wait on the stalled bootstrap and are reported. The owned
      // close ends within its budget: the end timeout destroys the attempt before it expires.
      const outcome = await stopped
      expect(outcome.status).toBe('rejected')
      const reason = (outcome as PromiseRejectedResult).reason
      const errors: Error[] = reason instanceof AggregateError ? reason.errors : [reason]
      expect(errors.map((error) => error.message)).toEqual([
        `Incomplete shutdown: admitted-work drain exceeded the shutdown timeout (${BUDGET} ms)`,
        'Liveness release withheld because admitted work did not drain',
        `Incomplete shutdown: database cleanup exceeded the shutdown timeout (${BUDGET} ms)`,
      ])
      await eventually(async () => {
        expect(
          await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `,
        ).toHaveLength(0)
      })
      expect(relay.errors).toEqual([])
    } finally {
      relay.flush()
      await stopped
      await adapter.stop().catch(() => undefined)
      await relay.close()
      await observer.end({ timeout: 5 })
      await deleteDb()
    }
  }, 50_000)
  for (const failure of [
    'authentication',
    'initial readiness',
    'bootstrap reply',
    'close acknowledgment',
  ] as const) {
    it(`bootstrap ${failure} failure leaves no later lock backend before relay teardown`, async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const relay = new PruneRelay()
      relay.hold = (tag, connection) =>
        (failure === 'initial readiness' || failure === 'close acknowledgment') &&
        tag === 'Z' &&
        connection.ready === 1
      const deliverClose = Promise.withResolvers<void>()
      let closeNotice = false
      let stopping: Promise<boolean> | undefined
      const application = `bootstrap-rejection-${crypto.randomUUID()}`
      let reserves = 0
      let acquisitions = 0
      let closes = 0
      let closeSettled = false
      let hooks = 0
      let instrumented = false
      const reports: unknown[] = []
      class BootstrapProbe extends PostgresAdapter {
        protected override _acquirePruneLock(): Promise<boolean> {
          const work = super._acquirePruneLock()
          if (!instrumented) {
            instrumented = true
            const { client } = (this as unknown as { pruneLock: { client: Sql } }).pruneLock
            // Diagnostic endpoint only. The stock driver's existing connection
            // option arrays are shared with its unopened connection; no queue patch,
            // replacement client, custom socket or production transport is used.
            client.options.host[0] = '127.0.0.1'
            client.options.port[0] = relay.port
            if (failure === 'close acknowledgment') {
              // postgres.js 4 still honours options.onclose at runtime but omits it from
              // ParsedOptions' type.
              const notify = (
                client.options as typeof client.options & { onclose: (id: number) => void }
              ).onclose
              // postgres.js driver option, not an EventTarget event property.
              Object.assign(client.options, {
                onclose: (id: number) => {
                  closeNotice = true
                  void deliverClose.promise.then(() => notify(id))
                },
              })
            }
            if (failure === 'authentication')
              Object.assign(client.options, { pass: 'deliberately-invalid-prune-test-password' })
            client.options.debug = (_, query) => {
              if (
                failure === 'bootstrap reply' &&
                query.includes('SELECT pg_backend_pid() AS pid')
              ) {
                relay.hold = () => true
              }
              if (query.includes('pg_try_advisory_lock')) acquisitions++
            }
            const reserve = client.reserve.bind(client)
            ;(client as ReserveStub).reserve = async () => {
              reserves++
              return reserve()
            }
            const end = client.end.bind(client)
            client.end = async (options) => {
              closes++
              await end(options)
              closeSettled = true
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
      const adapter = new BootstrapProbe({
        connection: {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: url.username,
          password: url.password,
          connection: { application_name: application },
        },
        pruneArchive: { olderThan: '1d', intervalMs: 20 },
      })
      adapter.setId(application)
      const logger = pino({ level: 'silent' })
      logger.error = (error: unknown) => {
        reports.push(error)
      }
      adapter.setLogger(logger)
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        if (failure !== 'authentication') {
          await eventually(async () => {
            expect(relay.connections).toHaveLength(1)
            expect(relay.connections[0]!.pid).toBeGreaterThan(0)
            expect(relay.held.some(({ frame }) => frame[0] === 90)).toBe(true)
          })
          const pid = relay.connections[0]!.pid!
          if (failure === 'initial readiness' || failure === 'close acknowledgment') {
            const killed = await observer<{ terminated: boolean }[]>`
            SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
            WHERE datname = current_database() AND application_name = ${application} AND pid = ${pid}
          `
            expect(killed).toHaveLength(1)
            expect(killed[0]?.terminated).toBe(true)
          } else {
            // The server executed the identity query, but its real reply is held.
            expect(
              await observer`
            SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND application_name = ${application}
              AND pid = ${pid} AND state = 'idle' AND query LIKE '%pg_backend_pid%'
          `,
            ).toHaveLength(1)
            relay.cut(relay.connections[0]!)
          }
        }
        if (failure === 'close acknowledgment') {
          // postgres.js 4 creates no connection, and so sends no close notice, before startup
          // reaches ready. The owned close settles from the driver's zero open/opening stats.
          await eventually(async () => expect(closeSettled).toBe(true))
          expect(closeNotice).toBe(false)
          stopping = adapter.stop()
          expect(await stopping).toBe(true)
        }
        await eventually(async () => expect(reports.length).toBeGreaterThan(0))
        expect(reports).toHaveLength(1)
        const errors = reports[0] instanceof AggregateError ? reports[0].errors : reports
        const expected =
          failure === 'bootstrap reply'
            ? [{ code: 'CONNECTION_CLOSED' }]
            : [{ code: failure === 'authentication' ? '28P01' : '57P01' }]
        // postgres.js 4 closes promptly after real EOF during the identity reply (3.x waited for
        // its five-second end timeout). Exactly one report is still required, and native absence
        // and late settlement are asserted below.
        expect(errors).toMatchObject(expected)
        expect(reserves).toBe(0)
        expect(acquisitions).toBe(0)
        expect(hooks).toBe(0)
        expect(closes).toBe(1)
        await Bun.sleep(250)
        expect(relay.connections).toHaveLength(1)
        expect(relay.sockets).toBe(0)
        expect(
          await observer`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
      `,
        ).toHaveLength(failure === 'close acknowledgment' ? 0 : 2)
        if (failure !== 'close acknowledgment')
          expect((await adapter.getArchiveStats()).jobsCount).toBe(0)
        await eventually(async () => expect(closeSettled).toBe(true))
        expect(await adapter.stop()).toBe(true)
        await eventually(async () => {
          expect(
            await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `,
          ).toHaveLength(0)
        })
        expect(relay.errors).toEqual([])
        // All server absence/no-later-establishment assertions precede relay close.
      } finally {
        deliverClose.resolve()
        relay.flush()
        await stopping?.catch(() => undefined)
        await adapter.stop().catch(() => undefined)
        await relay.close()
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)
  }
}

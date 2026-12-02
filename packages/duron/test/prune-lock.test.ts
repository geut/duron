import { expect, it } from 'bun:test'

import pino from 'pino'
import postgres, { type ReservedSql, type Sql } from 'postgres'

import type { PruneArchiveOptions } from '../src/adapters/adapter.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { PostgresPruneLock } from '../src/adapters/postgres/prune-lock.js'
import { lifecycleFor } from '../src/lifecycle.js'

import { getPostgresConnection } from './docker.js'
import { PruneRelay } from './prune-relay.js'

// ============================================================================
// prune-ownership
// ============================================================================
{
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

  // Approved labeled native-driver fault seam. All tests still call public
  // start/stop and preserve real query/listener/lock clients and physical observers.
  class InstrumentedPrune extends PostgresAdapter {
    instrument: (client: Sql) => void = () => undefined
    #installed = false
    protected override _acquirePruneLock(): Promise<boolean> {
      const work = super._acquirePruneLock()
      if (!this.#installed) {
        this.#installed = true
        const resource = (this as unknown as { pruneLock: { client: Sql } }).pruneLock
        this.instrument(resource.client)
      }
      return work
    }
  }

  if (process.env['POSTGRES_TEST'] === 'true') {
    it('retains an early close rejection when stop precedes held-hook settlement', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const finishHook = Promise.withResolvers<void>()
      const closeFailure = new Error('injected end rejection after native closure before stop')
      const reports: unknown[] = []
      let entered = false
      let rejectedReply = false
      let ends = 0
      class HeldHook extends InstrumentedPrune {
        protected override async _pruneArchive(): Promise<number> {
          entered = true
          await finishHook.promise
          return 0
        }
      }
      const adapter = new HeldHook({
        connection: CONNECTION_URL,
        pruneArchive: { olderThan: '1d', intervalMs: 20 },
      })
      adapter.setId('close-error-across-stop')
      adapter.instrument = (client) => {
        const end = client.end.bind(client)
        client.end = async (options) => {
          ends++
          await end(options)
          rejectedReply = true
          throw closeFailure
        }
      }
      const logger = pino({ level: 'silent' })
      logger.error = (error: unknown) => {
        reports.push(error)
      }
      adapter.setLogger(logger)
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(entered).toBe(true))
        const owners = await observer<{ pid: number }[]>`
        SELECT a.pid FROM pg_stat_activity a JOIN pg_locks l ON a.pid = l.pid
        WHERE a.datname = current_database() AND l.locktype = 'advisory'
          AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('duron:prune:duron', 0) AND l.objsubid = 1 AND l.granted
      `
        expect(owners).toHaveLength(1)
        expect(
          await observer`
        SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND pid = ${owners[0]!.pid}
      `,
        ).toHaveLength(1)
        await eventually(async () => expect(rejectedReply).toBe(true))
        expect(
          await observer`SELECT pid FROM pg_stat_activity WHERE pid = ${owners[0]!.pid}`,
        ).toHaveLength(0)
        expect(reports).toHaveLength(0)
        const stopping = adapter.stop()
        finishHook.resolve()
        expect(await stopping).toBe(true)
        await eventually(async () => expect(reports).toHaveLength(1))
        expect(reports[0]).toBeInstanceOf(AggregateError)
        const errors = (reports[0] as AggregateError).errors
        expect(errors).toHaveLength(2)
        expect(errors[0].message).toBe('Scheduled prune coordination session was lost')
        expect(errors[1]).toBe(closeFailure)
        expect(ends).toBe(1)
        expect(
          await observer`
        SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
      `,
        ).toHaveLength(0)
      } finally {
        finishHook.resolve()
        await adapter.stop().catch(() => undefined)
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)
    it('failed public startup closes its allocated lock backend along with query and listener resources', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const allocated = Promise.withResolvers<void>()
      const failure = new Error('injected startup failure after native reservation')
      let pid = 0
      let ends = 0
      class FailedStartup extends InstrumentedPrune {
        protected override async _start(): Promise<void> {
          await super._start()
          await allocated.promise
          throw failure
        }
      }
      const adapter = new FailedStartup({
        connection: CONNECTION_URL,
        pruneArchive: { olderThan: '1d', intervalMs: 20 },
      })
      adapter.setId('failed-start-owned-lock')
      adapter.instrument = (client) => {
        const reserve = client.reserve.bind(client)
        ;(client as ReserveStub).reserve = async () => {
          const session = await reserve()
          pid = (await session<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid
          allocated.resolve()
          return session
        }
        const end = client.end.bind(client)
        client.end = async (options) => {
          ends++
          await end(options)
        }
      }
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        await expect(adapter.start()).rejects.toBe(failure)
        expect(pid).toBeGreaterThan(0)
        expect(ends).toBe(1)
        await eventually(async () => {
          expect(
            await observer`
          SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `,
          ).toHaveLength(0)
        })
        expect(await adapter.stop()).toBe(true)
        expect(await adapter.start()).toBe(false)
        expect(ends).toBe(1)
      } finally {
        allocated.resolve()
        await adapter.stop().catch(() => undefined)
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)
    it('retains one backend and reservation across false and successful passes without stacking', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const permitNext = Promise.withResolvers<void>()
      const acquisitions: { pid: number; acquired: boolean }[] = []
      const unlocks: { pid: number; released: boolean }[] = []
      let identityPid = 0
      let reserves = 0
      let returns = 0
      let hooks = 0
      let pause = false
      class RepeatedPrune extends InstrumentedPrune {
        protected override async _acquirePruneLock(): Promise<boolean> {
          if (pause) await permitNext.promise
          return super._acquirePruneLock()
        }
        protected override async _pruneArchive(
          options: import('../src/adapters/adapter.js').PruneArchiveOptions,
        ): Promise<number> {
          hooks++
          return super._pruneArchive(options)
        }
        protected override async _releasePruneLock(): Promise<void> {
          await super._releasePruneLock()
          if (unlocks.length === 3) pause = true
        }
      }
      const adapter = new RepeatedPrune({
        connection: CONNECTION_URL,
        pruneArchive: { olderThan: '1d', intervalMs: 30 },
      })
      adapter.setId('retained-session')
      adapter.instrument = (client) => {
        const reserve = client.reserve.bind(client)
        ;(client as ReserveStub).reserve = async () => {
          reserves++
          const session = await reserve()
          const release = session.release.bind(session)
          session.release = () => {
            returns++
            release()
          }
          return new Proxy(session, {
            apply(target, receiver, args) {
              return Reflect.apply(target, receiver, args).then(
                (rows: { pid: number; acquired?: boolean; released?: boolean }[]) => {
                  const row = rows[0]!
                  if (typeof row.acquired === 'boolean')
                    acquisitions.push({ pid: row.pid, acquired: row.acquired })
                  else if (typeof row.released === 'boolean')
                    unlocks.push({ pid: row.pid, released: row.released })
                  else identityPid = row.pid
                  return rows
                },
              )
            },
          })
        }
      }
      const observer = postgres(CONNECTION_URL, { max: 1, onnotice: () => undefined })
      try {
        expect(
          (
            await observer<
              { acquired: boolean }[]
            >`SELECT pg_try_advisory_lock(hashtextextended('duron:prune:duron', 0)) AS acquired`
          )[0]?.acquired,
        ).toBe(true)
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(acquisitions.length).toBeGreaterThanOrEqual(3))
        expect(acquisitions.every((row) => row.acquired === false)).toBe(true)
        expect(unlocks).toHaveLength(0)
        expect(hooks).toBe(0)
        expect(reserves).toBe(1)
        expect(returns).toBe(0)
        expect(
          (
            await observer<
              { released: boolean }[]
            >`SELECT pg_advisory_unlock(hashtextextended('duron:prune:duron', 0)) AS released`
          )[0]?.released,
        ).toBe(true)
        await eventually(async () => expect(pause).toBe(true))
        expect(hooks).toBe(3)
        expect(unlocks).toHaveLength(3)
        expect(unlocks.every((row) => row.released === true && row.pid === identityPid)).toBe(true)
        expect(acquisitions.every((row) => row.pid === identityPid)).toBe(true)
        expect(reserves).toBe(1)
        expect(returns).toBe(0)
        // Pause before another acquisition, not after it: independent acquisition
        // here excludes residual native reentrant stacks on the still-live backend.
        expect(
          (
            await observer<
              { acquired: boolean }[]
            >`SELECT pg_try_advisory_lock(hashtextextended('duron:prune:duron', 0)) AS acquired`
          )[0]?.acquired,
        ).toBe(true)
        expect(
          (
            await observer<
              { released: boolean }[]
            >`SELECT pg_advisory_unlock(hashtextextended('duron:prune:duron', 0)) AS released`
          )[0]?.released,
        ).toBe(true)
        const stopping = adapter.stop()
        permitNext.resolve()
        expect(await stopping).toBe(true)
        expect(returns).toBe(1)
        expect(reserves).toBe(1)
        expect(await adapter.stop()).toBe(true)
        expect(returns).toBe(1)
      } finally {
        permitNext.resolve()
        await adapter.stop().catch(() => undefined)
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)

    it('loss during a stop-held ready reservation never returns it and reports cleanup independently', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const continueReserve = Promise.withResolvers<void>()
      let pid = 0
      let returns = 0
      let hooks = 0
      const application = `reserve-loss-${crypto.randomUUID()}`
      class ReservedLoss extends InstrumentedPrune {
        lost = false
        protected override _retirePruning(error: unknown): void {
          this.lost = true
          super._retirePruning(error)
        }
        protected override async _pruneArchive(): Promise<number> {
          hooks++
          return 0
        }
      }
      const url = new URL(CONNECTION_URL)
      const adapter = new ReservedLoss({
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
      adapter.instrument = (client) => {
        const reserve = client.reserve.bind(client)
        ;(client as ReserveStub).reserve = async () => {
          const session = await reserve()
          const release = session.release.bind(session)
          session.release = () => {
            returns++
            release()
          }
          pid = (await session<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid
          await continueReserve.promise
          return session
        }
      }
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(pid).toBeGreaterThan(0))
        const stopping = adapter.stop()
        expect(
          await observer`
        SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = ${application} AND pid = ${pid}
      `,
        ).toHaveLength(1)
        await eventually(async () => expect(adapter.lost).toBe(true))
        continueReserve.resolve()
        expect(await stopping).toBe(true)
        expect(returns).toBe(0)
        expect(hooks).toBe(0)
        expect(
          await observer`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
      `,
        ).toHaveLength(0)
        expect(await adapter.stop()).toBe(true)
        expect(returns).toBe(0)
      } finally {
        continueReserve.resolve()
        await adapter.stop().catch(() => undefined)
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)

    it('uncertain reserved identity never returns the native reservation as safe', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const reports: unknown[] = []
      let reserveCalls = 0
      let returnCalls = 0
      let identityPid = 0
      let hookCalls = 0
      class IdentityFault extends InstrumentedPrune {
        protected override async _pruneArchive(): Promise<number> {
          hookCalls++
          return 0
        }
      }
      const adapter = new IdentityFault({
        connection: CONNECTION_URL,
        pruneArchive: { olderThan: '1d', intervalMs: 20 },
      })
      adapter.setId('uncertain-reserved-identity')
      adapter.instrument = (client) => {
        const reserve = client.reserve.bind(client)
        ;(client as ReserveStub).reserve = async () => {
          reserveCalls++
          const session = await reserve()
          const release = session.release.bind(session)
          session.release = () => {
            returnCalls++
            release()
          }
          return new Proxy(session, {
            apply(target, receiver, args) {
              // The real reserved identity query executes. Only its observed PID is
              // altered: this is malformed/changed-identity injection, not a claim
              // that the native driver actually replaced a backend here.
              return Reflect.apply(target, receiver, args).then((rows: { pid: number }[]) => {
                identityPid = rows[0]!.pid
                return [{ ...rows[0], pid: identityPid + 1 }]
              })
            },
          })
        }
      }
      const logger = pino({ level: 'silent' })
      logger.error = (error: unknown) => {
        reports.push(error)
      }
      adapter.setLogger(logger)
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(reports.length).toBeGreaterThan(0))
        expect(identityPid).toBeGreaterThan(0)
        expect(hookCalls).toBe(0)
        expect(reserveCalls).toBe(1)
        expect(returnCalls).toBe(0)
        await eventually(async () => {
          const sessions =
            await observer`SELECT pid FROM pg_stat_activity WHERE pid = ${identityPid}`
          expect(sessions).toHaveLength(0)
        })
        expect((await adapter.getArchiveStats()).jobsCount).toBe(0)
        expect(await adapter.stop()).toBe(true)
      } finally {
        await adapter.stop().catch(() => undefined)
        await eventually(async () => {
          const sessions = await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `
          expect(sessions).toHaveLength(0)
        })
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)

    it('stop joins the pending fault close without resetting its deadline or skipping other resources', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const allowEnd = Promise.withResolvers<void>()
      let endStarted = 0
      let endCalls = 0
      let returnCalls = 0
      const reports: unknown[] = []
      class FaultCloseHold extends InstrumentedPrune {
        protected override async _releasePruneLock(): Promise<void> {
          await super._releasePruneLock()
          await super._releasePruneLock()
        }
      }
      const adapter = new FaultCloseHold({
        connection: CONNECTION_URL,
        pruneArchive: { olderThan: '1d', intervalMs: 20 },
      })
      adapter.setId('shared-fault-close-deadline')
      // The early close budget runs out while stop waits: a short one keeps the test fast.
      lifecycleFor(adapter).shutdownTimeout = 1_000
      adapter.instrument = (client) => {
        const reserve = client.reserve.bind(client)
        ;(client as ReserveStub).reserve = async () => {
          const session = await reserve()
          const release = session.release.bind(session)
          session.release = () => {
            returnCalls++
            release()
          }
          return session
        }
        const end = client.end.bind(client)
        client.end = async (options) => {
          endCalls++
          endStarted = performance.now()
          await allowEnd.promise
          await end(options)
        }
      }
      const logger = pino({ level: 'silent' })
      logger.error = (error: unknown) => {
        reports.push(error)
      }
      adapter.setLogger(logger)
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(endStarted).toBeGreaterThan(0))
        await adapter.heartbeat()
        // Stop begins well inside the early close's budget, which it must not restart.
        await Bun.sleep(400)
        const stopping = adapter.stop()
        const duplicate = adapter.stop()
        const outcomes = await Promise.allSettled([stopping, duplicate])
        expect(outcomes[0]?.status).toBe('rejected')
        expect(outcomes[1]?.status).toBe('rejected')
        expect(performance.now() - endStarted).toBeGreaterThanOrEqual(950)
        expect(performance.now() - endStarted).toBeLessThan(1_350)
        expect(endCalls).toBe(1)
        expect(returnCalls).toBe(0)
        const sessions = await observer`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
      `
        expect(sessions).toHaveLength(1)
        expect(await observer`SELECT client_id FROM duron.clients`).toHaveLength(0)
        expect(reports).toHaveLength(1)
        allowEnd.resolve()
        await eventually(async () => {
          const remaining = await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `
          expect(remaining).toHaveLength(0)
        })
        // Native disappearance can precede local onclose/end acknowledgment.
        // Later public stops must join that same operation until it is confirmed.
        await eventually(async () => expect(await adapter.stop()).toBe(true))
        expect(endCalls).toBe(1)
        expect(returnCalls).toBe(0)
      } finally {
        allowEnd.resolve()
        await adapter.stop().catch(() => undefined)
        await eventually(async () => {
          const sessions = await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `
          expect(sessions).toHaveLength(0)
        })
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 25_000)

    it('pending return acknowledgment cannot consume the independent owned-close opportunity', async () => {
      const ACK_BUDGET = 1_000
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const acknowledge = Promise.withResolvers<void>()
      let returnCalls = 0
      let closeCalls = 0
      const adapter = new InstrumentedPrune({
        connection: CONNECTION_URL,
        pruneArchive: { olderThan: '1d', intervalMs: 60_000 },
      })
      adapter.setId('pending-return-ack')
      // Database cleanup waits its whole budget (the acknowledgment never comes), while owned
      // close must still finish inside it: closing the sessions on a loaded database can take
      // a few hundred ms, so this test uses a wider budget than BUDGET.
      lifecycleFor(adapter).shutdownTimeout = ACK_BUDGET
      adapter.instrument = (client) => {
        const end = client.end.bind(client)
        const reserve = client.reserve.bind(client)
        client.end = async (options) => {
          closeCalls++
          await end(options)
        }
        ;(client as ReserveStub).reserve = async () => {
          const session = await reserve()
          const release = session.release.bind(session)
          // Native release is synchronous. This deliberately delays only its JS
          // acknowledgment; it is not a claimed naturally asynchronous driver API.
          session.release = async () => {
            returnCalls++
            release()
            await acknowledge.promise
          }
          return session
        }
      }
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => {
          expect((await adapter.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date)
        })
        await expect(adapter.stop()).rejects.toThrow(
          `database cleanup exceeded the shutdown timeout (${ACK_BUDGET} ms)`,
        )
        expect(returnCalls).toBe(1)
        expect(closeCalls).toBe(1)
        await eventually(async () => {
          const sessions = await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `
          expect(sessions).toHaveLength(0)
        })
        acknowledge.resolve()
        expect(await adapter.stop()).toBe(true)
        expect(returnCalls).toBe(1)
        expect(closeCalls).toBe(1)
      } finally {
        acknowledge.resolve()
        await adapter.stop().catch(() => undefined)
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)

    it('physical lock-client closure discharges a rejected end reply without repeating it', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const failure = new Error('injected after-physical-close reply failure')
      let closeCalls = 0
      const adapter = new InstrumentedPrune({
        connection: CONNECTION_URL,
        pruneArchive: { olderThan: '1d', intervalMs: 60_000 },
      })
      adapter.setId('after-close-failure')
      adapter.instrument = (client) => {
        const end = client.end.bind(client)
        client.end = async (options) => {
          closeCalls++
          await end(options)
          throw failure
        }
      }
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => {
          expect((await adapter.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date)
        })
        await expect(adapter.stop()).rejects.toBe(failure)
        await eventually(async () => {
          const sessions = await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `
          expect(sessions).toHaveLength(0)
        })
        expect(await adapter.stop()).toBe(true)
        expect(closeCalls).toBe(1)
      } finally {
        await adapter.stop().catch(() => undefined)
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)

    it('retries a known before-close fault without repeating an uncertain return or replacing its error', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const returnFailure = new Error('injected before-native-return failure')
      const closeFailure = new Error('injected before-close-method failure')
      let returns = 0
      let ends = 0
      let closeAttempts = 0
      const adapter = new InstrumentedPrune({
        connection: CONNECTION_URL,
        pruneArchive: { olderThan: '1d', intervalMs: 60_000 },
      })
      adapter.setId('independent-return-close-errors')
      adapter.instrument = (client) => {
        const reserve = client.reserve.bind(client)
        ;(client as ReserveStub).reserve = async () => {
          const session = await reserve()
          session.release = () => {
            returns++
            throw returnFailure
          }
          return session
        }
        const end = client.end.bind(client)
        client.end = async (options) => {
          ends++
          await end(options)
        }
      }
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () =>
          expect((await adapter.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date),
        )
        const resource = (adapter as unknown as { pruneLock: { close: () => Promise<void> } })
          .pruneLock
        const close = resource.close.bind(resource)
        resource.close = async () => {
          if (++closeAttempts === 1) throw closeFailure
          await close()
        }
        const first = await adapter.stop().catch((error: unknown) => error)
        expect(first).toBeInstanceOf(AggregateError)
        expect((first as AggregateError).errors).toEqual([returnFailure, closeFailure])
        expect(returns).toBe(1)
        expect(ends).toBe(0)
        expect(
          await observer`
        SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
      `,
        ).toHaveLength(1)
        const second = await adapter.stop().catch((error: unknown) => error)
        const errors = second instanceof AggregateError ? second.errors : [second]
        expect(errors[0]).toBe(returnFailure)
        expect(returns).toBe(1)
        expect(ends).toBe(1)
        await eventually(async () => {
          expect(
            await observer`
          SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `,
          ).toHaveLength(0)
        })
        // Server disappearance can precede the driver's local close callback.
        // Later public stops join that same operation until its positive evidence arrives.
        await eventually(async () => expect(await adapter.stop()).toBe(true))
        expect(closeAttempts).toBe(2)
      } finally {
        await adapter.stop().catch(() => undefined)
        const resource = (adapter as unknown as { pruneLock?: { client: Sql } }).pruneLock
        if (resource) await resource.client.end({ timeout: 5 }).catch(() => undefined)
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 25_000)

    it('a return reply failure still closes all native resources and a later stop uses release evidence', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const failure = new Error('injected after-return reply failure')
      let returnCalls = 0
      let closeCalls = 0
      const adapter = new InstrumentedPrune({
        connection: CONNECTION_URL,
        pruneArchive: { olderThan: '1d', intervalMs: 60_000 },
      })
      adapter.setId('after-return-failure')
      adapter.instrument = (client) => {
        const reserve = client.reserve.bind(client)
        const end = client.end.bind(client)
        client.end = async (options) => {
          closeCalls++
          await end(options)
        }
        ;(client as ReserveStub).reserve = async () => {
          const session = await reserve()
          const release = session.release.bind(session)
          session.release = () => {
            returnCalls++
            release()
            throw failure
          }
          return session
        }
      }
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => {
          expect((await adapter.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date)
        })
        await expect(adapter.stop()).rejects.toBe(failure)
        expect(closeCalls).toBe(1)
        await eventually(async () => {
          const sessions = await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `
          expect(sessions).toHaveLength(0)
        })
        expect(await adapter.stop()).toBe(true)
        expect(returnCalls).toBe(1)
        expect(closeCalls).toBe(1)
      } finally {
        await adapter.stop().catch(() => undefined)
        // Emergency teardown is distinct from public stop evidence above.
        const resource = (adapter as unknown as { pruneLock?: { client: Sql } }).pruneLock
        if (resource) await resource.client.end({ timeout: 5 }).catch(() => undefined)
        await eventually(async () => {
          const sessions = await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `
          expect(sessions).toHaveLength(0)
        })
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)
  }
}

// ============================================================================
// prune-bootstrap
// ============================================================================
{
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
        const stats = (
          lock!.client as unknown as { stats: { connections: number; opening: number } }
        ).stats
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
}

// ============================================================================
// prune-replies
// ============================================================================
{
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
}

// ============================================================================
// prune-reestablish
// ============================================================================
{
  // A lost coordination session (server restart, idle_session_timeout, pg_terminate_backend)
  // retires the scheduler only until the old session is confirmed closed: a later tick builds
  // a new lock session and pruning continues. The prune key keeps one owner: the server released the
  // old session's lock when it ended, and no pass overlaps the re-establishment.
  // A replacement lock that cannot start is retried after a backoff: a connection fault logs a
  // warning, another fault (rejected credentials) an error. A single-owner fault (changed or
  // malformed backend identity) retires the scheduler as on the first lock.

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

  interface Entry {
    level: 'error' | 'warn' | 'info'
    msg: string
    /** Messages and codes of the logged errors, with their nested errors. */
    errors: Array<{ message: string; code?: unknown }>
    at: number
  }

  function loggedErrors(value: unknown): Entry['errors'] {
    const errors: Entry['errors'] = []
    const visit = (error: unknown) => {
      if (!(error instanceof Error)) return
      errors.push({ message: error.message, code: (error as { code?: unknown }).code })
      if (error instanceof AggregateError) error.errors.forEach(visit)
    }
    visit(value)
    visit((value as { err?: unknown } | null)?.err)
    return errors
  }

  type Connection = {
    host: string
    port: number
    database: string
    user: string
    password: string
    connection: Record<string, string>
  }

  async function harness(
    name: string,
    Base: typeof PostgresAdapter = PostgresAdapter,
  ): Promise<{
    adapter: PostgresAdapter
    connection: Connection
    url: URL
    application: string
    entries: Entry[]
    hooks: () => number
    observer: postgres.Sql
    lockSessions: () => Promise<Array<{ pid: number }>>
    /** Starts the adapter and returns the pid of its first lock session. */
    start: () => Promise<number>
    dispose: () => Promise<void>
  }> {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    let hooks = 0
    class CountingPrune extends Base {
      protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
        hooks++
        return super._pruneArchive(options)
      }
    }
    const application = `${name}-${crypto.randomUUID()}`
    const url = new URL(CONNECTION_URL)
    const connection: Connection = {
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
    const entries: Entry[] = []
    const logger = pino({ level: 'silent' })
    for (const level of ['error', 'warn', 'info'] as const) {
      logger[level] = ((value: unknown, message?: string) => {
        entries.push({
          level,
          msg: message ?? (value instanceof Error ? value.message : String(value)),
          errors: loggedErrors(value),
          at: performance.now(),
        })
      }) as never
    }
    adapter.setLogger(logger)
    const observer = postgres(CONNECTION_URL, { max: 1 })
    // The lock session is the backend whose last statement used the scheduled-prune advisory key.
    const lockSessions = () => observer<{ pid: number }[]>`
    SELECT pid FROM pg_stat_activity
    WHERE datname = current_database() AND application_name = ${application}
      AND query LIKE '%advisory%lock(hashtextextended(%'
  `
    return {
      adapter,
      connection,
      url,
      application,
      entries,
      hooks: () => hooks,
      observer,
      lockSessions,
      start: async () => {
        expect(await adapter.start()).toBe(true)
        let pid = 0
        await eventually(async () => {
          const sessions = await lockSessions()
          expect(sessions).toHaveLength(1)
          pid = sessions[0]!.pid
        })
        await eventually(async () => expect(hooks).toBeGreaterThan(0))
        return pid
      },
      dispose: async () => {
        await adapter.stop().catch(() => undefined)
        await observer.end({ timeout: 5 })
        await deleteDb()
      },
    }
  }

  const retries = (entries: Entry[]) =>
    entries.filter((entry) => /replacement .* retrying/.test(entry.msg))

  if (process.env['POSTGRES_TEST'] === 'true') {
    it('re-establishes scheduled pruning on a new lock session after the old one was lost', async () => {
      const h = await harness('reestablish')
      const { adapter, entries, observer, lockSessions } = h
      try {
        const lost = await h.start()
        await observer`SELECT pg_terminate_backend(${lost})`
        // A benign loss of an established session is a warning, not an error.
        await eventually(async () =>
          expect(entries.some((entry) => entry.level === 'warn' && /lost/.test(entry.msg))).toBe(
            true,
          ),
        )
        const hooksAtLoss = h.hooks()
        // A new lock session (another backend) serves later passes.
        await eventually(async () => {
          const sessions = await lockSessions()
          expect(sessions).toHaveLength(1)
          expect(sessions[0]!.pid).not.toBe(lost)
          expect(h.hooks()).toBeGreaterThan(hooksAtLoss)
        })
        expect(entries.some((entry) => /re-established/.test(entry.msg))).toBe(true)

        // Repeated losses (an idle timeout shorter than the interval) must not accumulate the
        // replaced locks: their lifecycle obligations, clients and coordination errors.
        const internals = adapter as unknown as {
          pruneLock?: { client: { stats?: { connections: number; opening: number } } }
          pruneScheduler: { coordinationErrors: unknown[] }
        }
        const obligations = lifecycleFor(adapter).obligationCount
        const replaced: Array<{ stats?: { connections: number; opening: number } }> = []
        let current = (await lockSessions())[0]!.pid
        for (let loss = 0; loss < 4; loss++) {
          replaced.push(internals.pruneLock!.client)
          const hooksBefore = h.hooks()
          await observer`SELECT pg_terminate_backend(${current})`
          await eventually(async () => {
            const sessions = await lockSessions()
            expect(sessions).toHaveLength(1)
            expect(sessions[0]!.pid).not.toBe(current)
            expect(h.hooks()).toBeGreaterThan(hooksBefore)
            current = sessions[0]!.pid
          })
          expect(lifecycleFor(adapter).obligationCount).toBe(obligations)
          expect(internals.pruneScheduler.coordinationErrors.length).toBeLessThanOrEqual(1)
        }
        // Every replaced client was ended: no open or opening connection remains.
        for (const client of replaced) {
          expect(client.stats).toEqual(expect.objectContaining({ connections: 0, opening: 0 }))
        }
        expect(entries.filter((entry) => entry.level === 'error')).toEqual([])
        expect(await adapter.stop()).toBe(true)
      } finally {
        await h.dispose()
      }
    }, 30_000)

    it('retries a replacement lock that cannot connect with a growing backoff, as warnings', async () => {
      const h = await harness('replacement-unreachable')
      const { adapter, connection, url, entries, observer, lockSessions } = h
      try {
        const lost = await h.start()
        // Replacement lock clients cannot connect (as during a failover window). The query pool
        // was created at start and keeps its own copy of the options.
        const closed = Bun.listen({ hostname: url.hostname, port: 0, socket: { data() {} } })
        const refusedPort = closed.port
        closed.stop(true)
        connection.port = refusedPort
        await observer`SELECT pg_terminate_backend(${lost})`
        await eventually(async () => expect(retries(entries).length).toBeGreaterThanOrEqual(3))
        // The backoff grows between failed replacement attempts.
        const [first, second, third] = retries(entries)
        expect(third!.at - second!.at).toBeGreaterThan(second!.at - first!.at)
        // A connection fault is a warning on every attempt, and is not reported as a lost session.
        const refused = entries.filter((entry) =>
          entry.errors.some((error) => error.code === 'ECONNREFUSED'),
        )
        expect(refused.length).toBeGreaterThanOrEqual(3)
        for (const entry of [...refused, ...retries(entries)]) {
          expect(entry.level).toBe('warn')
          expect(entry.msg).not.toMatch(/session lost/)
        }
        const obligations = lifecycleFor(adapter).obligationCount
        // The server is reachable again: a later attempt establishes a new session.
        connection.port = Number(url.port)
        const hooksBefore = h.hooks()
        await eventually(async () => {
          const sessions = await lockSessions()
          expect(sessions).toHaveLength(1)
          expect(sessions[0]!.pid).not.toBe(lost)
          expect(h.hooks()).toBeGreaterThan(hooksBefore)
        }, 20_000)
        expect(lifecycleFor(adapter).obligationCount).toBeLessThanOrEqual(obligations)
        expect(entries.filter((entry) => entry.level === 'error')).toEqual([])
        expect(await adapter.stop()).toBe(true)
      } finally {
        await h.dispose()
      }
    }, 40_000)

    it('retries a replacement lock whose credentials are rejected, logging an error on every attempt', async () => {
      const h = await harness('replacement-auth')
      const { adapter, connection, url, entries, observer, lockSessions } = h
      try {
        const lost = await h.start()
        // Credentials can be rotated back: the attempts continue, but each one is an error.
        connection.password = 'deliberately-invalid-replacement-password'
        await observer`SELECT pg_terminate_backend(${lost})`
        await eventually(async () => expect(retries(entries).length).toBeGreaterThanOrEqual(3))
        const rejected = entries.filter((entry) =>
          entry.errors.some((error) => error.code === '28P01'),
        )
        expect(rejected.length).toBeGreaterThanOrEqual(3)
        for (const entry of [...rejected, ...retries(entries)]) {
          expect(entry.level).toBe('error')
          expect(entry.msg).not.toMatch(/session lost/)
        }
        connection.password = url.password
        const hooksBefore = h.hooks()
        await eventually(async () => {
          const sessions = await lockSessions()
          expect(sessions).toHaveLength(1)
          expect(sessions[0]!.pid).not.toBe(lost)
          expect(h.hooks()).toBeGreaterThan(hooksBefore)
        }, 20_000)
        expect(await adapter.stop()).toBe(true)
      } finally {
        await h.dispose()
      }
    }, 40_000)

    for (const fault of ['malformed bootstrap identity', 'changed backend identity'] as const) {
      it(`retires scheduling when a replacement lock reports a ${fault}`, async () => {
        const h = await harness('replacement-identity')
        const { adapter, connection, entries, observer, lockSessions } = h
        try {
          const lost = await h.start()
          // Fault injection on the server: the replacement session resolves pg_backend_pid() to
          // a function that returns NULL, or another value on each call.
          await observer.unsafe(`
          CREATE SCHEMA prune_inject;
          CREATE SEQUENCE prune_inject.pids;
          CREATE FUNCTION prune_inject.pg_backend_pid() RETURNS integer
            LANGUAGE sql AS $$ SELECT ${
              fault === 'malformed bootstrap identity'
                ? 'NULL::integer'
                : "nextval('prune_inject.pids')::integer"
            } $$;
        `)
          connection.connection = {
            ...connection.connection,
            search_path: 'prune_inject, pg_catalog',
          }
          await observer`SELECT pg_terminate_backend(${lost})`
          const identity = () =>
            entries.filter((entry) =>
              entry.errors.some((error) =>
                (fault === 'malformed bootstrap identity'
                  ? /Malformed scheduled prune bootstrap identity/
                  : /changed backend identity/
                ).test(error.message),
              ),
            )
          await eventually(async () => expect(identity().length).toBe(1))
          expect(identity()[0]!.level).toBe('error')
          // No further attempt, also once the fault is gone: about 20 ticks are skipped.
          connection.connection = { application_name: h.application }
          await Bun.sleep(1_000)
          expect(identity()).toHaveLength(1)
          expect(retries(entries)).toEqual([])
          expect(entries.filter((entry) => /re-established/.test(entry.msg))).toHaveLength(1)
          expect(entries.some((entry) => /skipped: coordination is retired/.test(entry.msg))).toBe(
            true,
          )
          expect(await lockSessions()).toEqual([])
          expect(await adapter.stop()).toBe(true)
        } finally {
          await h.dispose()
        }
      }, 30_000)
    }

    it('retries a replacement lock whose session closes between its bootstrap and its reservation', async () => {
      let injected: PostgresPruneLock | undefined
      let injectedApplication = ''
      let inject = false
      let observer!: postgres.Sql
      /** The injected lock's driver state when the next replacement starts. */
      let atNextAttempt: { connections: number; opening: number } | undefined
      class ReserveWindow extends PostgresAdapter {
        protected override _acquirePruneLock(): Promise<boolean> {
          const self = this as unknown as {
            pruneLock?: PostgresPruneLock
            pruneLockReplaced: boolean
            connection: Connection
            _retirePruning: (error: unknown) => void
          }
          if (self.pruneLock === undefined && self.pruneLockReplaced) {
            if (inject) {
              inject = false
              injectedApplication = `${self.connection.connection['application_name']}-window`
              const lock = new PostgresPruneLock(
                {
                  ...self.connection,
                  connection: { application_name: injectedApplication },
                },
                lifecycleFor(this),
                (error) => self._retirePruning(error),
                true,
              )
              const client = lock.client as postgres.Sql & {
                stats: { connections: number; opening: number }
              }
              const reserve = client.reserve.bind(client)
              // The bootstrap SELECT succeeded. Its session is busy, so reserve() waits; then the
              // session closes. postgres.js opens a new connection for the pending reservation.
              client.reserve = (async () => {
                void client`SELECT pg_sleep(10)`.catch(() => undefined)
                const reservation = reserve()
                await observer`
                SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                WHERE application_name = ${injectedApplication}
              `
                return reservation
              }) as unknown as typeof client.reserve
              self.pruneLock = injected = lock
            } else if (injected && !atNextAttempt) {
              const stats = (
                injected.client as unknown as { stats: { connections: number; opening: number } }
              ).stats
              atNextAttempt = { connections: stats.connections, opening: stats.opening }
            }
          }
          return super._acquirePruneLock()
        }
      }
      const h = await harness('replacement-window', ReserveWindow)
      observer = h.observer
      const { adapter, entries, lockSessions } = h
      try {
        const lost = await h.start()
        inject = true
        await observer`SELECT pg_terminate_backend(${lost})`
        // A later attempt establishes a new session, after the injected one was closed.
        await eventually(async () => {
          expect(atNextAttempt).toBeDefined()
          const sessions = await lockSessions()
          expect(sessions).toHaveLength(1)
          expect(sessions[0]!.pid).not.toBe(lost)
        })
        expect(injected).toBeDefined()
        expect(atNextAttempt).toEqual({ connections: 0, opening: 0 })
        const hooksBefore = h.hooks()
        await eventually(async () => expect(h.hooks()).toBeGreaterThan(hooksBefore))
        // A connection loss in the bootstrap window is retried as a warning.
        expect(entries.filter((entry) => entry.level === 'error')).toEqual([])
        expect(retries(entries).length).toBeGreaterThanOrEqual(1)
        expect(await adapter.stop()).toBe(true)
      } finally {
        await h.dispose()
      }
    }, 30_000)
  }
}

// ============================================================================
// prune-loss
// ============================================================================
{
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
    it('lock loss permits another owner while issued DELETE commits, but blocks its next batch', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const beginPrune = Promise.withResolvers<void>()
      const unlockTable = Promise.withResolvers<void>()
      const tableLocked = Promise.withResolvers<void>()
      let observedLoss = false
      let hookSettled = false
      let hookEntered = false
      const reports: unknown[] = []
      class BlockedDeletePrune extends PostgresAdapter {
        protected override _retirePruning(error: unknown): void {
          observedLoss = true
          super._retirePruning(error)
        }
        protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
          hookEntered = true
          await beginPrune.promise
          try {
            return await super._pruneArchive(options)
          } finally {
            hookSettled = true
          }
        }
      }
      const application = `issued-prune-${crypto.randomUUID()}`
      const url = new URL(CONNECTION_URL)
      const adapter = new BlockedDeletePrune({
        connection: {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: url.username,
          password: url.password,
          max: 1,
          connection: { application_name: application },
        },
        pruneArchive: {
          olderThan: new Date('2099-01-01'),
          batchSize: 1,
          maxBatches: 10,
          intervalMs: 20,
        },
      })
      adapter.setId(application)
      const logger = pino({ level: 'silent' })
      logger.error = (error: unknown) => {
        reports.push(error)
      }
      adapter.setLogger(logger)
      const blocker = postgres(CONNECTION_URL, { max: 1 })
      const observer = postgres(CONNECTION_URL, { max: 1 })
      let blocking: Promise<unknown> | undefined
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(hookEntered).toBe(true))
        for (let i = 0; i < 3; i++) {
          const jobId = await adapter.createJob({
            queue: 'issued-delete',
            groupKey: String(i),
            input: { i },
            timeoutMs: 60_000,
            checksum: String(i),
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          })
          expect(jobId).toBeDefined()
          expect(await adapter.cancelJob({ jobId: jobId! })).toBe(true)
        }
        expect((await adapter.getArchiveStats()).jobsCount).toBe(3)
        blocking = blocker.begin(async (transaction) => {
          await transaction`LOCK TABLE duron.jobs_archive IN ACCESS EXCLUSIVE MODE`
          tableLocked.resolve()
          await unlockTable.promise
        })
        await tableLocked.promise
        beginPrune.resolve()
        let queryPid = 0
        await eventually(async () => {
          const blocked = await observer<{ pid: number }[]>`
          SELECT pid FROM pg_stat_activity WHERE datname = current_database()
            AND application_name = ${application} AND wait_event_type = 'Lock'
            AND query LIKE '%DELETE FROM%jobs_archive%'
        `
          expect(blocked).toHaveLength(1)
          queryPid = blocked[0]!.pid
        })
        const owners = await observer<{ pid: number }[]>`
        SELECT a.pid FROM pg_stat_activity a JOIN pg_locks l ON a.pid = l.pid
        WHERE a.datname = current_database() AND a.application_name = ${application}
          AND l.locktype = 'advisory' AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('duron:prune:duron', 0)
          AND l.objsubid = 1 AND l.granted
      `
        expect(owners).toHaveLength(1)
        expect(owners[0]!.pid).not.toBe(queryPid)
        expect(
          await observer`
        SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = ${application}
          AND pid = ${owners[0]!.pid}
      `,
        ).toHaveLength(1)
        await eventually(async () => expect(observedLoss).toBe(true))
        expect(
          (
            await observer<
              { acquired: boolean }[]
            >`SELECT pg_try_advisory_lock(hashtextextended('duron:prune:duron', 0)) AS acquired`
          )[0]?.acquired,
        ).toBe(true)
        expect(
          await observer`
        SELECT pid FROM pg_stat_activity WHERE pid = ${queryPid} AND wait_event_type = 'Lock'
      `,
        ).toHaveLength(1)
        unlockTable.resolve()
        await blocking
        await eventually(async () => expect(hookSettled).toBe(true))
        await eventually(async () => expect(reports.length).toBeGreaterThan(0))
        // No fencing or cancellation claim: one already-issued batch committed.
        // The remaining two are retained because the next library SQL is gated.
        expect((await adapter.getArchiveStats()).jobsCount).toBe(2)
        expect(await adapter.pruneArchive({ olderThan: new Date('2099-01-01') })).toBe(2)
        expect((await adapter.getArchiveStats()).jobsCount).toBe(0)
        expect(await adapter.stop()).toBe(true)
        await blocker.end({ timeout: 5 })
        await eventually(async () => {
          expect(
            await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `,
          ).toHaveLength(0)
        })
      } finally {
        beginPrune.resolve()
        unlockTable.resolve()
        await blocking?.catch(() => undefined)
        await adapter.stop().catch(() => undefined)
        await blocker.end({ timeout: 5 })
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 25_000)
  }
}

// ============================================================================
// prune-transport
// ============================================================================
{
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
}

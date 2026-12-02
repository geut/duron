import { expect, it } from 'bun:test'

import pino from 'pino'
import postgres, { type ReservedSql, type Sql } from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { lifecycleFor } from '../src/lifecycle.js'

import { getPostgresConnection } from './docker.js'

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
        const sessions = await observer`SELECT pid FROM pg_stat_activity WHERE pid = ${identityPid}`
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
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    const acknowledge = Promise.withResolvers<void>()
    let returnCalls = 0
    let closeCalls = 0
    const adapter = new InstrumentedPrune({
      connection: CONNECTION_URL,
      pruneArchive: { olderThan: '1d', intervalMs: 60_000 },
    })
    adapter.setId('pending-return-ack')
    // The phase waits its whole budget: a short one keeps the test fast.
    lifecycleFor(adapter).shutdownTimeout = BUDGET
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
        `database cleanup exceeded the shutdown timeout (${BUDGET} ms)`,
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

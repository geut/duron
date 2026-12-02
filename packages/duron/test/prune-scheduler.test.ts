import { describe, expect, it } from 'bun:test'

import { sql, type SQL } from 'drizzle-orm'
import pino from 'pino'
import postgres, { type Sql } from 'postgres'

import type { PruneArchiveOptions } from '../src/adapters/adapter.js'
import type { PruneLockReplacement } from '../src/adapters/postgres/base.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { type Adapter, type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'
import { getPostgresConnection } from './docker.js'

// ============================================================================
// prune-scheduler
// ============================================================================
{
  async function eventually(check: () => Promise<void>, timeout = 2_000): Promise<void> {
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
    it('scheduled PostgreSQL ownership leaves the original max-one query pool available', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const release = Promise.withResolvers<void>()
      class HeldPostgresPrune extends PostgresAdapter {
        queryPid = 0
        protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
          const rows = await this.db.$client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
          this.queryPid = rows[0]!.pid
          await release.promise
          return super._pruneArchive(options)
        }
      }
      const url = new URL(CONNECTION_URL)
      const adapter = new HeldPostgresPrune({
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
      adapter.setId('isolated-prune-lock')
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(adapter.queryPid).toBeGreaterThan(0))
        // Native ownership evidence supplements the public start/override path.
        const locks = await observer<{ pid: number }[]>`
        SELECT pid FROM pg_locks
        WHERE locktype = 'advisory' AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('duron:prune:duron', 0) AND objsubid = 1
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND granted
      `
        expect(locks).toHaveLength(1)
        expect(locks[0]!.pid).not.toBe(adapter.queryPid)
        expect((await adapter.getArchiveStats()).jobsCount).toBe(0)
        release.resolve()
        expect(await adapter.stop()).toBe(true)
        await eventually(async () => {
          const sessions = await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `
          expect(sessions).toHaveLength(0)
        })
      } finally {
        release.resolve()
        await adapter.stop()
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)

    it('a real false unlock retires and closes only the isolated lock resource', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const reports: unknown[] = []
      class FalseUnlockPrune extends PostgresAdapter {
        calls = 0
        protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
          this.calls++
          return super._pruneArchive(options)
        }
        protected override async _releasePruneLock(): Promise<void> {
          // Labeled owned-session interference: the first unlock really succeeds,
          // then the ordinary matching unlock receives a native false response.
          await super._releasePruneLock()
          await super._releasePruneLock()
        }
      }
      const adapter = new FalseUnlockPrune({
        connection: CONNECTION_URL,
        pruneArchive: { olderThan: '1d', intervalMs: 20 },
      })
      adapter.setId('false-unlock')
      const logger = pino({ level: 'silent' })
      logger.error = (error: unknown) => {
        reports.push(error)
      }
      adapter.setLogger(logger)
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => {
          expect(adapter.calls).toBe(1)
          const sessions = await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `
          // Query + dedicated listener still live; isolated lock backend is gone.
          expect(sessions).toHaveLength(2)
        }, 7_000)
        await eventually(async () => expect(reports.length).toBeGreaterThan(0))
        expect((await adapter.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date)
        expect(adapter.calls).toBe(1)
        expect(await adapter.stop()).toBe(true)
      } finally {
        // Preserve the primary assertion on an expected-red run; still observe late
        // owned close and clean the independently observed resources.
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

    it('observed owned lock-session loss blocks a held hook continuation but not direct work', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const release = Promise.withResolvers<void>()
      let entered = false
      let settled = false
      let observedLoss = false
      let endSubmitted = false
      let instrumented = false
      const reports: unknown[] = []
      class LostLockPrune extends PostgresAdapter {
        protected override _acquirePruneLock(): Promise<boolean> {
          const work = super._acquirePruneLock()
          if (!instrumented) {
            instrumented = true
            const { client } = (this as unknown as { pruneLock: { client: Sql } }).pruneLock
            const end = client.end.bind(client)
            client.end = async (options) => {
              endSubmitted = true
              await end(options)
            }
          }
          return work
        }
        protected override _retirePruning(error: unknown): void {
          observedLoss = true
          super._retirePruning(error)
        }
        protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
          // Passes of the re-established coordination (after the loss) do not prune, so the
          // direct pruneArchive below finds the job.
          const scheduled = (
            this as unknown as {
              pruneScheduler: { scheduled: { getStore(): boolean | undefined } }
            }
          ).pruneScheduler.scheduled.getStore()
          if (entered && scheduled) return 0
          if (entered) return super._pruneArchive(options)
          entered = true
          await release.promise
          try {
            return await super._pruneArchive(options)
          } finally {
            settled = true
          }
        }
      }
      const url = new URL(CONNECTION_URL)
      const application = `prune-loss-${crypto.randomUUID()}`
      const adapter = new LostLockPrune({
        connection: {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: url.username,
          password: url.password,
          max: 1,
          connection: { application_name: application },
        },
        pruneArchive: { olderThan: new Date('2099-01-01'), intervalMs: 20 },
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
        await eventually(async () => expect(entered).toBe(true))
        const jobId = await adapter.createJob({
          queue: 'loss-retains-unissued-work',
          groupKey: 'loss',
          input: {},
          timeoutMs: 60_000,
          checksum: 'loss',
          concurrencyLimit: 1,
          concurrencyStepLimit: 1,
        })
        expect(jobId).toBeDefined()
        expect(await adapter.cancelJob({ jobId: jobId! })).toBe(true)
        // Exactly owned database + application + advisory-owner PID. Never select
        // arbitrary sessions for this native fault control.
        const owners = await observer<{ pid: number }[]>`
        SELECT a.pid FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
        WHERE a.datname = current_database() AND a.application_name = ${application}
          AND l.locktype = 'advisory' AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('duron:prune:duron', 0)
          AND l.objsubid = 1 AND l.granted
      `
        expect(owners).toHaveLength(1)
        const killed = await observer<{ terminated: boolean }[]>`
        SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = ${application}
          AND pid = ${owners[0]!.pid}
      `
        expect(killed[0]?.terminated).toBe(true)
        // Native server absence and the actual driver loss callback are separate.
        await eventually(async () => {
          const sessions =
            await observer`SELECT pid FROM pg_stat_activity WHERE pid = ${owners[0]!.pid}`
          expect(sessions).toHaveLength(0)
        })
        await eventually(async () => expect(observedLoss).toBe(true))
        // Fault cleanup must start while unrelated override work is still held,
        // not wait indefinitely for the normal query-pool hook to return.
        await eventually(async () => expect(endSubmitted).toBe(true))
        expect(settled).toBe(false)
        release.resolve()
        await eventually(async () => expect(settled).toBe(true))
        await eventually(async () => expect(reports.length).toBeGreaterThan(0))
        expect(await adapter.getJobById(jobId!)).not.toBeNull()
        expect(await adapter.pruneArchive({ olderThan: new Date('2099-01-01') })).toBe(1)
        expect(await adapter.stop()).toBe(true)
      } finally {
        release.resolve()
        await adapter.stop()
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)
  }

  it('PGLite scheduled retention removes archived jobs through the public adapter', async () => {
    const { adapter, deleteDb } = await pgliteFactory.create({
      pruneArchive: { olderThan: new Date('2099-01-01'), intervalMs: 50 },
    })
    adapter.setId('scheduled-retention')
    try {
      expect(await adapter.start()).toBe(true)
      const jobId = await adapter.createJob({
        queue: 'scheduled-retention',
        groupKey: 'retention',
        input: {},
        timeoutMs: 60_000,
        checksum: 'retention',
        concurrencyLimit: 1,
        concurrencyStepLimit: 1,
      })
      expect(jobId).toBeDefined()
      expect(await adapter.cancelJob({ jobId: jobId! })).toBe(true)
      await eventually(async () => {
        expect(await adapter.getJobById(jobId!)).toBeNull()
        expect((await adapter.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date)
      })
      expect(await adapter.stop()).toBe(true)
    } finally {
      await adapter.stop()
      await deleteDb()
    }
  }, 15_000)

  it('keeps prune and unlock errors in order and retires only scheduling', async () => {
    const pruneFailure = new Error('injected prune failure')
    const unlockFailure = new Error('injected unlock failure')
    const reports: unknown[] = []
    class FaultedPrune extends PGLiteAdapter {
      calls = 0
      protected override async _pruneArchive(): Promise<number> {
        this.calls++
        throw pruneFailure
      }
      protected override async _releasePruneLock(): Promise<void> {
        throw unlockFailure
      }
    }
    const adapter = new FaultedPrune({
      connection: ':memory:',
      pruneArchive: { olderThan: '1d', intervalMs: 20 },
    })
    adapter.setId('prune-errors')
    const logger = pino({ level: 'silent' })
    logger.error = (error: unknown) => {
      reports.push(error)
    }
    adapter.setLogger(logger)
    try {
      expect(await adapter.start()).toBe(true)
      await eventually(async () => expect(reports.length).toBeGreaterThan(0))
      expect(reports).toHaveLength(1)
      expect(reports[0]).toBeInstanceOf(AggregateError)
      expect((reports[0] as AggregateError).errors).toEqual([pruneFailure, unlockFailure])
      await Bun.sleep(80)
      expect(adapter.calls).toBe(1)
      expect((await adapter.getArchiveStats()).jobsCount).toBe(0)
      expect(await adapter.stop()).toBe(true)
    } finally {
      await adapter.stop()
    }
  }, 15_000)

  it('scheduled ticks skip a busy override without overlapping its real super call', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    class HeldPruneAdapter extends PGLiteAdapter {
      calls = 0
      protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
        this.calls++
        entered.resolve()
        await release.promise
        return super._pruneArchive(options)
      }
    }
    const adapter = new HeldPruneAdapter({
      connection: ':memory:',
      pruneArchive: { olderThan: '1d', intervalMs: 20 },
    })
    adapter.setId('scheduled-nonoverlap')
    try {
      expect(await adapter.start()).toBe(true)
      await entered.promise
      await Bun.sleep(100)
      expect(adapter.calls).toBe(1)
      const stopping = adapter.stop()
      release.resolve()
      expect(await stopping).toBe(true)
      expect(adapter.calls).toBe(1)
    } finally {
      release.resolve()
      await adapter.stop()
    }
  }, 15_000)
}

// ============================================================================
// prune-cadence
// ============================================================================
{
  async function eventually(check: () => Promise<void>): Promise<void> {
    const deadline = performance.now() + 5_000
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

  type PruneSeam = Adapter & { _pruneArchive: (options: PruneArchiveOptions) => Promise<number> }

  async function archive(adapter: Adapter, key: string): Promise<void> {
    const id = await adapter.createJob({
      queue: 'cadence',
      groupKey: key,
      input: {},
      timeoutMs: 60_000,
      checksum: key,
      concurrencyLimit: 1,
      concurrencyStepLimit: 1,
    })
    expect(id).toBeDefined()
    expect(await adapter.cancelJob({ jobId: id! })).toBe(true)
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    // Serial because this narrowly captures the actual timer callback while public
    // startup installs it. No fake clock and no scheduler replacement is used.
    it.serial(
      `${factory.name} skips busy ticks without catch-up and retries ordinary failure only on a fresh tick`,
      async () => {
        const delay = 1_234_567
        const { adapter, deleteDb } = await factory.create({
          pruneArchive: { olderThan: new Date('2099-01-01'), intervalMs: delay },
        })
        adapter.setId('controlled-cadence')
        const seam = adapter as PruneSeam
        const prune = seam._pruneArchive.bind(adapter)
        const held = Promise.withResolvers<void>()
        const failure = new Error('injected ordinary prune hook failure')
        let calls = 0
        seam._pruneArchive = async (options) => {
          calls++
          if (calls === 1) {
            await held.promise
            throw failure
          }
          return prune(options)
        }
        const errors: unknown[] = []
        const logger = pino({ level: 'silent' })
        logger.error = (error: unknown) => {
          errors.push(error)
        }
        adapter.setLogger(logger)
        let tick: (() => void) | undefined
        const schedule = globalThis.setInterval
        try {
          globalThis.setInterval = ((
            callback: (...args: unknown[]) => void,
            ms?: number,
            ...args: unknown[]
          ) => {
            if (ms === delay) tick = () => callback(...args)
            return schedule(callback, ms, ...args)
          }) as typeof setInterval
          try {
            expect(await adapter.start()).toBe(true)
          } finally {
            globalThis.setInterval = schedule
          }
          expect(tick).toBeDefined()
          await eventually(async () => expect(calls).toBe(1))
          await archive(adapter, 'retained-on-failure')
          for (let index = 0; index < 10; index++) await tick!()
          expect(calls).toBe(1)
          held.resolve()
          await eventually(async () => expect(errors).toEqual([failure]))
          await Bun.sleep(20)
          expect(calls).toBe(1)
          expect((await adapter.getArchiveStats()).lastPrunedAt).toBeNull()
          expect((await adapter.getArchiveStats()).jobsCount).toBe(1)
          await tick!()
          expect(calls).toBe(2)
          expect(errors).toEqual([failure])
          expect((await adapter.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date)
          expect((await adapter.getArchiveStats()).jobsCount).toBe(0)
          expect(await adapter.stop()).toBe(true)
          await tick!()
          expect(calls).toBe(2)
        } finally {
          globalThis.setInterval = schedule
          held.resolve()
          await adapter.stop()
          await deleteDb()
        }
      },
      15_000,
    )

    it(`${factory.name} concurrent direct calls enter real override dispatch independently`, async () => {
      const { adapter, deleteDb } = await factory.create()
      adapter.setId('direct-concurrency')
      const seam = adapter as PruneSeam
      const prune = seam._pruneArchive.bind(adapter)
      const held = Promise.withResolvers<void>()
      let calls = 0
      seam._pruneArchive = async (options) => {
        calls++
        await held.promise
        return prune(options)
      }
      let work: Promise<number>[] = []
      try {
        expect(await adapter.start()).toBe(true)
        for (let index = 0; index < 3; index++) await archive(adapter, String(index))
        const options = { olderThan: new Date('2099-01-01'), batchSize: 1, maxBatches: 1 }
        work = [adapter.pruneArchive(options), adapter.pruneArchive(options)]
        await eventually(async () => expect(calls).toBe(2))
        held.resolve()
        const [first, second] = await Promise.all(work)
        const stats = await adapter.getArchiveStats()
        // Concurrent DELETE snapshots may choose the same candidate. No new
        // direct-call serialization/isolation guarantee is introduced here.
        expect([
          [1, 1, 1],
          [1, 0, 2],
          [0, 1, 2],
        ]).toContainEqual([first!, second!, stats.jobsCount])
        expect(stats.lastPrunedAt).toBeNull()
      } finally {
        held.resolve()
        await Promise.allSettled(work)
        await adapter.stop()
        await deleteDb()
      }
    }, 15_000)

    it(`${factory.name} preserves prune, unlock and isolated-close errors in that order`, async () => {
      const { adapter, deleteDb } = await factory.create({
        pruneArchive: { olderThan: '1d', intervalMs: 20 },
      })
      adapter.setId('triple-prune-errors')
      const seam = adapter as PruneSeam & {
        _releasePruneLock: () => Promise<void>
        _closePruneLock: () => Promise<void>
      }
      const release = seam._releasePruneLock.bind(adapter)
      const pruneError = new Error('injected prune failure')
      const unlockError = new Error('injected after-native-unlock failure')
      const closeError = new Error('injected before-isolated-close failure')
      let calls = 0
      seam._pruneArchive = async () => {
        calls++
        throw pruneError
      }
      seam._releasePruneLock = async () => {
        await release()
        throw unlockError
      }
      seam._closePruneLock = async () => {
        throw closeError
      }
      const reports: unknown[] = []
      const logger = pino({ level: 'silent' })
      logger.error = (error: unknown) => {
        reports.push(error)
      }
      adapter.setLogger(logger)
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(reports).toHaveLength(1))
        expect(reports[0]).toBeInstanceOf(AggregateError)
        expect((reports[0] as AggregateError).errors).toEqual([pruneError, unlockError, closeError])
        expect((await adapter.getArchiveStats()).lastPrunedAt).toBeNull()
        await Bun.sleep(100)
        expect(calls).toBe(1)
        expect(reports).toHaveLength(1)
        // The injected early-close fault does not remove the owned normal-stop
        // obligation. Its confirmed native unlock permits ordinary safe cleanup.
        expect(await adapter.stop()).toBe(true)
      } finally {
        await adapter.stop()
        await deleteDb()
      }
    }, 15_000)
  }
}

// ============================================================================
// prune-backoff
// ============================================================================
{
  // The backoff of a failed replacement lock is computed from the failure time, and a tick that
  // fires slightly before the due time retries: timers drift, and waiting for the following tick
  // would add a whole interval to each delay. Ticks and the clock are driven by the test.

  const interval = 60_000
  const config = { olderThan: new Date('2099-01-01'), intervalMs: interval }

  interface Internals {
    clock: () => number
    running: boolean
    /** The due time of the next replacement attempt, once a tick recorded it (0 before). */
    replaceAt: number
    tick: (config: { olderThan: Date; intervalMs: number }) => Promise<void>
  }

  // The adapter's prune scheduler (internal).
  const schedulerOf = (adapter: object) =>
    (adapter as unknown as { pruneScheduler: Internals }).pruneScheduler

  for (const failure of ['throws', 'resolves false after its retirement'] as const) {
    it(`retries a failed replacement on the tick nearest to its backoff (acquisition ${failure})`, async () => {
      let now = 0
      const attempts: number[] = []
      class FailingReplacement extends PGLiteAdapter {
        protected override async _acquirePruneLock(): Promise<boolean> {
          attempts.push(now)
          // The attempt fails a few milliseconds after its tick.
          now += 5
          const error = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
          if (failure === 'throws') throw error
          // As when the bootstrap session closes while reserve() is pending: the session's
          // close retires the lock, and the acquisition resolves false.
          this._retirePruning(error)
          return false
        }
        protected override _pruneLockReplacement(): PruneLockReplacement {
          return 'unreachable'
        }
      }
      const adapter = new FailingReplacement({
        connection: ':memory:',
        // The real timer does not fire during the test: the test calls each tick.
        pruneArchive: config,
      })
      adapter.setId('prune-backoff')
      adapter.setLogger(pino({ level: 'silent' }))
      const internals = schedulerOf(adapter)
      internals.clock = () => now
      try {
        expect(await adapter.start()).toBe(true)
        // The start pass (tick 0) runs on its own.
        while (internals.running || attempts.length === 0) await Bun.sleep(1)
        const ticks: number[] = []
        for (let tick = 1; tick <= 8; tick++) {
          const before = attempts.length
          // A tick more than half an interval before the due time does not retry. Only once a
          // tick recorded the due time: a probe that recorded it would move it with the tick.
          if (internals.replaceAt !== 0) {
            now = tick * interval - interval / 2 - 10
            await internals.tick(config)
            expect(attempts.length).toBe(before)
          }
          // Each tick fires one millisecond early.
          now = tick * interval - 1
          await internals.tick(config)
          if (attempts.length > before) ticks.push(tick)
        }
        // Backoffs of 1, 2 and 4 intervals from each failure: ticks 1, 3 and 7.
        expect(ticks).toEqual([1, 3, 7])
      } finally {
        await adapter.stop()
      }
    })
  }

  it('reports a replacement that fails during a stop as an error, not as a later retry', async () => {
    let rejectAttempt!: (error: unknown) => void
    let attempts = 0
    class StoppedReplacement extends PGLiteAdapter {
      protected override _acquirePruneLock(): Promise<boolean> {
        attempts++
        if (attempts === 1) {
          return Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))
        }
        // The replacement bootstrap is pending when the stop starts.
        return new Promise<boolean>((_, reject) => {
          rejectAttempt = reject
        })
      }
      protected override _pruneLockReplacement(): PruneLockReplacement {
        return 'unreachable'
      }
    }
    const adapter = new StoppedReplacement({ connection: ':memory:', pruneArchive: config })
    adapter.setId('prune-stop-replacement')
    const entries: Array<{ level: string; msg: string }> = []
    const logger = pino({ level: 'silent' })
    for (const level of ['error', 'warn'] as const) {
      logger[level] = ((_: unknown, message?: string) => {
        entries.push({ level, msg: message ?? '' })
      }) as never
    }
    adapter.setLogger(logger)
    const internals = schedulerOf(adapter)
    let now = 0
    internals.clock = () => now
    expect(await adapter.start()).toBe(true)
    // Read through a function: the replacement bootstrap increments the counter asynchronously.
    const attemptCount = () => attempts
    while (internals.running || attemptCount() === 0) await Bun.sleep(1)
    now = interval
    void internals.tick(config)
    while (attemptCount() < 2) await Bun.sleep(1)
    const stopping = adapter.stop()
    await Bun.sleep(10)
    // The stop ends the replacement client: postgres.js rejects its bootstrap.
    rejectAttempt(
      Object.assign(new Error('write CONNECTION_DESTROYED'), { code: 'CONNECTION_DESTROYED' }),
    )
    await stopping
    const after = entries.slice(entries.findIndex((entry) => /retrying after/.test(entry.msg)) + 1)
    expect(after.filter((entry) => /retries it/.test(entry.msg))).toEqual([])
    expect(after).toContainEqual({ level: 'error', msg: 'Error in prune scheduler' })
  })
}

// ============================================================================
// prune-batches
// ============================================================================
{
  type NativePruneAdapter = Adapter & { db: { execute: (query: SQL) => Promise<unknown> } }

  async function archived(adapter: Adapter, name: string): Promise<string> {
    const id = await adapter.createJob({
      queue: 'prune-batches',
      groupKey: name,
      input: { name },
      timeoutMs: 60_000,
      checksum: name,
      concurrencyLimit: 1,
      concurrencyStepLimit: 1,
    })
    expect(id).toBeDefined()
    expect(await adapter.cancelJob({ jobId: id! })).toBe(true)
    return id!
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    it(`${factory.name} direct prune preserves exact cutoffs, batch bounds, counts and validation`, async () => {
      const { adapter: publicAdapter, deleteDb } = await factory.create()
      const adapter = publicAdapter as NativePruneAdapter
      adapter.setId('prune-cutoffs')
      try {
        expect(await adapter.start()).toBe(true)
        const oldA = await archived(adapter, 'old-a')
        const oldB = await archived(adapter, 'old-b')
        const boundary = await archived(adapter, 'boundary')
        const fresh = await archived(adapter, 'fresh')
        // Native fixture dates, not a clock change or public-only precision claim.
        await adapter.db.execute(
          sql`UPDATE duron.jobs_archive SET finished_at = '1999-01-01' WHERE id IN (${oldA}, ${oldB})`,
        )
        await adapter.db.execute(
          sql`UPDATE duron.jobs_archive SET finished_at = '2020-01-01' WHERE id = ${boundary}`,
        )
        await adapter.db.execute(
          sql`UPDATE duron.jobs_archive SET finished_at = '2099-01-01' WHERE id = ${fresh}`,
        )
        expect(
          await adapter.pruneArchive({
            olderThan: new Date('2020-01-01'),
            batchSize: 1,
            maxBatches: 1,
          }),
        ).toBe(1)
        expect((await adapter.getArchiveStats()).jobsCount).toBe(3)
        expect(
          await adapter.pruneArchive({
            olderThan: new Date('2020-01-01'),
            batchSize: 1,
            maxBatches: 10,
          }),
        ).toBe(1)
        expect((await adapter.getArchiveStats()).jobsCount).toBe(2)
        expect(await adapter.getJobById(oldA)).toBeNull()
        expect(await adapter.getJobById(oldB)).toBeNull()
        expect(await adapter.getJobById(boundary)).not.toBeNull()
        expect(await adapter.getJobById(fresh)).not.toBeNull()
        expect((await adapter.getArchiveStats()).lastPrunedAt).toBeNull()
        await expect(adapter.pruneArchive({ olderThan: 'not-a-duration' })).rejects.toThrow()
        // Existing numeric options are not positive-only: preserve their no-work
        // behavior rather than inventing stricter validation in this coordination fix.
        expect(await adapter.pruneArchive({ olderThan: '1d', batchSize: 0 })).toBe(0)
        expect(await adapter.pruneArchive({ olderThan: '1d', maxBatches: -1 })).toBe(0)
        await expect(adapter.pruneArchive({ olderThan: '1d', batchSize: NaN })).rejects.toThrow()
        expect((await adapter.getArchiveStats()).jobsCount).toBe(2)
      } finally {
        await adapter.stop()
        await deleteDb()
      }
    }, 20_000)

    it(`${factory.name} a real later-batch failure preserves the earlier committed DELETE`, async () => {
      const { adapter: publicAdapter, deleteDb } = await factory.create()
      const adapter = publicAdapter as NativePruneAdapter
      adapter.setId('prune-partial-commit')
      try {
        expect(await adapter.start()).toBe(true)
        const oldA = await archived(adapter, 'partial-a')
        const oldB = await archived(adapter, 'partial-b')
        const fresh = await archived(adapter, 'partial-fresh')
        await adapter.db.execute(
          sql`UPDATE duron.jobs_archive SET finished_at = '1999-01-01' WHERE id IN (${oldA}, ${oldB})`,
        )
        await adapter.db.execute(
          sql`UPDATE duron.jobs_archive SET finished_at = '2099-01-01' WHERE id = ${fresh}`,
        )
        await adapter.db.execute(sql`CREATE TABLE duron.prune_test_counter (n integer NOT NULL)`)
        await adapter.db.execute(sql`INSERT INTO duron.prune_test_counter VALUES (0)`)
        await adapter.db.execute(sql`
        CREATE FUNCTION duron.fail_second_prune() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE attempted integer;
        BEGIN
          UPDATE duron.prune_test_counter SET n = n + 1 RETURNING n INTO attempted;
          IF attempted > 1 THEN
            RAISE EXCEPTION 'injected second prune batch' USING ERRCODE = 'P0001';
          END IF;
          RETURN OLD;
        END $$
      `)
        await adapter.db.execute(sql`
        CREATE TRIGGER fail_second_prune BEFORE DELETE ON duron.jobs_archive
        FOR EACH ROW EXECUTE FUNCTION duron.fail_second_prune()
      `)
        const failure = await adapter
          .pruneArchive({ olderThan: new Date('2020-01-01'), batchSize: 1, maxBatches: 10 })
          .catch((error: unknown) => error)
        expect(failure).toBeInstanceOf(Error)
        expect((failure as Error).cause).toMatchObject({
          code: 'P0001',
          message: 'injected second prune batch',
        })
        expect((await adapter.getArchiveStats()).jobsCount).toBe(2)
        expect(await adapter.getJobById(fresh)).not.toBeNull()
        await adapter.db.execute(sql`DROP TRIGGER fail_second_prune ON duron.jobs_archive`)
        // This is a new explicit public call, not an automatic replay of failure.
        expect(
          await adapter.pruneArchive({
            olderThan: new Date('2020-01-01'),
            batchSize: 1,
            maxBatches: 10,
          }),
        ).toBe(1)
        expect((await adapter.getArchiveStats()).jobsCount).toBe(1)
        expect(await adapter.getJobById(fresh)).not.toBeNull()
      } finally {
        await adapter.stop()
        await deleteDb()
      }
    }, 20_000)
  }
}

// ============================================================================
// prune-scope
// ============================================================================
{
  async function eventually(check: () => Promise<void>, timeout = 5_000): Promise<void> {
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

  class ScopePrune extends PostgresAdapter {
    hold = Promise.resolve()
    calls = 0
    contentions = 0
    protected override async _acquirePruneLock(): Promise<boolean> {
      const acquired = await super._acquirePruneLock()
      if (!acquired) this.contentions++
      return acquired
    }
    protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
      this.calls++
      await this.hold
      return super._pruneArchive(options)
    }
  }

  if (process.env['POSTGRES_TEST'] === 'true') {
    it('each schema has its own prune key, another database proceeds, and direct prune stays outside coordination', async () => {
      const first = await getPostgresConnection()
      const other = await getPostgresConnection()
      const release = Promise.withResolvers<void>()
      const pruneArchive = { olderThan: new Date('2099-01-01'), intervalMs: 30 }
      const owner = new ScopePrune({ connection: first.CONNECTION_URL, pruneArchive })
      owner.hold = release.promise
      owner.setId('schema-owner')
      const otherSchema = new ScopePrune({
        connection: first.CONNECTION_URL,
        schema: 'prune_other',
        migrateOnStart: false,
        pruneArchive,
      })
      otherSchema.setId('schema-other')
      // Same schema as the owner, no scheduled pruning: only direct calls.
      const direct = new ScopePrune({ connection: first.CONNECTION_URL, migrateOnStart: false })
      direct.setId('schema-direct')
      const independent = new ScopePrune({ connection: other.CONNECTION_URL, pruneArchive })
      independent.setId('database-independent')
      const observer = postgres(first.CONNECTION_URL, { max: 1 })
      try {
        expect(await owner.start()).toBe(true)
        // The owner holds its schema's prune key while its scheduled pass waits.
        await eventually(async () => expect(owner.calls).toBe(1))
        const jobId = await owner.createJob({
          queue: 'schema-prune',
          groupKey: 'one',
          input: {},
          timeoutMs: 60_000,
          checksum: 'scope',
          concurrencyLimit: 1,
          concurrencyStepLimit: 1,
        })
        expect(jobId).toBeDefined()
        expect(await owner.cancelJob({ jobId: jobId! })).toBe(true)
        // Native custom-schema fixture, not a claim of custom-schema migrations.
        await observer`CREATE SCHEMA prune_other`
        await observer`CREATE TABLE prune_other.clients (LIKE duron.clients INCLUDING ALL)`
        await observer`CREATE TABLE prune_other.jobs_archive (LIKE duron.jobs_archive INCLUDING ALL)`
        await observer`CREATE TABLE prune_other.job_steps_archive (LIKE duron.job_steps_archive INCLUDING ALL)`
        await observer`INSERT INTO prune_other.jobs_archive SELECT * FROM duron.jobs_archive`
        // Another schema's scheduled pruning does not wait for the owner's key.
        expect(await otherSchema.start()).toBe(true)
        await eventually(async () =>
          expect((await otherSchema.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date),
        )
        expect(otherSchema.contentions).toBe(0)
        expect((await otherSchema.getArchiveStats()).jobsCount).toBe(0)
        expect(await independent.start()).toBe(true)
        await eventually(async () =>
          expect((await independent.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date),
        )
        expect(owner.calls).toBe(1)
        // Direct calls reach the actual override/super and preserve counts, despite the
        // owner's currently held scheduled key for the same schema.
        expect(await direct.start()).toBe(true)
        expect(
          await direct.pruneArchive({
            olderThan: new Date('2099-01-01'),
            batchSize: 1,
            maxBatches: 1,
          }),
        ).toBe(1)
        expect(direct.calls).toBe(1)
        expect((await direct.getArchiveStats()).lastPrunedAt).toBeNull()
        release.resolve()
        await eventually(async () =>
          expect((await owner.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date),
        )
        expect((await owner.getArchiveStats()).jobsCount).toBe(0)
        expect(await owner.stop()).toBe(true)
        expect(await otherSchema.stop()).toBe(true)
        expect(await direct.stop()).toBe(true)
        expect(await independent.stop()).toBe(true)
        await eventually(async () => {
          expect(
            await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname IN (${new URL(first.CONNECTION_URL).pathname.slice(1)}, ${new URL(other.CONNECTION_URL).pathname.slice(1)})
            AND backend_type = 'client backend'
            AND pid <> pg_backend_pid()
        `,
          ).toHaveLength(0)
        })
      } finally {
        release.resolve()
        await Promise.allSettled([
          owner.stop(),
          otherSchema.stop(),
          direct.stop(),
          independent.stop(),
        ])
        await observer.end({ timeout: 5 })
        await first.deleteDb()
        await other.deleteDb()
      }
    }, 25_000)

    it('without retention the public adapter allocates no lock client and direct pruning still works', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const adapter = new ScopePrune({ connection: CONNECTION_URL })
      adapter.setId('opt-out')
      const observer = postgres(CONNECTION_URL, { max: 1 })
      try {
        expect(await adapter.start()).toBe(true)
        await Bun.sleep(100)
        expect(adapter.calls).toBe(0)
        expect((adapter as unknown as { pruneLock?: unknown }).pruneLock).toBeUndefined()
        expect(
          await observer`
        SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
      `,
        ).toHaveLength(2)
        expect(
          await observer`
        SELECT pid FROM pg_locks WHERE locktype = 'advisory'
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      `,
        ).toHaveLength(0)
        const id = await adapter.createJob({
          queue: 'manual-prune',
          groupKey: 'one',
          input: {},
          timeoutMs: 60_000,
          checksum: 'manual',
          concurrencyLimit: 1,
          concurrencyStepLimit: 1,
        })
        expect(id).toBeDefined()
        expect(await adapter.cancelJob({ jobId: id! })).toBe(true)
        expect(
          await adapter.pruneArchive({
            olderThan: new Date('2099-01-01'),
            batchSize: 1,
            maxBatches: 1,
          }),
        ).toBe(1)
        expect(adapter.calls).toBe(1)
        expect((adapter as unknown as { pruneLock?: unknown }).pruneLock).toBeUndefined()
        expect((await adapter.getArchiveStats()).lastPrunedAt).toBeNull()
        expect(await adapter.stop()).toBe(true)
      } finally {
        await adapter.stop().catch(() => undefined)
        await observer.end({ timeout: 5 })
        await deleteDb()
      }
    }, 20_000)
  }
}

// ============================================================================
// prune-key
// ============================================================================
{
  // The scheduled-prune advisory key is derived from the schema name
  // (hashtextextended('duron:prune:<schema>', 0)), not the constant 42: an application lock on
  // 42, or a Duron adapter on another schema, does not hold it.

  type PruneProbe = Adapter & {
    _acquirePruneLock: () => Promise<boolean>
    _releasePruneLock: () => Promise<void>
    db: { execute: (query: unknown) => Promise<unknown> }
  }

  function rowsOf(result: unknown): Array<Record<string, any>> {
    return Array.isArray(result)
      ? [...result]
      : (result as { rows: Array<Record<string, any>> }).rows
  }

  // pg_locks splits a bigint advisory key into classid (high 32 bits) and objid (low 32 bits).
  const heldPruneKey = (schema: string) => sql`
  SELECT count(*)::int AS count FROM pg_locks
  WHERE locktype = 'advisory' AND objsubid = 1 AND granted
    AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${`duron:prune:${schema}`}, 0)`

  function run(factory: AdapterFactory) {
    describe(`Scheduled prune key with ${factory.name}`, () => {
      it('locks the key derived from the schema name', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as PruneProbe
        adapter.setId('prune-key')
        const app =
          factory.name === 'postgres'
            ? postgres(instance.connectionUrl, { max: 1, onnotice: () => undefined })
            : null
        try {
          await adapter.start()
          // An application lock on the former constant key does not block scheduled pruning.
          if (app) {
            expect((await app`SELECT pg_try_advisory_lock(42) AS acquired`)[0]!['acquired']).toBe(
              true,
            )
          }
          expect(await adapter._acquirePruneLock()).toBe(true)
          const [held] = rowsOf(await adapter.db.execute(heldPruneKey('duron')))
          expect(held!['count']).toBe(1)
          const [other] = rowsOf(await adapter.db.execute(heldPruneKey('other')))
          expect(other!['count']).toBe(0)
          await adapter._releasePruneLock()
          const [released] = rowsOf(await adapter.db.execute(heldPruneKey('duron')))
          expect(released!['count']).toBe(0)
        } finally {
          await app?.end({ timeout: 5 })
          await adapter.stop()
          await instance.deleteDb()
        }
      })
    })
  }

  run(pgliteFactory)
  if (process.env['POSTGRES_TEST'] === 'true') run(postgresFactory)
}

// ============================================================================
// prune-pglite-faults
// ============================================================================
{
  async function eventually(check: () => Promise<void>): Promise<void> {
    const deadline = performance.now() + 5_000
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

  for (const fault of [
    'malformed acquisition',
    'malformed unlock',
    'native false unlock',
  ] as const) {
    it(`PGLite ${fault} retires scheduling without replacing or closing its shared engine`, async () => {
      let hooks = 0
      const reports: unknown[] = []
      class FaultyPrune extends PGLiteAdapter {
        get engine() {
          return this.db.$client
        }
        protected override _map(result: { rows: Record<string, unknown>[] }) {
          const rows = super._map(result)
          // Labeled malformed-reply control, after the real engine operation.
          if (fault === 'malformed acquisition' && 'acquired' in (rows[0] ?? {}))
            return [{ acquired: 'unknown' }]
          if (fault === 'malformed unlock' && 'released' in (rows[0] ?? {}))
            return [{ released: 'unknown' }]
          return rows
        }
        protected override async _releasePruneLock(): Promise<void> {
          if (fault === 'native false unlock') {
            // Actual interference on this one owned engine makes the library's
            // following unlock return PostgreSQL false, not a mocked result.
            await this.db.execute(
              sql`SELECT pg_advisory_unlock(hashtextextended('duron:prune:duron', 0))`,
            )
          }
          await super._releasePruneLock()
        }
        protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
          hooks++
          return super._pruneArchive(options)
        }
      }
      const adapter = new FaultyPrune({
        connection: ':memory:',
        pruneArchive: { olderThan: new Date('2099-01-01'), intervalMs: 20 },
      })
      adapter.setId(`pglite-${fault}`)
      const engine = adapter.engine
      const logger = pino({ level: 'silent' })
      logger.error = (error: unknown) => {
        reports.push(error)
      }
      adapter.setLogger(logger)
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(reports).toHaveLength(1))
        expect(reports[0]).toBeInstanceOf(Error)
        expect(reports[0]).not.toBeInstanceOf(AggregateError)
        expect((reports[0] as Error).message).toBe(
          fault === 'malformed acquisition'
            ? 'Malformed scheduled prune acquisition result'
            : 'False or malformed scheduled prune unlock result',
        )
        expect(hooks).toBe(fault === 'malformed acquisition' ? 0 : 1)
        const stats = await adapter.getArchiveStats()
        if (fault === 'malformed acquisition') expect(stats.lastPrunedAt).toBeNull()
        else expect(stats.lastPrunedAt).toBeInstanceOf(Date)
        const locks = await engine.query<{ count: number }>(
          `SELECT count(*)::integer AS count FROM pg_locks WHERE locktype = 'advisory' AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('duron:prune:duron', 0) AND objsubid = 1`,
        )
        expect(locks.rows[0]?.count).toBe(fault === 'malformed acquisition' ? 1 : 0)
        expect(adapter.engine).toBe(engine)
        expect(engine.closed).toBe(false)
        const id = await adapter.createJob({
          queue: 'retired-engine',
          groupKey: 'one',
          input: {},
          timeoutMs: 60_000,
          checksum: 'retired',
          concurrencyLimit: 1,
          concurrencyStepLimit: 1,
        })
        expect(id).toBeDefined()
        expect(await adapter.cancelJob({ jobId: id! })).toBe(true)
        expect(await adapter.pruneArchive({ olderThan: new Date('2099-01-01') })).toBe(1)
        const calls = hooks
        await Bun.sleep(100)
        expect(hooks).toBe(calls)
        expect(reports).toHaveLength(1)
        expect(adapter.engine).toBe(engine)
        expect(engine.closed).toBe(false)
        expect(await adapter.stop()).toBe(true)
        expect(engine.closed).toBe(true)
      } finally {
        await adapter.stop()
      }
    }, 15_000)
  }

  for (const fault of ['acquisition', 'release'] as const) {
    it(`a scheduled prune ${fault} fault reaches an overridden _retirePruning`, async () => {
      const retired: unknown[] = []
      const failure = new Error(`labeled ${fault} fault`)
      class RetireHook extends PGLiteAdapter {
        protected override async _acquirePruneLock(): Promise<boolean> {
          if (fault === 'acquisition') throw failure
          return super._acquirePruneLock()
        }
        protected override async _releasePruneLock(): Promise<void> {
          await super._releasePruneLock()
          if (fault === 'release') throw failure
        }
        protected override _retirePruning(error: unknown): void {
          retired.push(error)
          super._retirePruning(error)
        }
      }
      const adapter = new RetireHook({
        connection: ':memory:',
        pruneArchive: { olderThan: new Date('2099-01-01'), intervalMs: 20 },
      })
      adapter.setId(`retire-hook-${fault}`)
      adapter.setLogger(pino({ level: 'silent' }))
      try {
        expect(await adapter.start()).toBe(true)
        await eventually(async () => expect(retired).toHaveLength(1))
        expect(retired[0]).toBe(failure)
        // PGLite does not replace a retired lock: no later tick retires again.
        await Bun.sleep(100)
        expect(retired).toHaveLength(1)
        expect(await adapter.stop()).toBe(true)
      } finally {
        await adapter.stop()
      }
    }, 15_000)
  }
}

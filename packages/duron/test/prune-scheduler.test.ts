import { expect, it } from 'bun:test'

import pino from 'pino'
import postgres, { type Sql } from 'postgres'

import type { PruneArchiveOptions } from '../src/adapters/adapter.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { pgliteFactory } from './adapters.js'
import { getPostgresConnection } from './docker.js'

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

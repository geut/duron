import { expect, it } from 'bun:test'

import { sql } from 'drizzle-orm'
import pino from 'pino'

import type { PruneArchiveOptions } from '../src/adapters/adapter.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'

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

for (const fault of ['malformed acquisition', 'malformed unlock', 'native false unlock'] as const) {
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

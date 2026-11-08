import { expect, it } from 'bun:test'

import pino from 'pino'

import type { PruneArchiveOptions } from '../src/adapters/adapter.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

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

import { expect, it } from 'bun:test'

import pino from 'pino'

import type { PruneLockReplacement } from '../src/adapters/postgres/base.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'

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

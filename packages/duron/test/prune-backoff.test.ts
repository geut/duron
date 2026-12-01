import { expect, it } from 'bun:test'

import pino from 'pino'

import type { PruneLockReplacement } from '../src/adapters/postgres/base.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'

// The backoff of a failed replacement lock is computed from the failure time, and a tick that
// fires slightly before the due time retries: timers drift, and waiting for the following tick
// would add a whole interval to each delay. Ticks and the clock are driven by the test.

const interval = 60_000

it('retries a failed replacement on the tick nearest to its backoff, also when the tick is early', async () => {
  let now = 0
  const attempts: number[] = []
  class FailingReplacement extends PGLiteAdapter {
    protected override async _acquirePruneLock(): Promise<boolean> {
      attempts.push(now)
      // The attempt fails a few milliseconds after its tick.
      now += 5
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    }
    protected override _pruneLockReplacement(): PruneLockReplacement {
      return 'unreachable'
    }
  }
  const adapter = new FailingReplacement({
    connection: ':memory:',
    // The real timer does not fire during the test: the test calls each tick.
    pruneArchive: { olderThan: new Date('2099-01-01'), intervalMs: interval },
  })
  adapter.setId('prune-backoff')
  adapter.setLogger(pino({ level: 'silent' }))
  const internals = adapter as unknown as {
    pruneClock: () => number
    pruneRunning: boolean
    _pruneTick: (config: { olderThan: Date; intervalMs: number }) => Promise<void>
  }
  internals.pruneClock = () => now
  const config = { olderThan: new Date('2099-01-01'), intervalMs: interval }
  try {
    expect(await adapter.start()).toBe(true)
    // The start pass (tick 0) runs on its own.
    while (internals.pruneRunning || attempts.length === 0) await Bun.sleep(1)
    const ticks: number[] = []
    for (let tick = 1; tick <= 8; tick++) {
      // Each tick fires one millisecond early.
      now = tick * interval - 1
      const before = attempts.length
      await internals._pruneTick(config)
      if (attempts.length > before) ticks.push(tick)
    }
    // Backoffs of 1, 2 and 4 intervals from each failure: ticks 1, 3 and 7.
    expect(ticks).toEqual([1, 3, 7])
  } finally {
    await adapter.stop()
  }
})

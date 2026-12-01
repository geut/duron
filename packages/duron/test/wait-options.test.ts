import { expect, it } from 'bun:test'

import type { Adapter } from '../src/adapters/adapter.js'
import { Client } from '../src/client.js'

import { pgliteFactory } from './adapters.js'

it('rejects invalid waitReadTimeout values without coercion or a disable value', async () => {
  // One Client per adapter: each constructed Client gets its own adapter.
  const adapters: Adapter[] = []
  const database = async () => {
    const { adapter } = await pgliteFactory.create()
    adapter.setId('wait-options')
    adapters.push(adapter)
    return adapter
  }
  try {
    expect(new Client({ database: await database() }).getConfig().waitReadTimeout).toBe(5000)
    for (const waitReadTimeout of [1, 5000, 2_147_483_647]) {
      expect(
        new Client({ database: await database(), waitReadTimeout }).getConfig().waitReadTimeout,
      ).toBe(waitReadTimeout)
    }
    // A rejected constructor does not bind its adapter, so these can share one.
    const rejected = await database()
    for (const waitReadTimeout of [0, -1, 0.5, 2_147_483_648, NaN, Infinity, '5000', null, false]) {
      expect(() => new Client({ database: rejected, waitReadTimeout } as never)).toThrow(
        /waitReadTimeout|Invalid|expected/i,
      )
    }
    expect(new Client({ database: rejected }).getConfig().waitReadTimeout).toBe(5000)
  } finally {
    for (const adapter of adapters) await adapter.stop()
  }
}, 20_000)

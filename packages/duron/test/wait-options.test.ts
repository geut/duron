import { expect, it } from 'bun:test'

import { Client } from '../src/client.js'

import { pgliteFactory } from './adapters.js'

it('rejects invalid waitReadTimeout values without coercion or a disable value', async () => {
  const { adapter } = await pgliteFactory.create()
  adapter.setId('wait-options')
  try {
    expect(new Client({ database: adapter }).getConfig().waitReadTimeout).toBe(5000)
    for (const waitReadTimeout of [1, 5000, 2_147_483_647]) {
      expect(new Client({ database: adapter, waitReadTimeout }).getConfig().waitReadTimeout).toBe(
        waitReadTimeout,
      )
    }
    for (const waitReadTimeout of [0, -1, 0.5, 2_147_483_648, NaN, Infinity, '5000', null, false]) {
      expect(() => new Client({ database: adapter, waitReadTimeout } as never)).toThrow()
    }
  } finally {
    await adapter.stop()
  }
})

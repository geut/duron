import { describe, expect, it } from 'bun:test'

import { defineAction } from '../src/action.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { Client } from '../src/client.js'

// One Client per adapter: Clients on one adapter would share its client id (setId is
// last-write-wins), its liveness row and its lifecycle (stopping one stops the other), and
// each Client's recovery would treat the other's running jobs as its own unheld jobs.

describe('Client adapter binding', () => {
  it('rejects a second Client on an adapter that a Client already uses, without side effects', async () => {
    const adapter = new PGLiteAdapter({ connection: ':memory:' })
    const action = defineAction()({ name: 'bound', handler: async () => ({}) })
    const first = new Client({
      id: 'first',
      database: adapter,
      actions: { action },
      syncPattern: false,
      logger: 'silent',
    })
    try {
      expect(
        () =>
          new Client({
            id: 'second',
            database: adapter,
            actions: { action },
            syncPattern: false,
            logger: 'silent',
          }),
      ).toThrow(TypeError)
      expect(() => new Client({ id: 'second', database: adapter, logger: 'silent' })).toThrow(
        'This adapter is already used by another Client',
      )
      // The rejected constructor did not take over the adapter's client id.
      expect(adapter.id).toBe('first')
      expect(await first.start()).toBe(true)
      const jobId = await first.runAction('action', {})
      expect((await first.fetch()).map((job) => job.id)).toEqual([jobId])
    } finally {
      await first.stop()
    }
  })

  it('accepts one Client per adapter instance on the same database', async () => {
    const action = defineAction()({ name: 'separate', handler: async () => ({}) })
    const clients = ['one', 'two'].map(
      (id) =>
        new Client({
          id,
          database: new PGLiteAdapter({ connection: ':memory:' }),
          actions: { action },
          syncPattern: false,
          logger: 'silent',
        }),
    )
    try {
      for (const client of clients) expect(await client.start()).toBe(true)
    } finally {
      for (const client of clients) await client.stop()
    }
  })
})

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
  }, 20_000)

  // A constructor that throws after its option checks must not touch the adapter either.
  for (const [name, bad] of [
    ['an invalid logger level', { logger: 'bogus' }],
    [
      'a tracer provider whose getTracer throws',
      {
        telemetry: {
          tracerProvider: {
            getTracer: () => {
              throw new Error('injected getTracer failure')
            },
          },
        },
      },
    ],
  ] as const) {
    it(`leaves the adapter unbound and unchanged when the constructor throws on ${name}`, async () => {
      const adapter = new PGLiteAdapter({ connection: ':memory:' })
      adapter.setId('before')
      const action = defineAction()({ name: 'unbound', handler: async () => ({}) })
      expect(
        () =>
          new Client({
            id: 'rejected',
            database: adapter,
            actions: { action },
            syncPattern: false,
            ...bad,
          } as never),
      ).toThrow()
      expect(adapter.id).toBe('before')
      // A later valid Client binds the adapter and starts and stops cleanly.
      const client = new Client({
        id: 'valid',
        database: adapter,
        actions: { action },
        syncPattern: false,
        logger: 'silent',
      })
      expect(adapter.id).toBe('valid')
      try {
        expect(await client.start()).toBe(true)
        const jobId = await client.runAction('action', {})
        expect((await client.fetch()).map((job) => job.id)).toEqual([jobId])
      } finally {
        expect(await client.stop()).toBe(true)
      }
    }, 20_000)
  }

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
  }, 20_000)
})

describe('Client.fetch without a started Client', () => {
  it('rejects instead of hanging when start() resolves false while the lifecycle accepts work', async () => {
    // A public Adapter.start override that declines to start.
    class DecliningAdapter extends PGLiteAdapter {
      override async start() {
        return false
      }
    }
    const adapter = new DecliningAdapter({ connection: ':memory:' })
    const action = defineAction()({ name: 'declined', handler: async () => ({}) })
    const client = new Client({
      database: adapter,
      actions: { action },
      syncPattern: false,
      logger: 'silent',
    })
    try {
      expect(await client.start()).toBe(false)
      const outcome = await Promise.race([
        client.fetch().then(
          () => 'fulfilled',
          (error: Error) => error.message,
        ),
        Bun.sleep(2_000).then(() => 'hung'),
      ])
      expect(outcome).toBe('Client is not started: start() resolved false')
    } finally {
      await client.stop()
    }
  }, 20_000)
})

describe('Client.fetch racing stop', () => {
  it('rejects with the stop-gate refusal when stop begins before the Client started', async () => {
    const adapter = new PGLiteAdapter({ connection: ':memory:' })
    const action = defineAction()({ name: 'raced', handler: async () => ({}) })
    const client = new Client({
      database: adapter,
      actions: { action },
      syncPattern: false,
      logger: 'silent',
    })
    // fetch() is admitted synchronously; stop() begins before its start() runs.
    const fetching = client.fetch()
    const stopping = client.stop()
    await expect(fetching).rejects.toThrow('Lifecycle is not accepting work')
    expect(await stopping).toBe(true)
  }, 20_000)
})

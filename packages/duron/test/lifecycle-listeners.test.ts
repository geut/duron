import { describe, expect, it } from 'bun:test'

import type { PGlite } from '@electric-sql/pglite'

import { type Adapter, pgliteFactory } from './adapters.js'

type ListenerProbe = Adapter & {
  _listen: (
    event: string,
    callback: (payload: string) => void,
  ) => Promise<{
    unlisten: () => void | Promise<void>
  }>
  db: { $client: PGlite }
}

// Native protected-listener probes isolate the approved listener mechanism from
// emission policy (issue06) and do not claim full custom-schema migrations.
describe('PGLite lifecycle listener ownership', () => {
  it('keeps a replacement listener when its quote reply settles before queued unsubscribe SQL', async () => {
    const instance = await pgliteFactory.create()
    const adapter = instance.adapter as ListenerProbe
    const engine = adapter.db.$client
    const query = engine.query.bind(engine)
    const channel = 'duron.replacement'
    const first: string[] = []
    const second: string[] = []
    const quote = Promise.withResolvers<Awaited<ReturnType<PGlite['query']>>>()
    try {
      const previous = await adapter._listen('replacement', (payload) => first.push(payload))
      const nativeQuote = await query('SELECT quote_ident($1) AS identifier', [channel])
      let held = false
      // Hold only a quote reply with the exact result already produced by native SQL.
      // Resolving it queues registration before unsubscribe's deferred SQL issuance.
      engine.query = ((...args: Parameters<PGlite['query']>) => {
        if (args[0] === 'SELECT quote_ident($1) AS identifier' && !held) {
          held = true
          expect(args[1]).toEqual([channel])
          return quote.promise
        }
        return query(...args)
      }) as PGlite['query']
      const replacing = adapter._listen('replacement', (payload) => second.push(payload))
      expect(held).toBe(true)
      quote.resolve(nativeQuote)
      const removing = previous.unlisten()
      const replacement = await replacing
      await removing
      const channels = await query<{ channel: string }>('SELECT pg_listening_channels() AS channel')
      expect(channels.rows.map((row) => row.channel)).toContain(channel)
      await query('SELECT pg_notify($1, $2)', [channel, 'replacement only'])
      expect(first).toEqual([])
      expect(second).toEqual(['replacement only'])
      await replacement.unlisten()
      const after = await query<{ channel: string }>('SELECT pg_listening_channels() AS channel')
      expect(after.rows.map((row) => row.channel)).not.toContain(channel)
    } finally {
      engine.query = query
      await adapter.stop().catch(() => undefined)
      if (!engine.closed) await engine.close()
      await instance.deleteDb()
    }
  })

  it('discharges listener resources on positive native closure even when the close reply rejects', async () => {
    const instance = await pgliteFactory.create()
    const adapter = instance.adapter as ListenerProbe
    adapter.setId('closed-rejected-reply')
    const engine = adapter.db.$client
    const close = engine.close.bind(engine)
    const listen = adapter._listen.bind(adapter)
    const unlistenFailure = new Error('injected explicit unlisten failure')
    const closeFailure = new Error('injected rejection AFTER native close')
    let registrations = 0
    let unlistens = 0
    let closes = 0
    adapter._listen = async (event, callback) => {
      const handle = await listen(event, callback)
      const first = registrations++ === 0
      return {
        unlisten: async () => {
          unlistens++
          if (first) throw unlistenFailure
          await handle.unlisten()
        },
      }
    }
    engine.close = async () => {
      closes++
      await close()
      expect(engine.closed).toBe(true)
      throw closeFailure
    }
    try {
      await adapter.start()
      const failure = await adapter.stop().catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(AggregateError)
      expect((failure as AggregateError).errors).toEqual([unlistenFailure, closeFailure])
      expect(engine.closed).toBe(true)
      expect(unlistens).toBe(2)
      expect(closes).toBe(1)
      expect(await adapter.stop()).toBe(true)
      expect(unlistens).toBe(2)
      expect(closes).toBe(1)
    } finally {
      engine.close = close
      adapter._listen = listen
      await adapter.stop().catch(() => undefined)
      if (!engine.closed) await close()
      await instance.deleteDb()
    }
  })

  it('uses exact quoted channels and releases callbacks independently of SQL subscriptions', async () => {
    const instance = await pgliteFactory.create({ schema: 'Listen."λ', migrateOnStart: false })
    const adapter = instance.adapter as ListenerProbe
    adapter.setId('listener-native')
    const engine = adapter.db.$client
    const channel = 'Listen."λ.job-available'
    const first: string[] = []
    const second: string[] = []
    const observed: string[] = []
    const off = engine.onNotification((received, payload) => {
      if (received === channel) observed.push(payload)
    })
    const channels = async () =>
      (
        await engine.query<{ channel: string }>('SELECT pg_listening_channels() AS channel')
      ).rows.map((row) => row.channel)
    try {
      await engine.query('LISTEN unrelated_listener_control')
      // Installed driver's old quoted-string/map path is a discriminating control.
      await expect(engine.listen(`"${channel}"`, () => undefined)).rejects.toMatchObject({
        code: '42601',
      })
      const a = await adapter._listen('job-available', (payload) => first.push(payload))
      const b = await adapter._listen('job-available', (payload) => second.push(payload))
      expect(await channels()).toContain(channel)
      await engine.query('SELECT pg_notify($1, $2)', ['unrelated_listener_control', 'ignored'])
      expect(first).toEqual([])
      expect(second).toEqual([])
      await engine.query('SELECT pg_notify($1, $2)', [channel, "O'Reilly λ"])
      expect(first).toEqual(["O'Reilly λ"])
      expect(second).toEqual(["O'Reilly λ"])
      await a.unlisten()
      await a.unlisten()
      expect(await channels()).toContain(channel)
      await engine.query('SELECT pg_notify($1, $2)', [channel, 'second only'])
      expect(first).toHaveLength(1)
      expect(second).toEqual(["O'Reilly λ", 'second only'])
      await b.unlisten()
      expect(await channels()).not.toContain(channel)
      expect(await channels()).toContain('unrelated_listener_control')

      // Re-enable only the native subscription: delivery to the independent observer
      // proves that removed application callbacks are absent, not merely unsubscribed.
      const quoted = (
        await engine.query<{ identifier: string }>('SELECT quote_ident($1) AS identifier', [
          channel,
        ])
      ).rows[0]!.identifier
      await engine.query(`LISTEN ${quoted}`)
      await engine.query('SELECT pg_notify($1, $2)', [channel, 'observer only'])
      expect(observed).toEqual(["O'Reilly λ", 'second only', 'observer only'])
      expect(first).toHaveLength(1)
      expect(second).toHaveLength(2)
      await engine.query(`UNLISTEN ${quoted}`)
      await engine.query('UNLISTEN unrelated_listener_control')
    } finally {
      off()
      // This configured prefix has no migrated tables; cleanup failure is not
      // mistaken for a successful start. Owned engine close still has its opportunity.
      await adapter.stop().catch(() => undefined)
      if (!engine.closed) await engine.close()
      await instance.deleteDb()
    }
    expect(engine.closed).toBe(true)
  })

  it('cleans uncertain LISTEN allocation after a rejected reply and preserves the startup error', async () => {
    const instance = await pgliteFactory.create()
    const adapter = instance.adapter as ListenerProbe
    adapter.setId('listener-partial')
    const engine = adapter.db.$client
    const query = engine.query.bind(engine)
    const close = engine.close.bind(engine)
    const failure = new Error('injected LISTEN reply failure after native success')
    let injected = false
    let unlistens = 0
    let beforeClose: string[] | undefined
    let applicationCalls = 0
    adapter.on('job-status-changed', () => {
      applicationCalls++
    })
    engine.query = async <T>(...args: Parameters<PGlite['query']>) => {
      const result = await query<T>(...args)
      if (args[0].startsWith('LISTEN ') && !injected) {
        injected = true
        // Prove actual subscription allocation before the labelled reply fault.
        const channels = await query<{ channel: string }>(
          'SELECT pg_listening_channels() AS channel',
        )
        expect(channels.rows.map((row) => row.channel)).toContain('duron.job-status-changed')
        throw failure
      }
      if (args[0].startsWith('UNLISTEN ')) unlistens++
      return result
    }
    engine.close = async () => {
      beforeClose = (
        await query<{ channel: string }>('SELECT pg_listening_channels() AS channel')
      ).rows.map((row) => row.channel)
      await close()
    }
    try {
      await expect(adapter.start()).rejects.toBe(failure)
      expect(injected).toBe(true)
      expect(unlistens).toBe(1)
      expect(beforeClose).toEqual([])
      expect(applicationCalls).toBe(0)
      expect(engine.closed).toBe(true)
      expect(await adapter.stop()).toBe(true)
      expect(await adapter.start()).toBe(false)
    } finally {
      engine.query = query
      engine.close = close
      await adapter.stop().catch(() => undefined)
      if (!engine.closed) await close()
      await instance.deleteDb()
    }
  })

  it('retries failed unsubscribe only while the owned engine remains usable', async () => {
    const instance = await pgliteFactory.create()
    const adapter = instance.adapter as ListenerProbe
    adapter.setId('listener-retry')
    const engine = adapter.db.$client
    const query = engine.query.bind(engine)
    const close = engine.close.bind(engine)
    const unsubscribeFailure = new Error('injected before native UNLISTEN')
    const closeFailure = new Error('injected before native close')
    let unlistens = 0
    let closes = 0
    let beforeClose: string[] | undefined
    try {
      await adapter.start()
      engine.query = async <T>(...args: Parameters<PGlite['query']>) => {
        if (args[0].startsWith('UNLISTEN ') && ++unlistens === 1) throw unsubscribeFailure
        return query<T>(...args)
      }
      engine.close = async () => {
        if (++closes === 1) throw closeFailure
        beforeClose = (
          await query<{ channel: string }>('SELECT pg_listening_channels() AS channel')
        ).rows.map((row) => row.channel)
        await close()
      }
      const error = await adapter.stop().catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(AggregateError)
      expect((error as AggregateError).errors).toEqual([unsubscribeFailure, closeFailure])
      expect(engine.closed).toBe(false)
      const surviving = await query<{ channel: string }>(
        'SELECT pg_listening_channels() AS channel',
      )
      expect(surviving.rows.map((row) => row.channel)).toEqual(['duron.job-status-changed'])
      expect(await adapter.stop()).toBe(true)
      expect(unlistens).toBe(3)
      expect(closes).toBe(2)
      expect(beforeClose).toEqual([])
      expect(engine.closed).toBe(true)
      expect(await adapter.stop()).toBe(true)
      expect(unlistens).toBe(3)
      expect(closes).toBe(2)
    } finally {
      engine.query = query
      engine.close = close
      await adapter.stop().catch(() => undefined)
      if (!engine.closed) await close()
      await instance.deleteDb()
    }
  })
})

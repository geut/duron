import { expect, it } from 'bun:test'

import type { PGlite } from '@electric-sql/pglite'

import { Client } from '../src/client.js'

import { pgliteFactory } from './adapters.js'

it('observes a real PGLite engine-queue wait without issuing the archive continuation after expiry', async () => {
  const instance = await pgliteFactory.create()
  const adapter = instance.adapter
  const client = new Client({
    database: adapter,
    syncPattern: false,
    waitReadTimeout: 40,
    logger: 'silent',
  })
  const engine = (adapter as unknown as { db: { $client: PGlite } }).db.$client
  const query = engine.query.bind(engine)
  const queries: string[] = []
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let holding: Promise<unknown> | undefined
  try {
    await client.start()
    holding = engine.transaction(async (tx) => {
      await tx.query('SELECT 1')
      entered.resolve()
      await release.promise
    })
    await entered.promise
    engine.query = ((...args: Parameters<PGlite['query']>) => {
      queries.push(args[0])
      return query(...args)
    }) as PGlite['query']
    expect(await client.waitForJob(crypto.randomUUID(), { timeout: 500 })).toBeNull()
    expect(queries.filter((text) => text.includes('jobs_active'))).toHaveLength(1)
    release.resolve()
    await holding
    await client.stop()
    expect(queries.filter((text) => text.includes('jobs_archive'))).toHaveLength(0)
    expect(engine.closed).toBe(true)
  } finally {
    release.resolve()
    await holding?.catch(() => undefined)
    await client.stop()
  }
})

it('discards an overdue PGLite result even when synchronous WASM delays the observer timer', async () => {
  const instance = await pgliteFactory.create()
  const adapter = instance.adapter
  const client = new Client({
    database: adapter,
    syncPattern: false,
    waitReadTimeout: 30,
    logger: 'silent',
  })
  const engine = (adapter as unknown as { db: { $client: PGlite } }).db.$client
  const detail = adapter.getJobById.bind(adapter)
  let returned = false
  // Labelled custom public override with real finite SQL execution. This is not
  // PostgreSQL cancellation parity or a PGLite production isolation guarantee.
  adapter.getJobById = async (id) => {
    const result = await detail(id)
    await engine.query('SELECT pg_sleep(0.08)')
    returned = true
    return result
  }
  try {
    await client.start()
    const id = (await adapter.createJob({
      queue: 'pglite-wait',
      groupKey: 'pglite-wait',
      input: {},
      timeoutMs: 30000,
      checksum: 'pglite-wait',
      concurrencyLimit: 1,
      concurrencyStepLimit: 1,
    }))!
    await adapter.cancelJob({ jobId: id })
    expect(await client.waitForJob(id, { timeout: 500 })).toBeNull()
    expect(returned).toBe(true)
  } finally {
    await client.stop()
    expect(engine.closed).toBe(true)
  }
})

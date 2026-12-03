import { describe, expect, it } from 'bun:test'

import { type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import pino from 'pino'

import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'

// Before migration (migrateOnStart: false, no tables yet), start skips the missing liveness
// table. The check uses SQLSTATE 42P01, not the server's message text, which
// depends on lc_messages. Fault-injected: the real 42P01 error is rethrown with a localized
// message, as a non-English server would report it.

function localizeUndefinedTable(adapter: PGLiteAdapter) {
  const db = (adapter as unknown as { db: { execute: (...args: unknown[]) => Promise<unknown> } })
    .db
  const execute = db.execute.bind(db)
  let localized = 0
  db.execute = async (...args: unknown[]) => {
    try {
      return await execute(...args)
    } catch (error) {
      const code = (error as { code?: string; cause?: { code?: string } }).code
      const causeCode = (error as { cause?: { code?: string } }).cause?.code
      if (code !== '42P01' && causeCode !== '42P01') throw error
      localized++
      throw Object.assign(new Error('Failed query'), {
        cause: Object.assign(new Error('la relation « duron.clients » n’existe pas'), {
          code: '42P01',
        }),
      })
    }
  }
  return () => localized
}

describe('Liveness table absence before migration', () => {
  it('start skips a missing clients table whatever the server message language', async () => {
    const adapter = new PGLiteAdapter({ connection: ':memory:', migrateOnStart: false })
    adapter.setId('unmigrated')
    const localized = localizeUndefinedTable(adapter)
    expect(await adapter.start()).toBe(true)
    expect(localized()).toBe(1)
    // A started adapter releases its liveness row on stop; give it a table to delete from.
    const engine = (
      adapter as unknown as { db: { $client: { exec: (q: string) => Promise<unknown> } } }
    ).db.$client
    await engine.exec(
      'CREATE SCHEMA IF NOT EXISTS duron; CREATE TABLE duron.clients (client_id text PRIMARY KEY)',
    )
    expect(await adapter.stop()).toBe(true)
  }, 20_000)
})

describe('Liveness table probe failure', () => {
  it('rethrows the original 42P01 and logs the probe failure', async () => {
    const adapter = new PGLiteAdapter({ connection: ':memory:', migrateOnStart: false })
    adapter.setId('unmigrated-probe')
    const entries: Array<Record<string, any>> = []
    adapter.setLogger(
      pino({ level: 'error' }, { write: (line: string) => entries.push(JSON.parse(line)) }),
    )
    // Fault-injected: the to_regclass probe fails (as a broken connection would).
    const db = (adapter as unknown as { db: { execute: (query: SQL) => Promise<unknown> } }).db
    const execute = db.execute.bind(db)
    db.execute = async (query: SQL) => {
      const text = new PgDialect().sqlToQuery(query).sql
      if (text.includes('to_regclass')) throw new Error('injected probe failure')
      return execute(query)
    }
    const failure = await adapter.start().then(
      () => null,
      (error: unknown) => error,
    )
    // Startup fails, and so does its automatic cleanup (its liveness delete hits the same
    // missing table and failing probe): both report the original 42P01, not the probe error.
    const reported = failure instanceof AggregateError ? failure.errors : [failure]
    const codes: unknown[] = []
    for (const error of reported) {
      for (let cause = error as any; cause; cause = cause.cause) codes.push(cause.code)
    }
    expect(codes).toContain('42P01')
    expect(reported.some((error) => String(error).includes('injected probe failure'))).toBe(false)
    const probe = entries.find((entry) => /Liveness table probe failed/.test(entry['msg']))
    expect(probe?.['err']?.['message']).toBe('injected probe failure')
    // The log also identifies the original error (pino serializes only `err` as an Error).
    expect(probe?.['originalCode']).toBe('42P01')
    expect(probe?.['originalMessage']).toContain('clients')
    await adapter.stop().catch(() => undefined)
  }, 20_000)
})

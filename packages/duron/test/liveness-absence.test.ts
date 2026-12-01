import { describe, expect, it } from 'bun:test'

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
  })
})

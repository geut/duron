import { describe, expect, it } from 'bun:test'

import { sql } from 'drizzle-orm'
import postgres from 'postgres'

import { type Adapter, type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'

// The scheduled-prune advisory key is derived from the schema name
// (hashtextextended('duron:prune:<schema>', 0)), not the constant 42: an application lock on
// 42, or a Duron adapter on another schema, does not hold it.

type PruneProbe = Adapter & {
  _acquirePruneLock: () => Promise<boolean>
  _releasePruneLock: () => Promise<void>
  db: { execute: (query: unknown) => Promise<unknown> }
}

function rowsOf(result: unknown): Array<Record<string, any>> {
  return Array.isArray(result) ? [...result] : (result as { rows: Array<Record<string, any>> }).rows
}

// pg_locks splits a bigint advisory key into classid (high 32 bits) and objid (low 32 bits).
const heldPruneKey = (schema: string) => sql`
  SELECT count(*)::int AS count FROM pg_locks
  WHERE locktype = 'advisory' AND objsubid = 1 AND granted
    AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${`duron:prune:${schema}`}, 0)`

function run(factory: AdapterFactory) {
  describe(`Scheduled prune key with ${factory.name}`, () => {
    it('locks the key derived from the schema name', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as PruneProbe
      adapter.setId('prune-key')
      const app =
        factory.name === 'postgres'
          ? postgres(instance.connectionUrl, { max: 1, onnotice: () => undefined })
          : null
      try {
        await adapter.start()
        // An application lock on the former constant key does not block scheduled pruning.
        if (app) {
          expect((await app`SELECT pg_try_advisory_lock(42) AS acquired`)[0]!['acquired']).toBe(
            true,
          )
        }
        expect(await adapter._acquirePruneLock()).toBe(true)
        const [held] = rowsOf(await adapter.db.execute(heldPruneKey('duron')))
        expect(held!['count']).toBe(1)
        const [other] = rowsOf(await adapter.db.execute(heldPruneKey('other')))
        expect(other!['count']).toBe(0)
        await adapter._releasePruneLock()
        const [released] = rowsOf(await adapter.db.execute(heldPruneKey('duron')))
        expect(released!['count']).toBe(0)
      } finally {
        await app?.end({ timeout: 5 })
        await adapter.stop()
        await instance.deleteDb()
      }
    })
  })
}

run(pgliteFactory)
if (process.env['POSTGRES_TEST'] === 'true') run(postgresFactory)

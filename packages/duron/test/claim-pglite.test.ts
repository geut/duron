import { describe, expect, it } from 'bun:test'

import type { PGlite } from '@electric-sql/pglite'
import { z } from 'zod'

import { defineAction } from '../src/action.js'
import type { FetchOptions } from '../src/adapters/adapter.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { Client } from '../src/client.js'

// Shared PGLite test-backend path only: one engine serializes its transactions,
// so these cases do not claim PostgreSQL cross-session SSI parity.

async function createJobs(adapter: PGLiteAdapter, count: number, concurrencyLimit: number) {
  const ids: string[] = []
  for (let index = 0; index < count; index++) {
    ids.push(
      (await adapter.createJob({
        queue: 'claim-action',
        groupKey: 'claim-group',
        input: { index },
        timeoutMs: 60_000,
        checksum: 'claim-checksum',
        concurrencyLimit,
        concurrencyStepLimit: 1,
      }))!,
    )
  }
  return ids
}

function engineOf(adapter: PGLiteAdapter): PGlite {
  return (adapter as unknown as { db: { $client: PGlite } }).db.$client
}

describe('PGLite claim transaction', () => {
  it('claims inside a SERIALIZABLE transaction without leaking the isolation level', async () => {
    const adapter = new PGLiteAdapter({ connection: ':memory:' })
    adapter.setId('claim-pglite')
    try {
      await adapter.start()
      const engine = engineOf(adapter)
      // Owned test-only observation trigger recording the claim's isolation level.
      await engine.exec(`
        CREATE TABLE duron.claim_test_isolation (level text);
        CREATE FUNCTION duron.claim_test_isolation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO duron.claim_test_isolation VALUES (current_setting('transaction_isolation'));
          RETURN NULL;
        END $$;
        CREATE TRIGGER claim_test_isolation AFTER UPDATE ON duron.jobs_active
          FOR EACH STATEMENT EXECUTE FUNCTION duron.claim_test_isolation();
      `)
      const ids = await createJobs(adapter, 3, 2)
      const claimed = (await adapter.fetch({ batch: 2 })).map((job) => job.id)
      expect(new Set(claimed).size).toBe(2)
      expect(claimed.every((id) => ids.includes(id))).toBe(true)
      expect(await adapter.fetch({ batch: 2 })).toEqual([])
      const levels = await engine.query<{ level: string }>(
        'SELECT level FROM duron.claim_test_isolation',
      )
      expect(levels.rows.map((row) => row.level)).toEqual(['serializable', 'serializable'])
      const current = await engine.query<{ transaction_isolation: string }>(
        'SHOW transaction_isolation',
      )
      expect(current.rows[0]!.transaction_isolation).toBe('read committed')
    } finally {
      await adapter.stop()
    }
  })

  it('rolls back a claim statement error and reuses the engine for the next claim', async () => {
    const adapter = new PGLiteAdapter({ connection: ':memory:' })
    adapter.setId('claim-pglite')
    try {
      await adapter.start()
      const engine = engineOf(adapter)
      await engine.exec(`
        CREATE TABLE duron.claim_test_faults (armed boolean);
        INSERT INTO duron.claim_test_faults VALUES (true);
        CREATE FUNCTION duron.claim_test_fault() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF (SELECT armed FROM duron.claim_test_faults) THEN PERFORM 1 / 0; END IF;
          RETURN NULL;
        END $$;
        CREATE TRIGGER claim_test_fault AFTER UPDATE ON duron.jobs_active
          FOR EACH STATEMENT EXECUTE FUNCTION duron.claim_test_fault();
      `)
      const [id] = await createJobs(adapter, 1, 1)
      const failed = await adapter.fetch({ batch: 1 }).then(
        () => null,
        (error: { cause?: { code?: string } }) => error,
      )
      expect(failed?.cause?.code).toBe('22012')
      const statuses = await engine.query<{ status: string }>(
        'SELECT status FROM duron.jobs_active',
      )
      expect(statuses.rows.map((row) => row.status)).toEqual(['created'])
      await engine.exec('UPDATE duron.claim_test_faults SET armed = false')
      expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([id!])
    } finally {
      await adapter.stop()
    }
  })

  it('keeps customized _fetch override dispatch for Adapter.fetch and Client.fetch', async () => {
    class CountingAdapter extends PGLiteAdapter {
      calls = 0
      protected override async _fetch(options: FetchOptions) {
        this.calls++
        return super._fetch(options)
      }
    }
    const adapter = new CountingAdapter({ connection: ':memory:' })
    const action = defineAction()({
      name: 'claim-override',
      input: z.object({}),
      output: z.object({}),
      handler: async () => ({}),
    })
    const client = new Client({
      database: adapter,
      actions: { claimOverride: action },
      syncPattern: false,
      recoverJobsOnStart: false,
      recoverJobsInterval: 0,
      logger: 'silent',
    })
    try {
      await client.start()
      expect(await adapter.fetch({ batch: 1 })).toEqual([])
      const id = await client.runAction('claimOverride', {})
      expect((await client.fetch({ batchSize: 1 })).map((job) => job.id)).toEqual([id])
      expect(adapter.calls).toBe(2)
    } finally {
      await client.stop()
    }
  })
})

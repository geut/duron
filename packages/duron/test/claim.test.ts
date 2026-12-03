import { describe, expect, it, spyOn } from 'bun:test'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { PGlite } from '@electric-sql/pglite'
import { type SQL, sql } from 'drizzle-orm'
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite'
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator'
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js'
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator'
import pino from 'pino'
import postgres from 'postgres'
import { z } from 'zod'

import { defineAction } from '../src/action.js'
import type { FetchOptions } from '../src/adapters/adapter.js'
import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'
import { getPostgresConnection } from './docker.js'

// ============================================================================
// claim-pglite
// ============================================================================
{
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

  // Owned test-only fault: the claim UPDATE raises SQLSTATE 40001 for the first `failures`
  // attempts (all attempts when null). A sequence counts attempts across rollbacks.
  async function injectSerializationFailures(engine: PGlite, failures: number | null) {
    await engine.exec(`
    CREATE SEQUENCE duron.claim_test_attempts;
    CREATE FUNCTION duron.claim_test_conflict() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('duron.claim_test_attempts') <= ${failures ?? 1_000_000} THEN
        RAISE EXCEPTION 'injected claim conflict' USING ERRCODE = '40001';
      END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER claim_test_conflict AFTER UPDATE ON duron.jobs_active
      FOR EACH STATEMENT EXECUTE FUNCTION duron.claim_test_conflict();
  `)
    return async () => {
      await engine.exec('DROP TRIGGER claim_test_conflict ON duron.jobs_active')
    }
  }

  async function claimAttempts(engine: PGlite): Promise<number> {
    const rows = await engine.query<{ value: string }>(
      'SELECT last_value::text AS value FROM duron.claim_test_attempts',
    )
    return Number(rows.rows[0]!.value)
  }

  function captureLogs() {
    const entries: Array<Record<string, any>> = []
    const logger = pino(
      { level: 'debug' },
      { write: (line: string) => entries.push(JSON.parse(line)) },
    )
    return {
      logger,
      at: (level: number) => entries.filter((entry) => entry['level'] === level),
      conflicts: () => entries.filter((entry) => /claim conflict/.test(entry['msg'])),
    }
  }

  function sqlState(error: unknown): unknown {
    const value = error as { code?: unknown; cause?: { code?: unknown } } | null
    return value?.code ?? value?.cause?.code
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
    }, 20_000)

    it('rolls back a claim statement error and reuses the engine for the next claim', async () => {
      const adapter = new PGLiteAdapter({ connection: ':memory:' })
      adapter.setId('claim-pglite')
      try {
        await adapter.start()
        const engine = engineOf(adapter)
        await engine.exec(`
        CREATE TABLE duron.claim_test_faults (armed boolean);
        INSERT INTO duron.claim_test_faults VALUES (true);
        CREATE SEQUENCE duron.claim_test_attempts;
        CREATE FUNCTION duron.claim_test_fault() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM nextval('duron.claim_test_attempts');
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
        // Only a 40001 conflict is retried: any other statement error surfaces after one attempt.
        expect(await claimAttempts(engine)).toBe(1)
        const statuses = await engine.query<{ status: string }>(
          'SELECT status FROM duron.jobs_active',
        )
        expect(statuses.rows.map((row) => row.status)).toEqual(['created'])
        await engine.exec('UPDATE duron.claim_test_faults SET armed = false')
        expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([id!])
      } finally {
        await adapter.stop()
      }
    }, 20_000)

    it('retries a 40001 claim conflict in a fresh transaction and claims the job once', async () => {
      const adapter = new PGLiteAdapter({ connection: ':memory:' })
      adapter.setId('claim-pglite')
      const logs = captureLogs()
      adapter.setLogger(logs.logger)
      try {
        await adapter.start()
        const engine = engineOf(adapter)
        await injectSerializationFailures(engine, 2)
        const [id] = await createJobs(adapter, 1, 1)
        expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([id!])
        expect(await claimAttempts(engine)).toBe(3)
        // Each retried conflict is logged at debug level; nothing is logged at error level.
        const conflicts = logs.conflicts()
        expect(conflicts.map((entry) => [entry['level'], entry['attempt']])).toEqual([
          [20, 1],
          [20, 2],
        ])
        expect(conflicts.every((entry) => sqlState(entry['err']) === '40001')).toBe(true)
        expect(logs.at(50)).toEqual([])
        // Claimed exactly once: one active row, and no further claim finds it.
        const statuses = await engine.query<{ status: string }>(
          'SELECT status FROM duron.jobs_active',
        )
        expect(statuses.rows.map((row) => row.status)).toEqual(['active'])
        expect(await adapter.fetch({ batch: 1 })).toEqual([])
      } finally {
        await adapter.stop()
      }
    }, 20_000)

    it('surfaces a persistent 40001 after 5 backed-off retries and claims nothing', async () => {
      const adapter = new PGLiteAdapter({ connection: ':memory:' })
      adapter.setId('claim-pglite')
      const logs = captureLogs()
      adapter.setLogger(logs.logger)
      try {
        await adapter.start()
        const engine = engineOf(adapter)
        const disarm = await injectSerializationFailures(engine, null)
        const [id] = await createJobs(adapter, 1, 1)
        const failed = await adapter.fetch({ batch: 1 }).then(
          () => null,
          (error: unknown) => error,
        )
        expect(sqlState(failed)).toBe('40001')
        // One attempt plus 5 retries; the final failure is not logged as a retried conflict.
        expect(await claimAttempts(engine)).toBe(6)
        const conflicts = logs.conflicts()
        expect(conflicts.map((entry) => entry['attempt'])).toEqual([1, 2, 3, 4, 5])
        // Exponential full-jitter backoff: retry n waits 1..min(160, 5 * 2^n) ms.
        const ceilings = [10, 20, 40, 80, 160]
        expect(
          conflicts.every(
            (entry, index) => entry['delay'] >= 1 && entry['delay'] <= ceilings[index]!,
          ),
        ).toBe(true)
        expect(logs.at(50).map((entry) => entry['msg'])).toEqual(['Error in Adapter.fetch()'])
        const statuses = await engine.query<{ status: string }>(
          'SELECT status FROM duron.jobs_active',
        )
        expect(statuses.rows.map((row) => row.status)).toEqual(['created'])
        await disarm()
        expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([id!])
      } finally {
        await adapter.stop()
      }
    }, 20_000)

    for (const when of ['before', 'during'] as const) {
      it(`starts no claim retry once stop has begun ${when} the retry delay`, async () => {
        const adapter = new PGLiteAdapter({ connection: ':memory:' })
        adapter.setId('claim-pglite')
        const entries: Array<Record<string, any>> = []
        let stopping: Promise<boolean> | undefined
        adapter.setLogger(
          pino(
            { level: 'debug' },
            {
              write: (line: string) => {
                const entry = JSON.parse(line)
                entries.push(entry)
                // 'during': stop begins right after the conflict is logged, inside the delay.
                if (when === 'during' && /claim conflict/.test(entry['msg'])) {
                  stopping ??= adapter.stop()
                }
              },
            },
          ),
        )
        try {
          await adapter.start()
          const engine = engineOf(adapter)
          await injectSerializationFailures(engine, 1)
          await createJobs(adapter, 1, 1)
          // Count claim attempts in-process: stop closes the engine once the claim settles.
          const target = adapter as unknown as { _claim: (batch: number) => Promise<unknown> }
          const attempt = target._claim.bind(adapter)
          let attempts = 0
          target._claim = (batch) => {
            attempts++
            return attempt(batch)
          }
          const claim = adapter.fetch({ batch: 1 })
          // 'before': stop begins while the first attempt runs, before its conflict.
          if (when === 'before') stopping = adapter.stop()
          const failed = await claim.then(
            () => null,
            (error: unknown) => error,
          )
          // The original conflict surfaces; no second claim transaction began, so the
          // rolled-back attempt left nothing claimed.
          expect(sqlState(failed)).toBe('40001')
          expect(attempts).toBe(1)
          expect(entries.filter((entry) => /claim conflict/.test(entry['msg']))).toHaveLength(
            when === 'during' ? 1 : 0,
          )
          expect(await stopping).toBe(true)
        } finally {
          await adapter.stop()
        }
      }, 20_000)
    }

    // Serial: it pins the global Math.random so the last backoff is its full 160 ms.
    it.serial(
      'stop ends a pending claim-retry delay at once',
      async () => {
        const adapter = new PGLiteAdapter({ connection: ':memory:' })
        adapter.setId('claim-pglite')
        const random = spyOn(Math, 'random').mockReturnValue(0.999)
        let stopping: Promise<boolean> | undefined
        let stopAt = 0
        adapter.setLogger(
          pino(
            { level: 'debug' },
            {
              write: (line: string) => {
                const entry = JSON.parse(line)
                // Stop 20 ms into the 160 ms delay before the 5th retry.
                if (/claim conflict/.test(entry['msg']) && entry['attempt'] === 5) {
                  expect(entry['delay']).toBe(160)
                  setTimeout(() => {
                    stopAt = performance.now()
                    stopping ??= adapter.stop()
                  }, 20)
                }
              },
            },
          ),
        )
        try {
          await adapter.start()
          await injectSerializationFailures(engineOf(adapter), null)
          await createJobs(adapter, 1, 1)
          const failed = await adapter.fetch({ batch: 1 }).then(
            () => null,
            (error: unknown) => error,
          )
          const surfacedAfter = performance.now() - stopAt
          expect(sqlState(failed)).toBe('40001')
          expect(stopAt).toBeGreaterThan(0)
          // The delay ended with the stop, well before its 160 ms.
          expect(surfacedAfter).toBeLessThan(100)
          expect(await stopping).toBe(true)
        } finally {
          random.mockRestore()
          await adapter.stop()
        }
      },
      20_000,
    )

    it('logs a claim conflict surfaced by a normal stop at debug level, not as errors', async () => {
      const adapter = new PGLiteAdapter({ connection: ':memory:' })
      const entries: Array<Record<string, any>> = []
      let client: Client<any, any> | null = null
      let stopRequested = false
      const stopped = Promise.withResolvers<boolean>()
      const logger = pino(
        { level: 'debug' },
        {
          write: (line: string) => {
            const entry = JSON.parse(line)
            entries.push(entry)
            // The first retried conflict of the startup claim: stop the Client now.
            if (/claim conflict/.test(entry['msg']) && !stopRequested) {
              stopRequested = true
              client!.stop().then(stopped.resolve, stopped.reject)
            }
          },
        },
      )
      const action = defineAction()({
        name: 'claim-stop',
        input: z.object({}),
        output: z.object({}),
        handler: async () => ({}),
      })
      // The job exists before start, so the startup claim conflicts (persistent fault).
      client = new Client({
        database: adapter,
        actions: { claimStop: action },
        syncPattern: 'pull',
        pullInterval: 60_000,
        recoverJobsOnStart: false,
        recoverJobsInterval: 0,
        logger,
      })
      adapter.setId('claim-stop')
      expect(await adapter.start()).toBe(true)
      await injectSerializationFailures(engineOf(adapter), null)
      await createJobs(adapter, 1, 1)
      expect(await client.start()).toBe(true)
      expect(await Promise.race([stopped.promise, Bun.sleep(5_000).then(() => 'no stop')])).toBe(
        true,
      )
      // The surfaced conflict is reported at debug level by the adapter and by discovery.
      expect(entries.filter((entry) => entry['level'] >= 50)).toEqual([])
      expect(entries.some((entry) => entry['msg'] === 'Error in Adapter.fetch()')).toBe(true)
      expect(entries.some((entry) => /Background claim failed/.test(entry['msg']))).toBe(true)
    }, 20_000)

    it('keeps a claim failure that stopping did not cause at error level during stop', async () => {
      const adapter = new PGLiteAdapter({ connection: ':memory:' })
      const entries: Array<Record<string, any>> = []
      const logger = pino(
        { level: 'debug' },
        { write: (line: string) => entries.push(JSON.parse(line)) },
      )
      const action = defineAction()({
        name: 'claim-broken',
        input: z.object({}),
        output: z.object({}),
        handler: async () => ({}),
      })
      const client = new Client({
        database: adapter,
        actions: { claimBroken: action },
        syncPattern: 'pull',
        pullInterval: 60_000,
        recoverJobsOnStart: false,
        recoverJobsInterval: 0,
        logger,
      })
      // Fault-injected: the startup claim begins, stop begins while it is in flight, then the
      // claim fails with an error unrelated to stopping (as a broken schema would).
      let stopRequested = false
      const stopped = Promise.withResolvers<boolean>()
      const target = adapter as unknown as { _fetch: (options: FetchOptions) => Promise<unknown> }
      target._fetch = async () => {
        if (!stopRequested) {
          stopRequested = true
          client.stop().then(stopped.resolve, stopped.reject)
        }
        await Bun.sleep(10)
        throw new Error('injected unrelated claim failure')
      }
      expect(await client.start()).toBe(true)
      expect(await Promise.race([stopped.promise, Bun.sleep(5_000).then(() => 'no stop')])).toBe(
        true,
      )
      const errors = entries.filter((entry) => entry['level'] >= 50).map((entry) => entry['msg'])
      expect(errors).toContain('Error in Adapter.fetch()')
      expect(errors.some((msg) => /Background claim failed/.test(msg))).toBe(true)
    }, 20_000)

    it('does not pause Client discovery for a single claim conflict', async () => {
      const adapter = new PGLiteAdapter({ connection: ':memory:' })
      const logs = captureLogs()
      let ran = 0
      const action = defineAction()({
        name: 'claim-conflict',
        input: z.object({}),
        output: z.object({}),
        handler: async () => {
          ran++
          return {}
        },
      })
      const client = new Client({
        database: adapter,
        actions: { claimConflict: action },
        syncPattern: 'push',
        // A discovery failure would pause every trigger for this long.
        pullInterval: 60_000,
        recoverJobsOnStart: false,
        recoverJobsInterval: 0,
        logger: logs.logger,
      })
      try {
        await client.start()
        await injectSerializationFailures(engineOf(adapter), 1)
        const id = await client.runAction('claimConflict', {})
        const end = performance.now() + 5_000
        while ((await adapter.getJobStatus(id))?.status !== 'completed') {
          if (performance.now() >= end) throw new Error('job was not claimed after one conflict')
          await Bun.sleep(10)
        }
        expect(ran).toBe(1)
        expect(logs.conflicts()).toHaveLength(1)
        expect(logs.at(50)).toEqual([])
      } finally {
        await client.stop()
      }
    }, 15_000)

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
    }, 20_000)
  })
}

// ============================================================================
// claim-selection
// ============================================================================
{
  // Seeded SQL fixtures: preserve the existing claim selection rules through the
  // public Adapter.fetch. Assertions compare selected ID sets, never RETURNING order.

  type Row = {
    id: number
    action?: string
    group?: string
    status?: 'created' | 'active' | 'completed'
    expires?: 'past' | 'future' | null
    created: number
    limit: number
    /** The action concurrency limit (`action_concurrency_limit`); null or absent: no limit. */
    actionLimit?: number | null
  }

  const expiresAt: Record<NonNullable<Row['expires']> | 'none', SQL> = {
    past: sql`now() - interval '1 hour'`,
    future: sql`now() + interval '1 hour'`,
    none: sql`NULL`,
  }

  const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`

  const fixtures: Array<{ name: string; batch: number; rows: Row[]; claimed: number[] }> = [
    {
      name: 'latest unexpired row supplies the limit, ignoring a newer expired row',
      batch: 10,
      rows: [
        { id: 1, created: 1, limit: 1 },
        { id: 2, created: 2, limit: 3, expires: 'future' },
        { id: 3, created: 3, limit: 1, status: 'completed', expires: 'past' },
      ],
      claimed: [1, 2],
    },
    {
      name: 'latest terminal active-storage row still supplies the limit',
      batch: 10,
      rows: [
        { id: 1, created: 1, limit: 5 },
        { id: 2, created: 2, limit: 5 },
        { id: 3, created: 3, limit: 1, status: 'completed' },
      ],
      claimed: [1],
    },
    {
      name: 'created_at ties for the latest row resolve by descending id',
      batch: 10,
      rows: [
        { id: 1, created: 1, limit: 5 },
        { id: 2, created: 2, limit: 5 },
        { id: 3, created: 3, limit: 2, status: 'completed' },
        { id: 4, created: 3, limit: 1, status: 'completed' },
      ],
      claimed: [1],
    },
    {
      name: 'capacity scope is actionName plus groupKey',
      batch: 10,
      rows: [
        {
          id: 1,
          action: 'x',
          group: 'g',
          created: 1,
          limit: 1,
          status: 'active',
          expires: 'future',
        },
        { id: 2, action: 'x', group: 'g', created: 2, limit: 1 },
        { id: 3, action: 'y', group: 'g', created: 3, limit: 1 },
        { id: 4, action: 'x', group: 'h', created: 4, limit: 1 },
      ],
      claimed: [3, 4],
    },
    {
      name: 'a batch takes the globally oldest eligible jobs across groups',
      batch: 3,
      rows: [
        { id: 1, group: 'g1', created: 1, limit: 5 },
        { id: 2, group: 'g2', created: 2, limit: 5 },
        { id: 3, group: 'g1', created: 3, limit: 5 },
        { id: 4, group: 'g2', created: 4, limit: 5 },
        { id: 5, group: 'g1', created: 5, limit: 5 },
      ],
      claimed: [1, 2, 3],
    },
    {
      name: 'older jobs of a full group do not block a younger job of a free group',
      batch: 1,
      rows: [
        { id: 1, group: 'full', created: 1, limit: 1, status: 'active', expires: 'future' },
        ...[2, 3, 4, 5, 6].map((n) => ({ id: n, group: 'full', created: n, limit: 1 })),
        { id: 7, group: 'free', created: 7, limit: 1 },
      ],
      claimed: [7],
    },
    {
      name: 'older jobs beyond their group slots do not take batch room from younger groups',
      batch: 3,
      rows: [
        ...[1, 2, 3, 4, 5].map((n) => ({ id: n, group: 'g1', created: n, limit: 2 })),
        { id: 6, group: 'g2', created: 6, limit: 2 },
        { id: 7, group: 'g2', created: 7, limit: 2 },
      ],
      claimed: [1, 2, 6],
    },
    {
      name: 'null-expiry active jobs count toward capacity and expired active jobs do not',
      batch: 10,
      rows: [
        { id: 1, created: 1, limit: 2, status: 'active', expires: null },
        { id: 2, created: 2, limit: 2, status: 'active', expires: 'past' },
        { id: 3, created: 3, limit: 2 },
        { id: 4, created: 4, limit: 2 },
      ],
      claimed: [3],
    },
    {
      name: 'an expired created job remains a claim candidate',
      batch: 10,
      rows: [
        { id: 1, created: 1, limit: 5, expires: 'past' },
        { id: 2, created: 2, limit: 5, expires: 'future' },
      ],
      claimed: [1, 2],
    },
    {
      name: 'the action limit caps the jobs of an action across its groups',
      batch: 10,
      rows: [
        { id: 1, group: 'g1', created: 1, limit: 5, actionLimit: 3, status: 'active' },
        ...[2, 3, 4].map((n) => ({ id: n, group: 'g1', created: n, limit: 5, actionLimit: 3 })),
        ...[5, 6, 7].map((n) => ({ id: n, group: 'g2', created: n, limit: 5, actionLimit: 3 })),
      ],
      claimed: [2, 3],
    },
    {
      name: 'a job needs room in both its group and its action',
      batch: 10,
      rows: [
        ...[1, 2, 3].map((n) => ({ id: n, group: 'g1', created: n, limit: 1, actionLimit: 3 })),
        ...[4, 5, 6].map((n) => ({ id: n, group: 'g2', created: n, limit: 1, actionLimit: 3 })),
      ],
      claimed: [1, 4],
    },
    {
      name: 'older jobs of an action at its limit do not block a younger job of another action',
      batch: 1,
      rows: [
        { id: 1, action: 'x', created: 1, limit: 5, actionLimit: 1, status: 'active' },
        ...[2, 3, 4].map((n) => ({ id: n, action: 'x', created: n, limit: 5, actionLimit: 1 })),
        { id: 5, action: 'y', created: 5, limit: 5, actionLimit: 1 },
      ],
      claimed: [5],
    },
    {
      name: 'the latest unexpired job of the action supplies the action limit',
      batch: 10,
      rows: [
        { id: 1, group: 'g1', created: 1, limit: 5, actionLimit: 5 },
        { id: 2, group: 'g2', created: 2, limit: 5, actionLimit: 5 },
        { id: 3, group: 'g1', created: 3, limit: 5, actionLimit: 1, status: 'completed' },
        {
          id: 4,
          group: 'g2',
          created: 4,
          limit: 5,
          actionLimit: 5,
          status: 'completed',
          expires: 'past',
        },
      ],
      claimed: [1],
    },
    {
      name: 'a latest job without an action limit lifts the limit',
      batch: 10,
      rows: [
        { id: 1, created: 1, limit: 5, actionLimit: 1 },
        { id: 2, created: 2, limit: 5, actionLimit: 1 },
        { id: 3, created: 3, limit: 5, actionLimit: null },
      ],
      claimed: [1, 2, 3],
    },
    {
      name: 'expired active jobs do not count toward the action limit',
      batch: 10,
      rows: [
        { id: 1, group: 'g1', created: 1, limit: 5, actionLimit: 2, status: 'active' },
        {
          id: 2,
          group: 'g2',
          created: 2,
          limit: 5,
          actionLimit: 2,
          status: 'active',
          expires: 'past',
        },
        { id: 3, group: 'g1', created: 3, limit: 5, actionLimit: 2 },
        { id: 4, group: 'g2', created: 4, limit: 5, actionLimit: 2 },
      ],
      claimed: [3],
    },
  ]

  function runClaimSelectionTests(factory: AdapterFactory) {
    describe(`Claim selection with ${factory.name}`, () => {
      for (const fixture of fixtures) {
        it(fixture.name, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter
          adapter.setId('claim-selection')
          const db = (adapter as unknown as { db: { execute: (query: SQL) => Promise<unknown> } })
            .db
          try {
            await adapter.start()
            for (const row of fixture.rows) {
              const expires = expiresAt[row.expires ?? 'none']
              await db.execute(sql`
              INSERT INTO duron.jobs_active (id, action_name, group_key, status, checksum,
                timeout_ms, expires_at, client_id, concurrency_limit, concurrency_step_limit,
                action_concurrency_limit, created_at)
              VALUES (${id(row.id)}, ${row.action ?? 'x'}, ${row.group ?? 'g'},
                ${row.status ?? 'created'}, 'claim-selection', 60000, ${expires},
                ${row.status === 'active' ? 'other-client' : null}, ${row.limit}, 1,
                ${row.actionLimit ?? null}, timestamptz '2026-01-01T00:00:00Z' + ${row.created} * interval '1 second')
            `)
            }
            const jobs = await adapter.fetch({ batch: fixture.batch })
            expect(jobs.map((job) => job.id).toSorted()).toEqual(fixture.claimed.map(id))
          } finally {
            // A failed stop retains the database rather than dropping it.
            await adapter.stop()
            await instance.deleteDb()
          }
        })
      }
    })
  }

  runClaimSelectionTests(pgliteFactory)
  // oxlint-disable-next-line useLiteralKeys
  if (process.env['POSTGRES_TEST'] === 'true') {
    runClaimSelectionTests(postgresFactory)
  }
}

// ============================================================================
// claim-lock-migration
// ============================================================================
{
  // The claim lock migration applies to a database that already ran the earlier migrations
  // and holds jobs: it adds the empty claim_lock table, keeps the jobs, and claims work.

  const MIGRATIONS = join(import.meta.dirname, '..', 'migrations', 'postgres')
  const CLAIM_LOCK_MIGRATION = '20261202120334_silent_thunderbolt'
  const MIGRATION_CONFIG = { migrationsTable: 'migrations', migrationsSchema: 'duron' }

  // A copy of the migrations folder without the claim lock migration and the later ones.
  async function earlierMigrations(): Promise<{ folder: string; remove: () => Promise<void> }> {
    const root = await mkdtemp(join(tmpdir(), 'duron-migrations-'))
    const folder = join(root, 'postgres')
    const names = (await readdir(MIGRATIONS)).filter((name) => name < CLAIM_LOCK_MIGRATION)
    expect(names.length).toBeGreaterThan(0)
    for (const name of names)
      await cp(join(MIGRATIONS, name), join(folder, name), { recursive: true })
    return { folder, remove: () => rm(root, { recursive: true, force: true }) }
  }

  // Start applies every pending migration: the claim lock migration and any later one.
  const allMigrations = async () =>
    (await readdir(MIGRATIONS)).filter((name) => /^\d{14}_/.test(name)).length

  const insertJob = sql`
  INSERT INTO duron.jobs_active (action_name, group_key, checksum, timeout_ms,
    concurrency_limit, concurrency_step_limit)
  VALUES ('upgrade-action', 'upgrade-group', 'upgrade', 60000, 1, 1)
  RETURNING id`
  const claimLockExists = sql`SELECT to_regclass('duron.claim_lock') IS NOT NULL AS present`
  const appliedMigrations = sql`SELECT count(*)::int AS count FROM duron.migrations`

  function rowsOf(result: unknown): Array<Record<string, unknown>> {
    return Array.isArray(result)
      ? [...result]
      : (result as { rows: Array<Record<string, unknown>> }).rows
  }

  describe('Claim lock migration with pglite', () => {
    it('applies on an existing database with jobs', async () => {
      const earlier = await earlierMigrations()
      const dataDir = await mkdtemp(join(tmpdir(), 'duron-pglite-'))
      try {
        const old = drizzlePglite({ connection: dataDir })
        await migratePglite(old, { migrationsFolder: earlier.folder, ...MIGRATION_CONFIG })
        expect(rowsOf(await old.execute(claimLockExists))[0]!['present']).toBe(false)
        const id = rowsOf(await old.execute(insertJob))[0]!['id'] as string
        await old.$client.close()

        const adapter = new PGLiteAdapter({ connection: dataDir, migrateOnStart: true })
        adapter.setId('upgrade-adapter')
        await adapter.start()
        try {
          const db = (
            adapter as unknown as { db: { execute: (query: unknown) => Promise<unknown> } }
          ).db
          expect(rowsOf(await db.execute(claimLockExists))[0]!['present']).toBe(true)
          expect(rowsOf(await db.execute(appliedMigrations))[0]!['count']).toBe(
            await allMigrations(),
          )
          expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([id])
        } finally {
          await adapter.stop()
        }
      } finally {
        await rm(dataDir, { recursive: true, force: true })
        await earlier.remove()
      }
    }, 30_000)
  })

  if (process.env['POSTGRES_TEST'] === 'true') {
    describe('Claim lock migration with postgres', () => {
      it('applies on an existing database with jobs', async () => {
        const earlier = await earlierMigrations()
        const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
        const client = postgres(CONNECTION_URL, { max: 1, onnotice: () => undefined })
        try {
          const old = drizzlePostgres({ client })
          await migratePostgres(old, { migrationsFolder: earlier.folder, ...MIGRATION_CONFIG })
          expect(rowsOf(await old.execute(claimLockExists))[0]!['present']).toBe(false)
          const id = rowsOf(await old.execute(insertJob))[0]!['id'] as string

          const adapter = new PostgresAdapter({ connection: CONNECTION_URL, migrateOnStart: true })
          adapter.setId('upgrade-adapter')
          await adapter.start()
          try {
            expect(rowsOf(await old.execute(claimLockExists))[0]!['present']).toBe(true)
            expect(rowsOf(await old.execute(appliedMigrations))[0]!['count']).toBe(
              await allMigrations(),
            )
            expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([id])
          } finally {
            await adapter.stop()
          }
        } finally {
          await client.end({ timeout: 5 })
          await deleteDb()
          await earlier.remove()
        }
      }, 30_000)
    })
  }
}

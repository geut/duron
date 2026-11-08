import { expect, it } from 'bun:test'

import { sql, type SQL } from 'drizzle-orm'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

type NativePruneAdapter = Adapter & { db: { execute: (query: SQL) => Promise<unknown> } }

async function archived(adapter: Adapter, name: string): Promise<string> {
  const id = await adapter.createJob({
    queue: 'prune-batches',
    groupKey: name,
    input: { name },
    timeoutMs: 60_000,
    checksum: name,
    concurrencyLimit: 1,
    concurrencyStepLimit: 1,
  })
  expect(id).toBeDefined()
  expect(await adapter.cancelJob({ jobId: id! })).toBe(true)
  return id!
}

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  it(`${factory.name} direct prune preserves exact cutoffs, batch bounds, counts and validation`, async () => {
    const { adapter: publicAdapter, deleteDb } = await factory.create()
    const adapter = publicAdapter as NativePruneAdapter
    adapter.setId('prune-cutoffs')
    try {
      expect(await adapter.start()).toBe(true)
      const oldA = await archived(adapter, 'old-a')
      const oldB = await archived(adapter, 'old-b')
      const boundary = await archived(adapter, 'boundary')
      const fresh = await archived(adapter, 'fresh')
      // Native fixture dates, not a clock change or public-only precision claim.
      await adapter.db.execute(
        sql`UPDATE duron.jobs_archive SET finished_at = '1999-01-01' WHERE id IN (${oldA}, ${oldB})`,
      )
      await adapter.db.execute(
        sql`UPDATE duron.jobs_archive SET finished_at = '2020-01-01' WHERE id = ${boundary}`,
      )
      await adapter.db.execute(
        sql`UPDATE duron.jobs_archive SET finished_at = '2099-01-01' WHERE id = ${fresh}`,
      )
      expect(
        await adapter.pruneArchive({
          olderThan: new Date('2020-01-01'),
          batchSize: 1,
          maxBatches: 1,
        }),
      ).toBe(1)
      expect((await adapter.getArchiveStats()).jobsCount).toBe(3)
      expect(
        await adapter.pruneArchive({
          olderThan: new Date('2020-01-01'),
          batchSize: 1,
          maxBatches: 10,
        }),
      ).toBe(1)
      expect((await adapter.getArchiveStats()).jobsCount).toBe(2)
      expect(await adapter.getJobById(oldA)).toBeNull()
      expect(await adapter.getJobById(oldB)).toBeNull()
      expect(await adapter.getJobById(boundary)).not.toBeNull()
      expect(await adapter.getJobById(fresh)).not.toBeNull()
      expect((await adapter.getArchiveStats()).lastPrunedAt).toBeNull()
      await expect(adapter.pruneArchive({ olderThan: 'not-a-duration' })).rejects.toThrow()
      // Existing numeric options are not positive-only: preserve their no-work
      // behavior rather than inventing stricter validation in this coordination fix.
      expect(await adapter.pruneArchive({ olderThan: '1d', batchSize: 0 })).toBe(0)
      expect(await adapter.pruneArchive({ olderThan: '1d', maxBatches: -1 })).toBe(0)
      await expect(adapter.pruneArchive({ olderThan: '1d', batchSize: NaN })).rejects.toThrow()
      expect((await adapter.getArchiveStats()).jobsCount).toBe(2)
    } finally {
      await adapter.stop()
      await deleteDb()
    }
  }, 20_000)

  it(`${factory.name} a real later-batch failure preserves the earlier committed DELETE`, async () => {
    const { adapter: publicAdapter, deleteDb } = await factory.create()
    const adapter = publicAdapter as NativePruneAdapter
    adapter.setId('prune-partial-commit')
    try {
      expect(await adapter.start()).toBe(true)
      const oldA = await archived(adapter, 'partial-a')
      const oldB = await archived(adapter, 'partial-b')
      const fresh = await archived(adapter, 'partial-fresh')
      await adapter.db.execute(
        sql`UPDATE duron.jobs_archive SET finished_at = '1999-01-01' WHERE id IN (${oldA}, ${oldB})`,
      )
      await adapter.db.execute(
        sql`UPDATE duron.jobs_archive SET finished_at = '2099-01-01' WHERE id = ${fresh}`,
      )
      await adapter.db.execute(sql`CREATE TABLE duron.prune_test_counter (n integer NOT NULL)`)
      await adapter.db.execute(sql`INSERT INTO duron.prune_test_counter VALUES (0)`)
      await adapter.db.execute(sql`
        CREATE FUNCTION duron.fail_second_prune() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE attempted integer;
        BEGIN
          UPDATE duron.prune_test_counter SET n = n + 1 RETURNING n INTO attempted;
          IF attempted > 1 THEN
            RAISE EXCEPTION 'injected second prune batch' USING ERRCODE = 'P0001';
          END IF;
          RETURN OLD;
        END $$
      `)
      await adapter.db.execute(sql`
        CREATE TRIGGER fail_second_prune BEFORE DELETE ON duron.jobs_archive
        FOR EACH ROW EXECUTE FUNCTION duron.fail_second_prune()
      `)
      const failure = await adapter
        .pruneArchive({ olderThan: new Date('2020-01-01'), batchSize: 1, maxBatches: 10 })
        .catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).cause).toMatchObject({
        code: 'P0001',
        message: 'injected second prune batch',
      })
      expect((await adapter.getArchiveStats()).jobsCount).toBe(2)
      expect(await adapter.getJobById(fresh)).not.toBeNull()
      await adapter.db.execute(sql`DROP TRIGGER fail_second_prune ON duron.jobs_archive`)
      // This is a new explicit public call, not an automatic replay of failure.
      expect(
        await adapter.pruneArchive({
          olderThan: new Date('2020-01-01'),
          batchSize: 1,
          maxBatches: 10,
        }),
      ).toBe(1)
      expect((await adapter.getArchiveStats()).jobsCount).toBe(1)
      expect(await adapter.getJobById(fresh)).not.toBeNull()
    } finally {
      await adapter.stop()
      await deleteDb()
    }
  }, 20_000)
}

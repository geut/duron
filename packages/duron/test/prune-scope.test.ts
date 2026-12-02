import { expect, it } from 'bun:test'

import postgres from 'postgres'

import type { PruneArchiveOptions } from '../src/adapters/adapter.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { getPostgresConnection } from './docker.js'

async function eventually(check: () => Promise<void>, timeout = 5_000): Promise<void> {
  const deadline = performance.now() + timeout
  for (;;) {
    try {
      await check()
      return
    } catch (error) {
      if (performance.now() >= deadline) throw error
      await Bun.sleep(10)
    }
  }
}

class ScopePrune extends PostgresAdapter {
  hold = Promise.resolve()
  calls = 0
  contentions = 0
  protected override async _acquirePruneLock(): Promise<boolean> {
    const acquired = await super._acquirePruneLock()
    if (!acquired) this.contentions++
    return acquired
  }
  protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
    this.calls++
    await this.hold
    return super._pruneArchive(options)
  }
}

if (process.env['POSTGRES_TEST'] === 'true') {
  it('each schema has its own prune key, another database proceeds, and direct prune stays outside coordination', async () => {
    const first = await getPostgresConnection()
    const other = await getPostgresConnection()
    const release = Promise.withResolvers<void>()
    const pruneArchive = { olderThan: new Date('2099-01-01'), intervalMs: 30 }
    const owner = new ScopePrune({ connection: first.CONNECTION_URL, pruneArchive })
    owner.hold = release.promise
    owner.setId('schema-owner')
    const otherSchema = new ScopePrune({
      connection: first.CONNECTION_URL,
      schema: 'prune_other',
      migrateOnStart: false,
      pruneArchive,
    })
    otherSchema.setId('schema-other')
    // Same schema as the owner, no scheduled pruning: only direct calls.
    const direct = new ScopePrune({ connection: first.CONNECTION_URL, migrateOnStart: false })
    direct.setId('schema-direct')
    const independent = new ScopePrune({ connection: other.CONNECTION_URL, pruneArchive })
    independent.setId('database-independent')
    const observer = postgres(first.CONNECTION_URL, { max: 1 })
    try {
      expect(await owner.start()).toBe(true)
      // The owner holds its schema's prune key while its scheduled pass waits.
      await eventually(async () => expect(owner.calls).toBe(1))
      const jobId = await owner.createJob({
        queue: 'schema-prune',
        groupKey: 'one',
        input: {},
        timeoutMs: 60_000,
        checksum: 'scope',
        concurrencyLimit: 1,
        concurrencyStepLimit: 1,
      })
      expect(jobId).toBeDefined()
      expect(await owner.cancelJob({ jobId: jobId! })).toBe(true)
      // Native custom-schema fixture, not a claim of custom-schema migrations.
      await observer`CREATE SCHEMA prune_other`
      await observer`CREATE TABLE prune_other.clients (LIKE duron.clients INCLUDING ALL)`
      await observer`CREATE TABLE prune_other.jobs_archive (LIKE duron.jobs_archive INCLUDING ALL)`
      await observer`CREATE TABLE prune_other.job_steps_archive (LIKE duron.job_steps_archive INCLUDING ALL)`
      await observer`INSERT INTO prune_other.jobs_archive SELECT * FROM duron.jobs_archive`
      // Another schema's scheduled pruning does not wait for the owner's key.
      expect(await otherSchema.start()).toBe(true)
      await eventually(async () =>
        expect((await otherSchema.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date),
      )
      expect(otherSchema.contentions).toBe(0)
      expect((await otherSchema.getArchiveStats()).jobsCount).toBe(0)
      expect(await independent.start()).toBe(true)
      await eventually(async () =>
        expect((await independent.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date),
      )
      expect(owner.calls).toBe(1)
      // Direct calls reach the actual override/super and preserve counts, despite the
      // owner's currently held scheduled key for the same schema.
      expect(await direct.start()).toBe(true)
      expect(
        await direct.pruneArchive({
          olderThan: new Date('2099-01-01'),
          batchSize: 1,
          maxBatches: 1,
        }),
      ).toBe(1)
      expect(direct.calls).toBe(1)
      expect((await direct.getArchiveStats()).lastPrunedAt).toBeNull()
      release.resolve()
      await eventually(async () =>
        expect((await owner.getArchiveStats()).lastPrunedAt).toBeInstanceOf(Date),
      )
      expect((await owner.getArchiveStats()).jobsCount).toBe(0)
      expect(await owner.stop()).toBe(true)
      expect(await otherSchema.stop()).toBe(true)
      expect(await direct.stop()).toBe(true)
      expect(await independent.stop()).toBe(true)
      await eventually(async () => {
        expect(
          await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname IN (${new URL(first.CONNECTION_URL).pathname.slice(1)}, ${new URL(other.CONNECTION_URL).pathname.slice(1)})
            AND backend_type = 'client backend'
            AND pid <> pg_backend_pid()
        `,
        ).toHaveLength(0)
      })
    } finally {
      release.resolve()
      await Promise.allSettled([
        owner.stop(),
        otherSchema.stop(),
        direct.stop(),
        independent.stop(),
      ])
      await observer.end({ timeout: 5 })
      await first.deleteDb()
      await other.deleteDb()
    }
  }, 25_000)

  it('without retention the public adapter allocates no lock client and direct pruning still works', async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    const adapter = new ScopePrune({ connection: CONNECTION_URL })
    adapter.setId('opt-out')
    const observer = postgres(CONNECTION_URL, { max: 1 })
    try {
      expect(await adapter.start()).toBe(true)
      await Bun.sleep(100)
      expect(adapter.calls).toBe(0)
      expect((adapter as unknown as { pruneLock?: unknown }).pruneLock).toBeUndefined()
      expect(
        await observer`
        SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
      `,
      ).toHaveLength(2)
      expect(
        await observer`
        SELECT pid FROM pg_locks WHERE locktype = 'advisory'
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      `,
      ).toHaveLength(0)
      const id = await adapter.createJob({
        queue: 'manual-prune',
        groupKey: 'one',
        input: {},
        timeoutMs: 60_000,
        checksum: 'manual',
        concurrencyLimit: 1,
        concurrencyStepLimit: 1,
      })
      expect(id).toBeDefined()
      expect(await adapter.cancelJob({ jobId: id! })).toBe(true)
      expect(
        await adapter.pruneArchive({
          olderThan: new Date('2099-01-01'),
          batchSize: 1,
          maxBatches: 1,
        }),
      ).toBe(1)
      expect(adapter.calls).toBe(1)
      expect((adapter as unknown as { pruneLock?: unknown }).pruneLock).toBeUndefined()
      expect((await adapter.getArchiveStats()).lastPrunedAt).toBeNull()
      expect(await adapter.stop()).toBe(true)
    } finally {
      await adapter.stop().catch(() => undefined)
      await observer.end({ timeout: 5 })
      await deleteDb()
    }
  }, 20_000)
}

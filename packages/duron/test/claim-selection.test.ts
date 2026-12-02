import { describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'

import { type AdapterFactory, pgliteFactory, postgresFactory } from './adapters.js'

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
      { id: 1, action: 'x', group: 'g', created: 1, limit: 1, status: 'active', expires: 'future' },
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
]

function runClaimSelectionTests(factory: AdapterFactory) {
  describe(`Claim selection with ${factory.name}`, () => {
    for (const fixture of fixtures) {
      it(fixture.name, async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        adapter.setId('claim-selection')
        const db = (adapter as unknown as { db: { execute: (query: SQL) => Promise<unknown> } }).db
        try {
          await adapter.start()
          for (const row of fixture.rows) {
            const expires = expiresAt[row.expires ?? 'none']
            await db.execute(sql`
              INSERT INTO duron.jobs_active (id, action_name, group_key, status, checksum,
                timeout_ms, expires_at, client_id, concurrency_limit, concurrency_step_limit,
                created_at)
              VALUES (${id(row.id)}, ${row.action ?? 'x'}, ${row.group ?? 'g'},
                ${row.status ?? 'created'}, 'claim-selection', 60000, ${expires},
                ${row.status === 'active' ? 'other-client' : null}, ${row.limit}, 1,
                timestamptz '2026-01-01T00:00:00Z' + ${row.created} * interval '1 second')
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

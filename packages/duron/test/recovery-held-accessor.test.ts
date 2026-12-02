import { describe, expect, it } from 'bun:test'

import { PGLiteAdapter } from '../src/adapters/postgres/pglite.js'
import type { RecoverJobsOptions } from '../src/adapters/schemas.js'
import { Client } from '../src/client.js'
import { recoverJobsForClient } from '../src/recovery-scope.js'

// A custom adapter's `_recoverJobs` reads the Client's held job ids through the protected
// `_heldJobIds(options)` accessor, so it can apply the same exclusion as the built-in one.

class RecordingAdapter extends PGLiteAdapter {
  seen: Array<readonly string[] | null> = []
  protected override async _recoverJobs(options: RecoverJobsOptions): Promise<number> {
    this.seen.push(this._heldJobIds(options))
    return super._recoverJobs(options)
  }
}

describe('Held job ids for a custom _recoverJobs', () => {
  it('passes the Client held ids, and the defaults of direct calls', async () => {
    const unbound = new RecordingAdapter({ connection: ':memory:' })
    unbound.setId('unbound')
    const bound = new RecordingAdapter({ connection: ':memory:' })
    const client = new Client({
      id: 'bound',
      database: bound,
      syncPattern: false,
      recoverJobsOnStart: false,
      recoverJobsInterval: 0,
      logger: 'silent',
    })
    try {
      await unbound.start()
      await client.start()
      // Direct call on an adapter without a Client: its own id is included entirely.
      await unbound.recoverJobs({ checksums: [] })
      // Direct call on an adapter used by a Client: its own id is skipped (null).
      await bound.recoverJobs({ checksums: [] })
      // The Client's recovery: the ids it holds.
      await recoverJobsForClient(bound, { checksums: [] }, ['held-1', 'held-2'])
      expect(unbound.seen).toEqual([[]])
      expect(bound.seen).toEqual([null, ['held-1', 'held-2']])
    } finally {
      await client.stop()
      await unbound.stop()
    }
  })
})

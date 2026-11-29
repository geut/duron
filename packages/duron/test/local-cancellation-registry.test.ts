import { describe, expect, it } from 'bun:test'

import pino from 'pino'

import { ActionManager } from '../src/action-manager.js'
import { defineAction } from '../src/action.js'
import * as packageRoot from '../src/index.js'
import { lifecycleFor } from '../src/lifecycle.js'
import { inspectLocalCancellation, LocalCancellation } from '../src/local-cancellation.js'

import { pgliteFactory } from './adapters.js'

// Internal seams for issue 12b, labelled "internal": direct use of the non-exported
// LocalCancellation registry and of the internal ActionManager. Public outcomes for the same
// behaviour live in local-cancellation.test.ts; these cover paths the public Client cannot reach
// deterministically (single discovery chain, worker early return after the gate).

async function settledWithin(promise: Promise<unknown>, ms = 20): Promise<boolean> {
  let settled = false
  void promise.then(() => (settled = true))
  await Bun.sleep(ms)
  return settled
}

describe('LocalCancellation registry (internal)', () => {
  it('removes a fetch token from issued fetches and every intent, then releases them', () => {
    const owner = {}
    const registry = new LocalCancellation(owner)
    const token = registry.issueFetch()
    const settleA = registry.beginCancel('a')
    const settleB = registry.beginCancel('b')
    settleA()
    settleB()
    expect(inspectLocalCancellation(owner)?.intents).toEqual([
      { jobId: 'a', pendingWrites: 0, overlapping: 1, queuedItemPending: false },
      { jobId: 'b', pendingWrites: 0, overlapping: 1, queuedItemPending: false },
    ])
    expect(registry.suppressClaim('a', token)).not.toBeNull()
    registry.releaseFetch(token)
    expect(inspectLocalCancellation(owner)).toEqual({ issuedFetches: 0, queued: [], intents: [] })
  })

  it('E3d: a later call on a retained intent reseeds fetches issued after earlier writes settled', () => {
    const registry = new LocalCancellation({})
    registry.markQueued('j')
    registry.beginCancel('j')()
    // Retained by the queued item; a fetch issued now does not join (no write pending).
    const late = registry.issueFetch()
    expect(registry.suppressClaim('j', late)).toBeNull()
    const settle = registry.beginCancel('j')
    expect(registry.suppressClaim('j', late)).not.toBeNull()
    settle()
    registry.releaseFetch(late)
    expect(registry.snapshot().intents).toEqual([
      { jobId: 'j', pendingWrites: 0, overlapping: 0, queuedItemPending: true },
    ])
    expect(registry.startQueued('j')).not.toBeNull()
    expect(registry.snapshot()).toEqual({ issuedFetches: 0, queued: [], intents: [] })
  })

  it('a fetch issued while a write is pending joins that intent only', () => {
    const registry = new LocalCancellation({})
    const settle = registry.beginCancel('pending')
    registry.beginCancel('settled')()
    const token = registry.issueFetch()
    expect(registry.suppressClaim('pending', token)).not.toBeNull()
    expect(registry.suppressClaim('settled', token)).toBeNull()
    expect(registry.suppressClaim('other', token)).toBeNull()
    settle()
    registry.releaseFetch(token)
    expect(registry.snapshot().intents).toEqual([])
  })

  it('a suppressed claim settles only when every overlapping write settled; settle is idempotent', async () => {
    const registry = new LocalCancellation({})
    const token = registry.issueFetch()
    const first = registry.beginCancel('j')
    const second = registry.beginCancel('j')
    const suppressed = registry.suppressClaim('j', token)!
    first()
    first()
    expect(registry.snapshot().intents[0]?.pendingWrites).toBe(1)
    expect(await settledWithin(suppressed)).toBe(false)
    second()
    expect(await settledWithin(suppressed)).toBe(true)
    registry.releaseFetch(token)
    expect(registry.snapshot().intents).toEqual([])
  })

  it('queued consumption releases state once; a started entry is not consumed again', async () => {
    const registry = new LocalCancellation({})
    registry.markQueued('run')
    expect(registry.startQueued('run')).toBeNull()
    expect(await registry.consumeQueued('run')).toBeUndefined()
    registry.markQueued('killed')
    const settle = registry.beginCancel('killed')
    const consumed = registry.consumeQueued('killed')
    expect(registry.snapshot().intents).toEqual([
      { jobId: 'killed', pendingWrites: 1, overlapping: 0, queuedItemPending: false },
    ])
    expect(await settledWithin(consumed)).toBe(false)
    settle()
    await consumed
    expect(registry.snapshot()).toEqual({ issuedFetches: 0, queued: [], intents: [] })
  })

  it('the inspection read is not part of the package root or a public Client member', () => {
    expect('inspectLocalCancellation' in packageRoot).toBe(false)
    expect('LocalCancellation' in packageRoot).toBe(false)
    expect(inspectLocalCancellation({})).toBeUndefined()
  })
})

describe('ActionManager queued-window consumption (internal, real PGLite adapter)', () => {
  it('E2d: an entry dequeued after the lifecycle gate releases its state and starts nothing', async () => {
    const instance = await pgliteFactory.create()
    try {
      let started = 0
      const action = defineAction()({
        name: 'gated',
        handler: async () => {
          started++
          return {}
        },
      })
      const adapter = instance.adapter
      adapter.setId('internal-e2d')
      expect(await adapter.start()).toBe(true)
      const jobId = (await adapter.createJob({
        queue: action.name,
        groupKey: '@default',
        input: {},
        timeoutMs: 60_000,
        checksum: action.checksum,
        concurrencyLimit: 10,
        concurrencyStepLimit: 10,
        description: null,
      }))!
      const [job] = await adapter.fetch({ batch: 1 })
      expect(job!.id).toBe(jobId)

      const owner = {}
      const cancellation = new LocalCancellation(owner)
      const manager = new ActionManager({
        action,
        database: adapter,
        tracer: { startSpan: () => ({}) } as any,
        variables: {},
        logger: pino({ level: 'silent' }),
        concurrencyLimit: 1,
        cancellation,
      })
      // Close the lifecycle gate without stopping this manager (no Client quiesce hook).
      lifecycleFor(adapter).quiesce()
      expect(lifecycleFor(adapter).accepting).toBe(false)

      cancellation.markQueued(jobId)
      const settle = cancellation.beginCancel(jobId)
      // fastq invokes the worker synchronously; it returns early because the gate is closed.
      const queued = manager.push(job!)
      await Bun.sleep(10)
      expect(inspectLocalCancellation(owner)).toEqual({
        issuedFetches: 0,
        queued: [],
        intents: [{ jobId, pendingWrites: 1, overlapping: 0, queuedItemPending: false }],
      })
      // The entry keeps its one local settlement until the overlapping write settles.
      expect(await settledWithin(queued.settled)).toBe(false)
      settle()
      await queued.settled
      await queued.done
      expect(inspectLocalCancellation(owner)).toEqual({
        issuedFetches: 0,
        queued: [],
        intents: [],
      })
      expect(started).toBe(0)
    } finally {
      await instance.adapter.stop().catch(() => undefined)
      await instance.deleteDb()
    }
  })
})

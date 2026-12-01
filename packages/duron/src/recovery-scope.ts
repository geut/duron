import type { Adapter } from './adapters/adapter.js'
import type { RecoverJobsOptions } from './adapters/schemas.js'

/**
 * Internal recovery scope registry: not exported by the package.
 *
 * Adapters used by a Client (at most one Client per adapter; a second Client constructor on
 * a marked adapter throws). A direct `recoverJobs()` call on such an adapter cannot know
 * which of the adapter's own jobs the Client holds locally (claimed, queued, running or
 * finalizing), so it skips the adapter's own id. Only the Client passes its held job ids,
 * through `recoverJobsForClient`; they are not a public `recoverJobs` option.
 *
 * Held job ids: an array means the adapter's own id counts as an unresponsive owner too,
 * except for these jobs; `null` means skip the adapter's own id.
 */
const clientAdapters = new WeakSet<object>()
/** Held ids of a Client recovery, keyed by the options object the Client passed. */
const requested = new WeakMap<object, string[] | null>()
/** Held ids of a recovery, keyed by the parsed options object given to `_recoverJobs`. */
const scoped = new WeakMap<object, string[] | null>()

/** Mark `adapter` as used by a Client. */
export function markClientAdapter(adapter: object): void {
  clientAdapters.add(adapter)
}

/** True when a Client uses `adapter`. */
export function usedByClient(adapter: object): boolean {
  return clientAdapters.has(adapter)
}

/** The Client's recovery: `Adapter.recoverJobs` with the job ids the Client holds locally. */
export function recoverJobsForClient(
  adapter: Adapter,
  options: RecoverJobsOptions,
  heldJobIds: string[] | null,
): Promise<number> {
  const request = { ...options }
  requested.set(request, heldJobIds)
  return adapter.recoverJobs(request)
}

/**
 * Called by `Adapter.recoverJobs`: binds the held ids of this call to its parsed options.
 * A call that did not come from `recoverJobsForClient` uses the adapter's default: skip the
 * own id when a Client uses the adapter, include it entirely otherwise.
 */
export function scopeRecovery(adapter: object, input: object, parsed: object): void {
  scoped.set(parsed, requested.has(input) ? requested.get(input)! : defaultHeld(adapter))
  requested.delete(input)
}

/** The held ids for a `_recoverJobs` call (the adapter's default for unknown options). */
export function heldJobIdsOf(adapter: object, options: object): string[] | null {
  return scoped.has(options) ? scoped.get(options)! : defaultHeld(adapter)
}

function defaultHeld(adapter: object): string[] | null {
  return usedByClient(adapter) ? null : []
}

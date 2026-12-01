/**
 * Internal recovery scope registry: not exported by the package.
 *
 * Adapters used by a Client (at most one Client per adapter; a second Client constructor on
 * a marked adapter throws). A direct `recoverJobs()` call on such an adapter cannot know
 * which of the adapter's own jobs the Client holds locally (claimed, queued, running or
 * finalizing), so it skips the adapter's own id. The Client passes its held job ids itself.
 */
const clientAdapters = new WeakSet<object>()

/** Mark `adapter` as used by a Client. */
export function markClientAdapter(adapter: object): void {
  clientAdapters.add(adapter)
}

/** True when a Client uses `adapter`. */
export function usedByClient(adapter: object): boolean {
  return clientAdapters.has(adapter)
}

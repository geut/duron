// Internal wait-only execution seam. Not exported from the package entrypoints.
// Overrides continue to run through their public methods; unsupported adapters
// retain observer/accounting protection, not a physical cancellation guarantee.
export class WaitReadStopped extends Error {}
export class WaitReadExpired extends Error {}

export class WaitReadBudget {
  readonly startedAt = performance.now()
  stage = 'admission'
  expired = false
  settled = false
  #timer: ReturnType<typeof setTimeout>

  constructor(
    readonly timeout: number,
    readonly eligible: () => boolean,
    readonly onExpiry: () => void,
  ) {
    this.#timer = setTimeout(() => this.expire(), timeout)
  }

  get elapsed(): number {
    return performance.now() - this.startedAt
  }

  expire(): void {
    if (this.expired) return
    this.expired = true
    this.onExpiry()
  }

  remaining(stage: string): number {
    this.stage = stage
    const remaining = Math.floor(this.timeout - this.elapsed)
    if (remaining < 1) this.expire()
    if (this.expired) throw new WaitReadExpired('Wait read budget expired')
    if (!this.eligible()) throw new WaitReadStopped('Wait read no longer eligible')
    return remaining
  }

  finish(): void {
    this.settled = true
    clearTimeout(this.#timer)
    // An overdue callback may not have run (notably during synchronous WASM).
    if (this.elapsed >= this.timeout) this.expire()
  }
}

type Executor = <T>(budget: WaitReadBudget, work: () => Promise<T>) => Promise<T>
const executors = new WeakMap<object, Executor>()

export function registerWaitReadExecutor(adapter: object, executor: Executor): void {
  executors.set(adapter, executor)
}

export function executeWaitRead<T>(
  adapter: object,
  budget: WaitReadBudget,
  work: () => Promise<T>,
): Promise<T> {
  return executors.get(adapter)?.(budget, work) ?? work()
}

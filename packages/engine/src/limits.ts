/** Provider-reported tokens, summed over model calls. */
export interface Usage {
  calls: number
  /** Input tokens that were not cached. */
  input: number
  output: number
  cacheRead: number
  reasoning: number
}

export const noUsage = (): Usage => ({ calls: 0, input: 0, output: 0, cacheRead: 0, reasoning: 0 })

export function addUsage(sum: Usage, u: Usage): void {
  for (const k of Object.keys(sum) as (keyof Usage)[]) sum[k] += u[k]
}

/** A hard limit stopped the run. Never retried. */
export class LimitError extends Error {
  override name = 'LimitError'
}

export interface RunLimits {
  /** Model requests allowed in the whole run, retries included. */
  maxCalls: number
  /** The run stops this long after the limiter is made. */
  deadlineMs: number
  /** Largest output cap any request may carry. */
  maxTokensPerCall: number
}

/** Hard spend limits for one run. Every agent in the run shares one. */
export class Limiter {
  /** Usage of every request in the run, including ones whose agent later failed. */
  readonly total: Usage = noUsage()
  readonly signal: AbortSignal
  readonly limits: RunLimits

  constructor(limits: RunLimits) {
    for (const [k, v] of Object.entries(limits)) if (!(Number.isFinite(v) && v > 0)) throw new Error(`Limit ${k} must be a positive number`)
    this.limits = limits
    this.signal = AbortSignal.timeout(limits.deadlineMs)
  }

  /** Count a request before it is sent, or refuse it. */
  take(maxTokens: number): void {
    this.checkDeadline()
    if (!(maxTokens > 0 && maxTokens <= this.limits.maxTokensPerCall)) throw new LimitError(`output cap ${maxTokens} is over ${this.limits.maxTokensPerCall}`)
    if (this.total.calls >= this.limits.maxCalls) throw new LimitError(`already made ${this.limits.maxCalls} model calls`)
    this.total.calls += 1
  }

  checkDeadline(): void {
    if (this.signal.aborted) throw new LimitError(`${this.limits.deadlineMs / 1000}s deadline reached`)
  }

  /** Add what the provider reported for a request already counted by take(). */
  report(u: Usage): void {
    addUsage(this.total, { ...u, calls: 0 })
  }
}

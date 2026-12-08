import type { Context } from '@deepseek-ai/cordis'

/**
 * Hard spend limits for one dsh process. dsh's agent loop has no step limit, so
 * these are what stops a model that keeps calling tools. Every model request
 * passes the `llm/stream` waterfall (all agents, retries, auxiliary calls).
 */
export interface RunLimits {
  /** Model requests allowed in the whole process, retries included. */
  maxCalls: number
  /** The process exits this long after the plugin loads. */
  deadlineMs: number
  /** Output cap for an agent that sets none (the launcher). */
  defaultMaxTokens: number
  /** Largest output cap any request may carry. */
  maxTokensPerCall: number
  /** Provider routes allowed; anything else is refused before it is sent. */
  providers: string[]
}

/** Exit code when the deadline ends the run. */
export const DEADLINE_EXIT = 124

interface Request {
  provider: string
  maxTokens?: number
}
interface LimitEvents {
  on(event: 'llm/stream', fn: (options: Request, next: () => unknown) => unknown, options: { global: boolean; prepend: boolean }): unknown
  on(event: 'agent/request', fn: (payload: unknown, next: () => Promise<Request>) => Promise<Request>, options: { global: boolean }): unknown
}

export function applyLimits(ctx: Context, limits: RunLimits) {
  const events = ctx as unknown as LimitEvents
  const log = (line: string) => process.stderr.write(`[longform] ${line}\n`)
  let calls = 0

  events.on(
    'agent/request',
    async (_payload, next) => {
      const config = await next()
      return config.maxTokens === undefined ? { ...config, maxTokens: limits.defaultMaxTokens } : config
    },
    { global: true },
  )

  // Throwing here happens before dispatch and is not retried: it fails the agent's turn.
  events.on(
    'llm/stream',
    (options, next) => {
      const refuse = (why: string): never => {
        log(`LIMIT: model call refused: ${why}`)
        throw new Error(`Longform limit: ${why}`)
      }
      if (!limits.providers.includes(options.provider)) refuse(`provider ${options.provider} is not allowed`)
      if (options.maxTokens === undefined || options.maxTokens > limits.maxTokensPerCall) {
        refuse(`output cap ${options.maxTokens ?? 'unset'} is over ${limits.maxTokensPerCall}`)
      }
      if (calls >= limits.maxCalls) refuse(`already made ${limits.maxCalls} model calls`)
      calls += 1
      log(`model call ${calls}/${limits.maxCalls} (${options.provider}, max ${options.maxTokens} output tokens)`)
      return next()
    },
    { global: true, prepend: true },
  )

  const timer = setTimeout(() => {
    log(`LIMIT: ${limits.deadlineMs / 1000}s deadline reached; exiting`)
    process.exit(DEADLINE_EXIT)
  }, limits.deadlineMs)
  timer.unref()
}

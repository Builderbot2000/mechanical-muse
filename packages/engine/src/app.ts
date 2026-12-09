import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { REPO_ROOT } from '../../core/src/index.ts'
import { Budget } from './budget.ts'
import { DeepSeekClient } from './client.ts'
import { Limiter } from './limits.ts'
import type { Host } from './run.ts'
import type { Settings } from './settings.ts'

/** Makes a host for one run, with that run's hard limits. Undefined when paid runs are not allowed. */
export type HostFactory = (settings: Settings, log: (line: string) => void) => Host

export function budgetFor(workspace: string, log: (line: string) => void = () => {}): Budget {
  return new Budget(join(workspace, 'budget.json'), log)
}

/** The DeepSeek key from the repo's .env. It is never shown. */
export function apiKey(): string {
  const env = join(REPO_ROOT, '.env')
  const key = existsSync(env) ? parseEnv(readFileSync(env, 'utf8')).DEEPSEEK_API_KEY : undefined
  if (!key) throw new Error('DEEPSEEK_API_KEY is missing from .env')
  return key
}

/**
 * Hosts for paid runs: DeepSeek's own API, the run's limits from its settings, and the
 * workspace's overall budget. `baseUrl` is for tests only (a fake API on this computer).
 */
export function hostFactory(workspace: string, o: { apiKey: string; baseUrl?: string; retryDelayMs?: number }): HostFactory {
  return (settings, log) => {
    const maxTokensPerCall = Math.max(...Object.values(settings.agents).map((a) => a.maxOutput))
    const limiter = new Limiter({ maxCalls: settings.limits.maxCalls, deadlineMs: settings.limits.minutes * 60_000, maxTokensPerCall })
    const client = new DeepSeekClient({ apiKey: o.apiKey, limiter, budget: budgetFor(workspace, log), log, baseUrl: o.baseUrl, retryDelayMs: o.retryDelayMs })
    return { client, log }
  }
}

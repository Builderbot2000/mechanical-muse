import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

export type Role = 'planner' | 'drafter' | 'continuity' | 'style' | 'reviser' | 'updater'
export const ROLES: readonly Role[] = ['planner', 'drafter', 'continuity', 'style', 'reviser', 'updater']

export interface CapRule {
  glob: string
  maxTokens: number
}

export interface ModelChoice {
  provider?: string
  model?: string
  reasoningEffort?: string
}

export interface LongformConfig {
  /** Safety margin applied to the chars/4 token estimate. */
  tokenMargin: number
  /** Hard size limits, first matching glob wins. */
  caps: CapRule[]
  /** Soft input targets per role (logged, not enforced), except drafter which is hard. */
  budgets: Record<Role, number>
  drafter: {
    tailWords: number
    maxExemplars: number
    /** Scene length asked of the drafter, in words. Unset: the drafter decides. */
    targetWords?: number
  }
  scout: {
    windowWords: number
    maxHitsPerTerm: number
    maxDossierTokens: number
  }
  timeline: {
    /** Entries anchored within this many scenes of the newest stay in timeline.md. */
    windowScenes: number
  }
  revisionRounds: number
  /** Hard cap on output tokens per role call (spend control). */
  maxOutputTokens: Record<Role, number>
  models: Partial<Record<Role, ModelChoice>>
  filter: {
    bannedPath: string
  }
  gates: {
    /** human: ask the author. scripted: auto-answer (tests only). */
    mode: 'human' | 'scripted'
  }
}

export const DEFAULT_CONFIG: LongformConfig = {
  tokenMargin: 0.1,
  caps: [
    { glob: 'outline/book.md', maxTokens: 2000 },
    { glob: 'outline/acts/*.md', maxTokens: 2500 },
    { glob: 'records/threads.md', maxTokens: 3000 },
    { glob: 'records/timeline.md', maxTokens: 3000 },
    { glob: 'records/characters/*.md', maxTokens: 400 },
    { glob: 'records/world/*.md', maxTokens: 600 },
    { glob: 'work/brief.md', maxTokens: 2500 },
    { glob: 'voice/rules.md', maxTokens: 1200 },
    { glob: 'voice/sensibility.md', maxTokens: 400 },
    { glob: 'voice/techniques/*.md', maxTokens: 350 },
  ],
  budgets: {
    planner: 40000,
    drafter: 7000,
    continuity: 15000,
    style: 8000,
    reviser: 10000,
    updater: 15000,
  },
  drafter: { tailWords: 400, maxExemplars: 3 },
  scout: { windowWords: 150, maxHitsPerTerm: 3, maxDossierTokens: 8000 },
  timeline: { windowScenes: 30 },
  revisionRounds: 2,
  maxOutputTokens: { planner: 4000, drafter: 3000, continuity: 1500, style: 1500, reviser: 3000, updater: 3000 },
  models: {},
  filter: { bannedPath: 'voice/banned.md' },
  gates: { mode: 'human' },
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function deepMerge<T>(base: T, over: unknown): T {
  if (!isObject(over) || !isObject(base)) return (over === undefined ? base : (over as T))
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [k, v] of Object.entries(over)) {
    const b = (base as Record<string, unknown>)[k]
    out[k] = isObject(b) && isObject(v) ? deepMerge(b, v) : v
  }
  return out as T
}

export function loadConfig(root: string): LongformConfig {
  const path = join(root, '.longform', 'config.yml')
  if (!existsSync(path)) return structuredClone(DEFAULT_CONFIG)
  const raw = parse(readFileSync(path, 'utf8')) ?? {}
  const merged = deepMerge(structuredClone(DEFAULT_CONFIG), raw)
  // Caps from the file override defaults per glob; unlisted defaults remain.
  if (isObject(raw) && Array.isArray(raw.caps)) {
    const fileCaps = raw.caps as CapRule[]
    const globs = new Set(fileCaps.map((c) => c.glob))
    merged.caps = [...fileCaps, ...DEFAULT_CONFIG.caps.filter((c) => !globs.has(c.glob))]
  }
  return merged
}

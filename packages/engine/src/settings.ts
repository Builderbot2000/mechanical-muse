/** Every agent the engine can call. Each has its own prompt and recipe (packet.ts). */
export const AGENTS = ['scene-setter', 'writer', 'evaluator', 'describer', 'comparer', 'checker', 'planner', 'continuity', 'record-keeper', 'story-setup'] as const
export type AgentName = (typeof AGENTS)[number]

export const EFFORTS = ['none', 'low', 'high', 'max']
export const REFERENCE_FOR_WRITER = ['none', 'excerpts', 'passages'] as const
export const VARIATIONS = ['near', 'medium', 'far'] as const
export type Variation = (typeof VARIATIONS)[number]

export interface Connection {
  model: string
  effort: string
  /** Hard limit on the packet, in tokens. */
  maxInput: number
  /** Hard limit on each answer, in tokens. Hidden reasoning counts toward it. */
  maxOutput: number
}

/**
 * Every setting. Engine defaults, then each profile in the chain, broadest first.
 * Values marked (start) in SPEC.md are starting values, to be tuned.
 */
export interface Settings {
  /** What the writer sees of the reference (SPEC §3). */
  referenceForWriter: (typeof REFERENCE_FOR_WRITER)[number]
  /** How far practice scenes stray from the reference (SPEC §5). */
  variation: Variation
  /** Values for {{name}} in items, so shared items carry no book's names. */
  placeholders: Record<string, string>
  /** Longest run of words a profile item or a draft may share with the reference. */
  maxSharedRun: number
  training: {
    /** Scenes drafted each round. */
    scenes: number
    /** Practice prompts made per session, besides the held-back ones. */
    prompts: number
    /** Held-back prompts: never used for edits. */
    heldBack: number
    /** Most edits the evaluator may propose in one round. */
    maxEdits: number
    /** Scenes an edit must win, in both orders, to stay (automatic mode). */
    winsNeeded: number
    /** Words asked for in each practice scene. */
    sceneWords: number
    /** Reference passages the evaluator, comparer and checker read. */
    readerPassages: number
    /** Full passages the writer gets when referenceForWriter is `passages`. */
    writerPassages: number
    /** The evaluator's notes go to the writer for its next draft only. */
    notesToWriter: boolean
    /** Judge new rules by what they make the writer do (SPEC §5, agreeing on terms). */
    checkTerms: boolean
    /** Rewordings tried before a rule is given up on. */
    rewordings: number
    /** Held-back runs in a row that must all pass to end training. */
    passesToEnd: number
  }
  inference: {
    /** Words of recent story text the writer and planner see. */
    recentWords: number
    /** Scene length asked of the writer. 0: the writer decides. */
    sceneWords: number
    /** Lore the writer may get, in tokens. */
    loreTokens: number
    /** Rewrites per scene when writing a chapter unattended. */
    rewrites: number
  }
  /** Hard limits on one run. Retries count. */
  limits: { maxCalls: number; minutes: number }
  agents: Record<AgentName, Connection>
}

const flash = (maxInput: number, maxOutput = 16000): Connection => ({ model: 'deepseek-flash', effort: 'low', maxInput, maxOutput })

export const DEFAULT_SETTINGS: Settings = {
  referenceForWriter: 'none',
  variation: 'far',
  placeholders: {},
  maxSharedRun: 8,
  training: {
    scenes: 3,
    prompts: 9,
    heldBack: 4,
    maxEdits: 3,
    winsNeeded: 2,
    sceneWords: 600,
    readerPassages: 4,
    writerPassages: 3,
    notesToWriter: true,
    checkTerms: true,
    rewordings: 2,
    passesToEnd: 2,
  },
  inference: { recentWords: 1200, sceneWords: 0, loreTokens: 4000, rewrites: 2 },
  limits: { maxCalls: 80, minutes: 45 },
  agents: {
    'scene-setter': flash(30000),
    writer: flash(16000),
    evaluator: flash(40000),
    describer: flash(20000),
    comparer: flash(30000),
    checker: flash(20000),
    planner: flash(60000),
    continuity: flash(30000),
    'record-keeper': flash(30000),
    'story-setup': flash(200000, 32000),
  },
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Lay settings over a base. A name the base does not have, or a value of the wrong kind, is an error. */
export function mergeSettings<T>(base: T, over: unknown, from: string, path = ''): T {
  if (over === undefined || over === null) return base
  const bad = (want: string): never => {
    throw new Error(`${from}: ${path || 'settings'} must be ${want}`)
  }
  if (path === 'placeholders') {
    if (!isObject(over) || !Object.values(over).every((v) => typeof v === 'string')) return bad('names with text values')
    return { ...base, ...over } as T
  }
  if (isObject(base)) {
    if (!isObject(over)) return bad('a group of settings')
    const out: Record<string, unknown> = { ...base }
    for (const [k, v] of Object.entries(over)) {
      const p = path ? `${path}.${k}` : k
      if (!Object.hasOwn(base, k)) throw new Error(`${from}: there is no setting "${p}" (known: ${Object.keys(base).join(', ')})`)
      out[k] = mergeSettings(base[k], v, from, p)
    }
    return out as T
  }
  if (typeof base === 'number') return typeof over === 'number' && Number.isFinite(over) && over >= 0 ? (over as T) : bad('a number')
  if (typeof base !== typeof over) return bad(`a ${typeof base}`)
  if (path.endsWith('.effort') && !EFFORTS.includes(over as string)) return bad(EFFORTS.join(', '))
  if (path === 'referenceForWriter' && !REFERENCE_FOR_WRITER.includes(over as never)) return bad(REFERENCE_FOR_WRITER.join(', '))
  if (path === 'variation' && !VARIATIONS.includes(over as never)) return bad(VARIATIONS.join(', '))
  return over as T
}

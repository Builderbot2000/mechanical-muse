import { readFileSync, existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parse } from 'yaml'

export const AGENTS = ['planner', 'writer', 'rewriter', 'continuity', 'record-keeper'] as const
export type AgentName = (typeof AGENTS)[number]

/** Broadest first. When cards conflict, the later tier wins. */
export const TIERS = ['general', 'genre', 'voice', 'story'] as const
export type Tier = (typeof TIERS)[number]

export const EFFORTS = ['none', 'low', 'high', 'max']

export interface AgentSettings {
  /** The role cards are addressed to. */
  role: string
  model: string
  effort: string
  /** Hard limit on the packet, in tokens. */
  maxInput: number
  /** Hard limit on each answer, in tokens. */
  maxOutput: number
  /**
   * The recipe: what this agent sees, in order. It sees nothing else, apart
   * from fixed cards. A name ending in "?" may be left out when space runs out.
   */
  system: string[]
  user: string[]
  tools: string[]
}

/** Every lever. Engine defaults, then the preset, then the project. */
export interface Settings {
  /** Safety margin applied to the chars/4 token estimate. */
  tokenMargin: number
  /** Hard size limits on project files, in tokens; first matching glob wins. */
  caps: Record<string, number>
  scout: { windowWords: number; maxHitsPerTerm: number; maxDossierTokens: number }
  /** Entries within this many scenes of the newest stay in timeline.md. */
  timeline: { windowScenes: number }
  tiers: Record<Tier, { on: boolean; maxTokens: number }>
  /** How many of the author's real passages the writer gets. */
  passages: number
  previousSceneWords: number
  /** Scene length asked of the writer. null: the writer decides. */
  targetWords: number | null
  /** Most rewrites per scene. */
  rewrites: number
  /** Where the engine waits for the user. */
  approvals: { brief: boolean; scene: boolean; records: boolean }
  /** Hard limits on one run. */
  limits: { maxCalls: number; minutes: number; maxOutput: number }
  agents: Record<AgentName, AgentSettings>
}

const FLASH = { model: 'deepseek-flash', effort: 'low' }

export const DEFAULT_SETTINGS: Settings = {
  tokenMargin: 0.1,
  caps: {
    'outline/book.md': 2000,
    'outline/acts/*.md': 2500,
    'records/threads.md': 3000,
    'records/timeline.md': 3000,
    'records/characters/*.md': 400,
    'records/world/*.md': 600,
    'work/brief.md': 2500,
  },
  scout: { windowWords: 150, maxHitsPerTerm: 3, maxDossierTokens: 8000 },
  timeline: { windowScenes: 30 },
  tiers: {
    general: { on: true, maxTokens: 600 },
    genre: { on: true, maxTokens: 600 },
    voice: { on: true, maxTokens: 1600 },
    story: { on: true, maxTokens: 600 },
  },
  passages: 3,
  previousSceneWords: 400,
  targetWords: null,
  rewrites: 4,
  approvals: { brief: true, scene: true, records: true },
  limits: { maxCalls: 40, minutes: 20, maxOutput: 4000 },
  agents: {
    planner: {
      ...FLASH,
      role: 'planner',
      maxInput: 40000,
      maxOutput: 4000,
      system: ['prompt'],
      user: ['outline.book', 'outline.act', 'threads', 'cast', 'dossier', 'brief-template', 'task'],
      tools: ['read_project_file', 'search_project', 'write_brief'],
    },
    writer: {
      ...FLASH,
      role: 'writer',
      maxInput: 7000,
      maxOutput: 3000,
      system: ['prompt', 'cards', 'passages'],
      user: ['brief', 'previous-scene', 'task'],
      tools: [],
    },
    rewriter: {
      ...FLASH,
      role: 'writer',
      maxInput: 10000,
      maxOutput: 3000,
      system: ['prompt', 'cards', 'passages'],
      user: ['brief', 'previous-scene', 'notes', 'draft', 'task'],
      tools: [],
    },
    continuity: {
      ...FLASH,
      role: 'continuity',
      maxInput: 15000,
      maxOutput: 1500,
      system: ['prompt'],
      user: ['cast', 'timeline', 'quoted-passages', 'brief', 'draft', 'task'],
      tools: [],
    },
    'record-keeper': {
      ...FLASH,
      role: 'record-keeper',
      maxInput: 15000,
      maxOutput: 3000,
      system: ['prompt', 'record-formats'],
      user: ['cast', 'touched-threads', 'index-lines', 'recent-timeline', 'brief', 'scene', 'task'],
      tools: ['read_project_file', 'search_project', 'write_record', 'append_index', 'append_timeline'],
    },
  },
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Lay settings over a base. A name the base does not have, or a value of the wrong kind, is an error. */
export function mergeSettings<T>(base: T, over: unknown, from: string, path = ''): T {
  if (over === undefined) return base
  const bad = (want: string): never => {
    throw new Error(`${from}: ${path || 'settings'} must be ${want}`)
  }
  if (isObject(base)) {
    if (!isObject(over)) return bad('a group of settings')
    if (path === 'caps') {
      for (const [k, v] of Object.entries(over)) if (typeof v !== 'number' || !(v > 0)) throw new Error(`${from}: caps ${k} must be a number over 0`)
      // New globs come first, so they win.
      return { ...over, ...Object.fromEntries(Object.entries(base).filter(([k]) => !(k in over))) } as T
    }
    const out: Record<string, unknown> = { ...base }
    for (const [k, v] of Object.entries(over)) {
      const p = path ? `${path}.${k}` : k
      if (!Object.hasOwn(base, k)) throw new Error(`${from}: there is no setting "${p}" (known: ${Object.keys(base).join(', ')})`)
      out[k] = mergeSettings(base[k], v, from, p)
    }
    return out as T
  }
  if (Array.isArray(base)) return Array.isArray(over) && over.every((x) => typeof x === 'string') ? (over as T) : bad('a list of names')
  if (path === 'targetWords' && over === null) return over as T
  if (typeof base === 'number' || base === null) return typeof over === 'number' && Number.isFinite(over) && over >= 0 ? (over as T) : bad('a number')
  if (typeof base !== typeof over) return bad(`a ${typeof base}`)
  if (path.endsWith('.effort') && !EFFORTS.includes(over as string)) return bad(EFFORTS.join(', '))
  return over as T
}

/** Names of projects, presets, genres and voices, which are also file names. */
export function checkName(name: unknown, what: string): string {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`The ${what} name must be lower-case letters, digits and hyphens (got ${JSON.stringify(name)})`)
  return name
}

export interface ProjectInfo {
  settings: Settings
  preset: string
  genre?: string
  voice?: string
  /** The workspace the project is in, if any. */
  workspace?: string
}

function readYaml(path: string): Record<string, unknown> {
  const raw: unknown = parse(readFileSync(path, 'utf8')) ?? {}
  if (!isObject(raw)) throw new Error(`${path} must be a list of settings`)
  return raw
}

/** Read project.yml and its preset. A project is in a workspace when its folder is <workspace>/projects/<name>. */
export function loadProject(root: string): ProjectInfo {
  const file = join(root, 'project.yml')
  const raw = existsSync(file) ? readYaml(file) : {}
  for (const k of Object.keys(raw)) if (!['title', 'preset', 'genre', 'voice', 'levers'].includes(k)) throw new Error(`project.yml: there is no setting "${k}" (known: title, preset, genre, voice, levers)`)
  const workspace = basename(dirname(root)) === 'projects' ? dirname(dirname(root)) : undefined
  const preset = checkName(raw.preset ?? 'default', 'preset')
  let settings = structuredClone(DEFAULT_SETTINGS)
  const presetFile = workspace && join(workspace, 'presets', `${preset}.yml`)
  if (presetFile && existsSync(presetFile)) settings = mergeSettings(settings, readYaml(presetFile), `presets/${preset}.yml`)
  else if (preset !== 'default') throw new Error(`There is no preset "${preset}"`)
  settings = mergeSettings(settings, raw.levers ?? undefined, 'project.yml')
  const optional = (k: 'genre' | 'voice') => (raw[k] == null ? undefined : checkName(raw[k], k))
  return { settings, preset, genre: optional('genre'), voice: optional('voice'), workspace }
}

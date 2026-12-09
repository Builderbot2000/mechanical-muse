import { parse, stringify } from 'yaml'
import { AGENTS, type AgentName, DEFAULT_SETTINGS, type Settings, mergeSettings } from './settings.ts'

/** One named rule, instruction, style note or example (SPEC §3). */
export interface Item {
  text: string
  /** Agents that get it. Default: the writer. */
  for: AgentName[]
  /** Sit next to the task instead of with the stable text. */
  nearTask: boolean
  /** Never left out to fit the size limit. */
  required: boolean
  /** Higher comes first and is left out last. */
  priority: number
  /** A short quote from the reference, shown with the item only when referenceForWriter is `excerpts`. */
  excerpt?: string
  /** Before/after pairs from the writer's own drafts (SPEC §5). */
  examples: { before: string; after: string }[]
}

export type Entry = Item | { off: true }

/** What a profile stores: only what differs from its parents. */
export interface Profile {
  description: string
  parents: string[]
  reference?: string
  settings: Record<string, unknown>
  items: Record<string, Entry>
}

export interface ResolvedItem extends Item {
  name: string
  /** The profile its text comes from. */
  from: string
  /** Profiles whose version of it this one replaces, nearest first. */
  replaces: string[]
  fixed?: boolean
}

/** A profile with everything it inherits: the writer's context set, and the settings. */
export interface ContextSet {
  profile: string
  /** The profile, then its ancestors, each once: earlier ones win. */
  chain: string[]
  settings: Settings
  /** Active items, most important first. Fixed items lead. */
  items: ResolvedItem[]
  /** Items switched off, and by which profile. */
  off: { name: string; by: string }[]
  /** The reference, from the nearest profile that names one. */
  reference?: string
}

/** In every profile; cannot be replaced or switched off (SPEC §3). */
export const FIXED_ITEMS: ResolvedItem[] = [
  {
    name: 'minors',
    text: 'Never sexualize a character who is a minor, whatever the source does.',
    for: ['writer', 'planner', 'scene-setter', 'story-setup'],
    nearTask: false,
    required: true,
    priority: Infinity,
    examples: [],
    from: 'engine',
    replaces: [],
    fixed: true,
  },
]

export const ITEM_NAME = /^[a-z0-9][a-z0-9-]*$/

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Check and fill in one item. Throws with a message for the user or the model. */
export function parseItem(name: string, raw: unknown): Entry {
  const bad = (why: string): never => {
    throw new Error(`Item "${name}": ${why}`)
  }
  if (!ITEM_NAME.test(name)) bad('the name must be lower-case letters, digits and hyphens')
  if (FIXED_ITEMS.some((f) => f.name === name)) bad('this item is fixed in every profile and cannot be changed')
  if (!isObject(raw)) return bad('must be a group of fields')
  if (raw.off === true) {
    if (Object.keys(raw).length > 1) bad('an item switched off has no other fields')
    return { off: true }
  }
  const { text, for: agents = ['writer'], 'near-task': nearTask = false, required = false, priority = 0, excerpt, examples = [], ...rest } = raw
  if (Object.keys(rest).length) bad(`there is no field "${Object.keys(rest)[0]}" (known: text, for, near-task, required, priority, excerpt, examples, off)`)
  if (typeof text !== 'string' || !text.trim()) bad('text must be filled in')
  if (!Array.isArray(agents) || !agents.every((a) => AGENTS.includes(a))) bad(`for must list agents from: ${AGENTS.join(', ')}`)
  if (typeof nearTask !== 'boolean' || typeof required !== 'boolean') bad('near-task and required must be true or false')
  if (typeof priority !== 'number' || !Number.isFinite(priority)) bad('priority must be a number')
  if (excerpt !== undefined && (typeof excerpt !== 'string' || !excerpt.trim())) bad('excerpt must be text')
  if (!Array.isArray(examples) || !examples.every((e) => isObject(e) && typeof e.before === 'string' && typeof e.after === 'string')) bad('examples must be a list of {before, after}')
  return {
    text: (text as string).trim(),
    for: agents as AgentName[],
    nearTask: nearTask as boolean,
    required: required as boolean,
    priority: priority as number,
    ...(excerpt ? { excerpt: (excerpt as string).trim() } : {}),
    examples: (examples as { before: string; after: string }[]).map((e) => ({ before: e.before.trim(), after: e.after.trim() })),
  }
}

export function parseProfile(name: string, yaml: string): Profile {
  const raw: unknown = parse(yaml) ?? {}
  const bad = (why: string): never => {
    throw new Error(`Profile ${name}: ${why}`)
  }
  if (!isObject(raw)) return bad('must be a group of fields')
  const { description = '', parents = [], reference, settings = {}, items = {}, ...rest } = raw
  if (Object.keys(rest).length) bad(`there is no field "${Object.keys(rest)[0]}" (known: description, parents, reference, settings, items)`)
  if (typeof description !== 'string') bad('description must be text')
  if (!Array.isArray(parents) || !parents.every((p) => typeof p === 'string')) bad('parents must be a list of profile names')
  if (new Set(parents as string[]).size !== (parents as string[]).length) bad('a parent is listed twice')
  if (reference !== undefined && typeof reference !== 'string') bad('reference must be a reference name')
  if (!isObject(settings)) bad('settings must be a group of settings')
  if (!isObject(items)) bad('items must be a group of named items')
  // Fail early on a bad setting, so the file that holds it is named.
  mergeSettings(DEFAULT_SETTINGS, settings, `Profile ${name}`)
  const parsed: Record<string, Entry> = {}
  for (const [k, v] of Object.entries(items as Record<string, unknown>)) {
    try {
      parsed[k] = parseItem(k, v)
    } catch (e) {
      bad((e as Error).message)
    }
  }
  return { description: description as string, parents: parents as string[], ...(reference ? { reference: reference as string } : {}), settings: settings as Record<string, unknown>, items: parsed }
}

/** Back to YAML, with defaults left out so files stay short. */
export function stringifyProfile(p: Profile): string {
  const items: Record<string, unknown> = {}
  for (const [name, e] of Object.entries(p.items)) {
    if ('off' in e) {
      items[name] = { off: true }
      continue
    }
    items[name] = {
      text: e.text,
      ...(e.for.length === 1 && e.for[0] === 'writer' ? {} : { for: e.for }),
      ...(e.nearTask ? { 'near-task': true } : {}),
      ...(e.required ? { required: true } : {}),
      ...(e.priority ? { priority: e.priority } : {}),
      ...(e.excerpt ? { excerpt: e.excerpt } : {}),
      ...(e.examples.length ? { examples: e.examples } : {}),
    }
  }
  const out = {
    ...(p.description ? { description: p.description } : {}),
    parents: p.parents,
    ...(p.reference ? { reference: p.reference } : {}),
    ...(Object.keys(p.settings).length ? { settings: p.settings } : {}),
    items,
  }
  return stringify(out, { lineWidth: 0, aliasDuplicateObjects: false })
}

/**
 * The order in which a profile and its ancestors count, earlier winning. A profile
 * beats its ancestors; a later parent beats an earlier one; an ancestor reached by
 * two routes counts once (C3 linearization over the parents, last first). Loops,
 * and parent orders that contradict each other, are refused.
 */
export function linearize(name: string, parentsOf: (name: string) => string[]): string[] {
  const memo = new Map<string, string[]>()
  const visit = (n: string, path: string[]): string[] => {
    if (path.includes(n)) throw new Error(`Profiles inherit in a loop: ${[...path.slice(path.indexOf(n)), n].join(' → ')}`)
    const known = memo.get(n)
    if (known) return known
    const parents = parentsOf(n).toReversed()
    const seqs = [...parents.map((p) => [...visit(p, [...path, n])]), [...parents]].filter((s) => s.length)
    const out = [n]
    while (seqs.length) {
      const head = seqs.map((s) => s[0]).find((c) => !seqs.some((s) => s.indexOf(c) > 0))
      if (!head) throw new Error(`The parents of ${n} are in orders that contradict each other (${parentsOf(n).join(', ')}); reorder them`)
      out.push(head)
      for (const s of seqs) if (s[0] === head) s.shift()
      for (let i = seqs.length - 1; i >= 0; i--) if (!seqs[i].length) seqs.splice(i, 1)
    }
    memo.set(n, out)
    return out
  }
  return visit(name, [])
}

/** Resolve a profile from already-loaded profiles. `load` throws for an unknown name. */
export function resolveProfile(name: string, load: (name: string) => Profile): ContextSet {
  const chain = linearize(name, (n) => load(n).parents)
  let settings = structuredClone(DEFAULT_SETTINGS)
  const items = new Map<string, ResolvedItem>()
  const off = new Map<string, string>()
  let reference: string | undefined
  // Broadest first, so nearer profiles overwrite.
  for (const n of chain.toReversed()) {
    const p = load(n)
    settings = mergeSettings(settings, p.settings, `Profile ${n}`)
    if (p.reference) reference = p.reference
    for (const [itemName, e] of Object.entries(p.items)) {
      const before = items.get(itemName)
      if ('off' in e) {
        if (before) off.set(itemName, n)
        items.delete(itemName)
        continue
      }
      off.delete(itemName)
      const replaces = before ? [before.from, ...before.replaces] : []
      items.delete(itemName) // A replacement keeps its own place in the order.
      items.set(itemName, { ...e, name: itemName, from: n, replaces })
    }
  }
  const order = [...items.values()]
  const sorted = order.map((it, i) => ({ it, i })).sort((a, b) => b.it.priority - a.it.priority || a.i - b.i).map((x) => x.it)
  return {
    profile: name,
    chain,
    settings,
    items: [...FIXED_ITEMS, ...sorted],
    off: [...off].map(([n, by]) => ({ name: n, by })),
    reference,
  }
}

/** A change to one item of one profile, as the evaluator or the user proposes it. */
export type Edit =
  | { op: 'set'; name: string; item: Item; why?: string; note?: string }
  | { op: 'off'; name: string; why?: string; note?: string }
  /** Remove the profile's own entry, so the inherited item (if any) shows again. */
  | { op: 'remove'; name: string; why?: string; note?: string }

export function describeEdit(e: Edit): string {
  if (e.op === 'set') return `set ${e.name}: ${e.item.text}`
  return `${e.op === 'off' ? 'switch off' : 'remove'} ${e.name}`
}

/** Apply edits to a profile's own entries. Returns a new profile. */
export function applyEdits(p: Profile, edits: Edit[]): Profile {
  const items = { ...p.items }
  for (const e of edits) {
    if (FIXED_ITEMS.some((f) => f.name === e.name)) throw new Error(`Item "${e.name}" is fixed and cannot be changed`)
    if (!ITEM_NAME.test(e.name)) throw new Error(`Item name "${e.name}" must be lower-case letters, digits and hyphens`)
    if (e.op === 'set') items[e.name] = parseItem(e.name, toRaw(e.item))
    else if (e.op === 'off') items[e.name] = { off: true }
    else delete items[e.name]
  }
  return { ...p, items }
}

/** Item fields in their file form. */
export function toRaw(i: Partial<Item>): Record<string, unknown> {
  return {
    text: i.text,
    ...(i.for ? { for: i.for } : {}),
    ...(i.nearTask ? { 'near-task': true } : {}),
    ...(i.required ? { required: true } : {}),
    ...(i.priority ? { priority: i.priority } : {}),
    ...(i.excerpt ? { excerpt: i.excerpt } : {}),
    ...(i.examples?.length ? { examples: i.examples } : {}),
  }
}

/** Fill {{name}} placeholders. Unknown ones are left as they are and reported. */
export function fill(text: string, values: Record<string, string>): { text: string; unfilled: string[] } {
  const unfilled = new Set<string>()
  const out = text.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (m, k: string) => {
    if (Object.hasOwn(values, k)) return values[k]
    unfilled.add(k)
    return m
  })
  return { text: out, unfilled: [...unfilled] }
}

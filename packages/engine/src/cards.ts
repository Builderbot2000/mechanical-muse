import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { CARD_DIR, type Project, TIERS, type Tier } from '../../core/src/index.ts'

/** A short piece of guidance: one Markdown file, with optional labels between --- lines at the top. */
export interface Card {
  /** `<tier>/<path in the tier>`, e.g. general/dialogue. */
  id: string
  tier: Tier
  text: string
  /** Roles it is for. Empty: all. */
  roles: string[]
  /** Kinds of task it applies to. Empty: always. */
  when: string[]
  /** The packet may not be sent without it. */
  required: boolean
  /** Lowest is left out first. */
  priority: number
  /** A card in a broader tier that this one overrides. */
  replaces?: string
  /** Always included; cannot be replaced or switched off. */
  fixed: boolean
}

export interface Omission {
  source: string
  why: string
}

const FOLDER_OF_PASSAGES = 'passages'

/** The evaluator's style guide: a voice card for the writer that only the evaluator edits. */
export const GUIDE_FILE = 'voice/style-guide.md'
export const guideFile = (text: string) => `---\nroles: [writer]\nrequired: true\n---\n${text.trim()}\n`

export function readGuide(project: Project): string {
  return loadCards(project).find((c) => `${c.id}.md` === GUIDE_FILE)?.text ?? ''
}

export function writeGuide(project: Project, text: string): void {
  project.write(GUIDE_FILE, guideFile(text))
}

export function parseCard(id: string, tier: Tier, raw: string): Card {
  const m = raw.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n?---\n([\s\S]*)$/)
  const bad = (why: string): never => {
    throw new Error(`Card ${id}: ${why}`)
  }
  const labels: unknown = (m && parse(m[1])) ?? {}
  if (typeof labels !== 'object' || Array.isArray(labels)) return bad('the labels must be a list of names and values')
  const { roles = [], when = [], required = false, priority = 0, replaces, fixed = false, ...rest } = labels as Record<string, unknown>
  if (Object.keys(rest).length) bad(`there is no label "${Object.keys(rest)[0]}"`)
  const list = (v: unknown, k: string): string[] => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : bad(`${k} must be a list of words`))
  if (typeof required !== 'boolean' || typeof fixed !== 'boolean') bad('required and fixed must be true or false')
  if (typeof priority !== 'number') bad('priority must be a number')
  if (replaces !== undefined) {
    const target = typeof replaces === 'string' ? TIERS.indexOf(replaces.split('/')[0] as Tier) : -1
    if (target === -1) bad('replaces must be a card id, such as general/dialogue')
    if (target >= TIERS.indexOf(tier)) bad(`may only replace a card in a tier broader than ${tier}`)
  }
  return {
    id,
    tier,
    text: (m ? m[2] : raw).trim(),
    roles: list(roles, 'roles'),
    when: list(when, 'when').map((w) => w.toLowerCase()),
    required: required as boolean,
    priority: priority as number,
    replaces: replaces as string | undefined,
    fixed: fixed as boolean,
  }
}

function markdown(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => f.endsWith('.md') && !f.endsWith('README.md'))
    .sort()
}

function voiceFolders(project: Project): string[] {
  const { workspace, voice } = project.info
  return [...(workspace && voice ? [join(workspace, 'library', 'voice', voice)] : []), project.abs('voice')]
}

/** Every card this project could use. The project's own voice card replaces a library one of the same name. */
export function loadCards(project: Project): Card[] {
  const { workspace, genre } = project.info
  const library = workspace && join(workspace, 'library')
  const dirs: [Tier, string][] = [
    ['general', CARD_DIR],
    ...(library ? ([['general', join(library, 'general')]] as [Tier, string][]) : []),
    ...(library && genre ? ([['genre', join(library, 'genre', genre)]] as [Tier, string][]) : []),
    ...voiceFolders(project).map((d): [Tier, string] => ['voice', d]),
    ['story', project.abs('story')],
  ]
  const cards = new Map<string, Card>()
  for (const [tier, dir] of dirs) {
    for (const f of markdown(dir)) {
      if (tier === 'voice' && f.startsWith(FOLDER_OF_PASSAGES + '/')) continue
      const card = parseCard(`${tier}/${f.slice(0, -'.md'.length)}`, tier, readFileSync(join(dir, f), 'utf8'))
      if (card.text && !cards.get(card.id)?.fixed) cards.set(card.id, card)
    }
  }
  return [...cards.values()]
}

/** Real passages by the author, grouped by kind of work (their folder). */
export function loadPassages(project: Project): Map<string, { source: string; text: string }[]> {
  const pools = new Map<string, { source: string; text: string }[]>()
  for (const dir of voiceFolders(project)) {
    for (const f of markdown(join(dir, FOLDER_OF_PASSAGES))) {
      const kind = f.includes('/') ? f.split('/')[0] : ''
      const text = readFileSync(join(dir, FOLDER_OF_PASSAGES, f), 'utf8').replace(/\r\n/g, '\n').trim()
      pools.set(kind, [...(pools.get(kind) ?? []), { source: `voice/passages/${f}`, text }])
    }
  }
  return pools
}

export interface CardRequest {
  role: string
  kinds: string[]
  /** Cards asked for by name. They become required. */
  named: string[]
  tiers: Record<Tier, { on: boolean; maxTokens: number }>
  tokens: (text: string) => number
}

/** Choose and resolve cards. Throws when the request cannot be met. */
export function selectCards(all: Card[], r: CardRequest): { cards: Card[]; omitted: Omission[] } {
  const omitted: Omission[] = []
  const omit = (c: Card, why: string) => {
    omitted.push({ source: c.id, why })
    return false
  }
  const forRole = (c: Card) => !c.roles.length || c.roles.includes(r.role)
  for (const id of r.named) {
    const c = all.find((x) => x.id === id)
    if (!c) throw new Error(`there is no card "${id}"`)
    if (!c.fixed && !r.tiers[c.tier].on) throw new Error(`card ${id} is in a tier that is switched off`)
    if (!forRole(c)) throw new Error(`card ${id} is not for the ${r.role}`)
  }
  let cards = all
    .filter((c) => {
      if (!forRole(c)) return omit(c, `not for the ${r.role}`)
      if (c.fixed) return true
      if (!r.tiers[c.tier].on) return omit(c, `the ${c.tier} tier is switched off`)
      if (r.named.includes(c.id)) return true
      return !c.when.length || c.when.some((w) => r.kinds.includes(w)) || omit(c, 'not for this kind of task')
    })
    .map((c) => (r.named.includes(c.id) ? { ...c, required: true } : c))

  const replaced = new Map(cards.filter((c) => c.replaces).map((c) => [c.replaces!, c.id]))
  cards = cards.filter((c) => c.fixed || !replaced.has(c.id) || omit(c, `replaced by ${replaced.get(c.id)}`))
  const lost = r.named.find((id) => !cards.some((c) => c.id === id))
  if (lost) throw new Error(`card ${lost} is replaced by ${replaced.get(lost)}`)

  for (const tier of TIERS) {
    const limit = r.tiers[tier].maxTokens
    const size = () => cards.filter((c) => c.tier === tier && !c.fixed).reduce((n, c) => n + r.tokens(c.text), 0)
    while (size() > limit) {
      const drop = dropOrder(cards.filter((c) => c.tier === tier))[0]
      if (!drop) throw new Error(`required ${tier} cards need ~${size()} tokens, and the tier's limit is ${limit}`)
      cards = cards.filter((c) => c !== drop)
      omit(drop, `over the ${tier} tier's ${limit}-token limit`)
    }
  }
  const rank = (c: Card) => (c.fixed ? -1 : TIERS.indexOf(c.tier))
  return { cards: cards.sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1)), omitted }
}

/** Cards that may be left out, first to go first. */
export function dropOrder(cards: Card[]): Card[] {
  return cards.filter((c) => !c.fixed && !c.required).sort((a, b) => a.priority - b.priority || (a.id < b.id ? 1 : -1))
}

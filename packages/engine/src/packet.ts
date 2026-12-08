import { createHash } from 'node:crypto'
import { AGENTS, type AgentName, type Dossier, type Project, rotatePick, scout } from '../../core/src/index.ts'
import { type Omission, dropOrder, loadCards, loadPassages, selectCards } from './cards.ts'
import { type Part, SOURCES } from './sources.ts'

/** What the coordinator wants done, and with what. */
export interface WorkOrder {
  agent: AgentName
  /** Scene id, e.g. ch01/s01, or practice/p01. */
  scene: string
  /** Kinds of work involved, such as dialogue or rewrite. */
  kinds?: string[]
  /** Cards wanted by name, besides those that apply anyway. */
  cards?: string[]
  /** Records wanted by path. Only for agents whose recipe has `records`. */
  records?: string[]
  /** Instructions, in place of the agent's usual task. */
  task?: string
  /** Practice: the real passage being worked on. The writer never gets it as an example. */
  passage?: string
  /** Which turn of the real passages to use. Default: the scene's place in the book. */
  turn?: number
  /** The agent's last answer, and why it could not be used. */
  rejected?: { answer: string; why: string }
}

export interface Packet {
  ok: true
  /** Same content, same id. */
  id: string
  agent: AgentName
  scene: string
  messages: { role: 'system' | 'user'; content: string }[]
  included: { source: string; tokens: number; where: 'system' | 'user' }[]
  omitted: Omission[]
  tokens: number
  limit: number
}

export interface Refusal {
  ok: false
  reason: string
}

interface Slot extends Part {
  where: 'system' | 'user'
  tokens: number
}

/** Work order in, exact packet out; or a refusal saying why. Same files and order, same packet. */
export function buildPacket(project: Project, order: WorkOrder): Packet | Refusal {
  try {
    return assemble(project, order)
  } catch (e) {
    return { ok: false, reason: `${order.agent} ${order.scene}: ${(e as Error).message}` }
  }
}

function assemble(project: Project, order: WorkOrder): Packet {
  const { config } = project
  if (!AGENTS.includes(order.agent)) throw new Error(`there is no agent "${order.agent}" (known: ${AGENTS.join(', ')})`)
  const agent = config.agents[order.agent]
  const recipe = (['system', 'user'] as const).flatMap((where) => agent[where].map((entry) => ({ where, name: entry.replace(/\?$/, ''), optional: entry.endsWith('?') })))
  const has = (name: string) => recipe.some((r) => r.name === name)

  // 1. May this agent see what the order asks for?
  const unknown = recipe.find((r) => !Object.hasOwn(SOURCES, r.name) && !['cards', 'passages'].includes(r.name))
  if (unknown) throw new Error(`its recipe has an unknown entry "${unknown.name}"`)
  if (order.cards?.length && !has('cards')) throw new Error('this agent may not see cards')
  if (order.records?.length && !has('records')) throw new Error('this agent may not see records on request')

  // 2-3. Cards: chosen, and conflicts resolved. Fixed cards reach an agent whose recipe has no cards.
  const kinds = (order.kinds ?? []).map((k) => k.toLowerCase())
  const all = loadCards(project).filter((c) => c.fixed || has('cards'))
  // Practice is not about this book.
  const tiers = order.passage ? { ...config.tiers, story: { ...config.tiers.story, on: false } } : config.tiers
  const { cards, omitted } = selectCards(all, { role: agent.role, kinds, named: order.cards ?? [], tiers, tokens: (t) => project.tokens(t) })

  // Every piece, in recipe order.
  let found: Dossier | undefined
  const dossier = () => (found ??= scout(project, order.scene))
  const slots: Slot[] = []
  const slotsOf = new Map<string, Slot[]>()
  const add = (name: string, where: Slot['where'], p: Part) => {
    const text = p.tag ? `<${p.tag} source="${p.source}">\n${p.text.trim()}\n</${p.tag}>` : p.text.trim()
    const slot = { ...p, text, where, tokens: project.tokens(text) }
    slots.push(slot)
    slotsOf.set(name, [...(slotsOf.get(name) ?? []), slot])
  }
  const addCards = (fixed: boolean) => {
    for (const c of cards) if (c.fixed === fixed) add(c.id, 'system', { source: c.id, text: c.text, tag: fixed ? 'rule' : 'guidance' })
  }
  for (const r of recipe) {
    if (r.name === 'cards') addCards(false)
    else if (r.name === 'passages') for (const p of pickPassages(project, order, kinds)) add('passages', r.where, { ...p, tag: 'real-passage' })
    else {
      const parts = SOURCES[r.name]({ project, order, dossier }).filter((p) => p.text.trim())
      if (!parts.length) omitted.push({ source: r.name, why: 'there is nothing in it' })
      for (const p of parts) add(r.name, r.where, p)
      if (r.name === 'prompt') addCards(true)
    }
  }
  if (cards.some((c) => c.fixed && !slotsOf.has(c.id))) throw new Error('its recipe has no prompt')
  if (has('dossier') && found?.droppedForBudget) omitted.push({ source: 'dossier', why: `${found.droppedForBudget} lower-ranked passage(s) over the dossier's ${config.scout.maxDossierTokens}-token limit` })

  // 4. Fit the limit: optional cards go first, then passages, then optional entries.
  const total = () => slots.reduce((n, s) => n + s.tokens, 0)
  const droppable = [
    ...dropOrder(cards).flatMap((c) => slotsOf.get(c.id) ?? []),
    ...(slotsOf.get('passages') ?? []).toReversed(),
    ...recipe.filter((r) => r.optional && r.name !== 'passages').toReversed().flatMap((r) => slotsOf.get(r.name) ?? []),
  ]
  while (total() > agent.maxInput) {
    const drop = droppable.shift()
    if (!drop) throw new Error(`what it must have is ~${total()} tokens, over its limit of ${agent.maxInput}: ${slots.map((s) => `${s.source} ${s.tokens}`).join(', ')}`)
    slots.splice(slots.indexOf(drop), 1)
    omitted.push({ source: drop.source, why: `over the ${agent.maxInput}-token limit` })
  }

  // 5. Stable guidance first, task last.
  const content = (where: Slot['where']) => slots.filter((s) => s.where === where).map((s) => s.text).join('\n\n')
  const messages: Packet['messages'] = [
    { role: 'system', content: content('system') },
    { role: 'user', content: content('user') },
  ]
  return {
    ok: true,
    id: createHash('sha256').update(JSON.stringify(messages)).digest('hex').slice(0, 12),
    agent: order.agent,
    scene: order.scene,
    messages,
    included: slots.map(({ source, tokens, where }) => ({ source, tokens, where })),
    omitted,
    tokens: total(),
    limit: agent.maxInput,
  }
}

function pickPassages(project: Project, order: WorkOrder, kinds: string[]): Part[] {
  // The evaluator reads from the far end, so it mostly compares with passages the writer was not shown.
  const arrange = <T>(list: T[]) => (project.config.agents[order.agent].role === 'evaluator' ? list.toReversed() : list)
  const pools = new Map([...loadPassages(project)].map(([kind, list]) => [kind, arrange(list.filter((p) => p.source !== order.passage))]))
  const matching = kinds.flatMap((k) => (pools.get(k)?.length ? [pools.get(k)!] : []))
  const place = project.order().indexOf(order.scene)
  // With none of the right kind, any real passage is better than none.
  return rotatePick(matching.length ? matching : [[...pools.values()].flat()], project.config.passages, order.turn ?? (place === -1 ? project.order().length : place))
}

/** Short listing for logs and the command line. */
export function renderPacket(p: Packet): string {
  const rows = (where: string) => p.included.filter((i) => i.where === where).map((i) => `  ${String(i.tokens).padStart(6)}  ${i.source}`)
  return [
    `${p.agent} · ${p.scene} · ~${p.tokens} of ${p.limit} tokens · packet ${p.id}`,
    ' system:',
    ...rows('system'),
    ' user:',
    ...rows('user'),
    ...(p.omitted.length ? [' left out:', ...p.omitted.map((o) => `          ${o.source}: ${o.why}`)] : []),
  ].join('\n')
}

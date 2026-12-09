import { createHash } from 'node:crypto'
import { estimateTokens, resource, sharedRuns } from '../../core/src/index.ts'
import { type ResolvedItem, fill } from './profiles.ts'
import { AGENTS, type AgentName, type Settings } from './settings.ts'

type Where = 'system' | 'user'

/**
 * `required`: refused without it. `droppable`: first to go when the packet is too big.
 * `kept`: may be absent, never dropped to fit.
 */
interface Entry {
  name: string
  where: Where
  need: 'required' | 'droppable' | 'kept'
}

const S = (name: string, need: Entry['need'] = 'kept'): Entry => ({ name, where: 'system', need })
const U = (name: string, need: Entry['need'] = 'kept'): Entry => ({ name, where: 'user', need })

/**
 * What each agent may see, in order: stable text first, the task last (SPEC §4).
 * `prompt`, `items`, `items-near-task` and `task` are filled by the builder; every
 * other entry is an input the coordinator names. An input not listed is refused.
 */
export const RECIPES: Record<AgentName, Entry[]> = {
  'scene-setter': [S('prompt'), S('reference', 'required'), U('avoid', 'droppable'), U('task')],
  writer: [S('prompt'), S('items'), S('reference', 'droppable'), U('lore', 'droppable'), U('recent', 'droppable'), U('brief'), U('scene'), U('draft'), U('selection'), U('notes'), U('instruction'), U('items-near-task'), U('task')],
  evaluator: [S('prompt'), S('reference', 'droppable'), S('glossary', 'droppable'), U('context-set', 'required'), U('history', 'droppable'), U('comments'), U('answers'), U('rule'), U('description'), U('drafts'), U('task')],
  describer: [S('prompt'), U('set-a', 'required'), U('set-b', 'required'), U('task')],
  comparer: [S('prompt'), S('reference', 'droppable'), U('version-a', 'required'), U('version-b', 'required'), U('task')],
  checker: [S('prompt'), S('reference', 'required'), U('scene'), U('draft', 'required'), U('task')],
  planner: [S('prompt'), U('outline'), U('state', 'droppable'), U('dossier', 'droppable'), U('recent', 'droppable'), U('direction'), U('template'), U('task')],
  continuity: [S('prompt'), U('state', 'droppable'), U('quoted', 'droppable'), U('brief'), U('draft', 'required'), U('task')],
  'record-keeper': [S('prompt'), S('formats'), U('state', 'droppable'), U('brief'), U('scene', 'required'), U('task')],
  'story-setup': [S('prompt'), U('book', 'required'), U('formats'), U('limits'), U('task')],
}

/** Agents whose recipe takes profile items. Fixed items reach every agent they name. */
const TAKES_ITEMS = (agent: AgentName) => RECIPES[agent].some((e) => e.name === 'items')

export interface Input {
  name: string
  /** Where it came from, for the log. */
  source: string
  text: string
}

/** What the coordinator wants done, and with exactly what. */
export interface Order {
  agent: AgentName
  /** For the log, e.g. "training round 2 · s03 · after". */
  label: string
  task: string
  settings: Settings
  /** The context set. Only items meant for this agent are used. */
  items?: ResolvedItem[]
  inputs?: Input[]
  /** Items that copy this text are left out when the writer may not see the reference. */
  referenceText?: string
  /** The agent's last answer, and why it could not be used. */
  rejected?: { answer: string; why: string }
}

export interface Packet {
  ok: true
  /** Same content, same id. */
  id: string
  agent: AgentName
  label: string
  messages: { role: Where; content: string }[]
  included: { source: string; tokens: number; where: Where }[]
  omitted: { source: string; why: string }[]
  /** Things worth knowing that did not stop the packet, such as unfilled placeholders. */
  notes: string[]
  tokens: number
  limit: number
}

export interface Refusal {
  ok: false
  reason: string
}

interface Slot {
  entry: string
  source: string
  text: string
  where: Where
  tokens: number
  /** Lower goes first when space runs out; undefined: never dropped. */
  dropRank?: number
}

const tokens = (text: string) => estimateTokens(text, 0.1)
const esc = (s: string) => s.replace(/"/g, "'")

/** Order in, exact packet out; or a refusal saying why. Same inputs, same packet. */
export function buildPacket(order: Order): Packet | Refusal {
  try {
    return assemble(order)
  } catch (e) {
    return { ok: false, reason: `${order.agent} (${order.label}): ${(e as Error).message}` }
  }
}

function renderItem(item: ResolvedItem, s: Settings): { text: string; unfilled: string[] } {
  const parts = [item.text]
  if (item.excerpt && s.referenceForWriter === 'excerpts') parts.push(`<excerpt>\n${item.excerpt}\n</excerpt>`)
  for (const e of item.examples) parts.push(`<example>\n<before>\n${e.before}\n</before>\n<after>\n${e.after}\n</after>\n</example>`)
  const { text, unfilled } = fill(parts.join('\n'), s.placeholders)
  return { text: `<rule name="${item.name}">\n${text}\n</rule>`, unfilled }
}

function assemble(order: Order): Packet {
  if (!AGENTS.includes(order.agent)) throw new Error(`there is no agent "${order.agent}"`)
  const recipe = RECIPES[order.agent]
  const connection = order.settings.agents[order.agent]
  const inputs = order.inputs ?? []
  const omitted: Packet['omitted'] = []
  const notes: string[] = []

  // 1. Only what the recipe allows.
  for (const i of inputs) {
    const e = recipe.find((r) => r.name === i.name)
    if (!e || ['prompt', 'items', 'items-near-task', 'task'].includes(i.name)) throw new Error(`may not be given "${i.name}" (${i.source})`)
  }
  const given = inputs.filter((i) => i.text.trim())
  for (const e of recipe) if (e.need === 'required' && !given.some((i) => i.name === e.name)) throw new Error(`needs "${e.name}", and none was given`)
  for (const i of inputs) if (!i.text.trim()) omitted.push({ source: i.source, why: 'there is nothing in it' })

  // 2. Items: fixed ones for every agent they name; the rest only for agents whose recipe takes items.
  const items: ResolvedItem[] = []
  for (const item of order.items ?? []) {
    if (!item.for.includes(order.agent)) continue
    if (!item.fixed && !TAKES_ITEMS(order.agent)) continue
    if (!item.fixed && order.settings.referenceForWriter === 'none' && order.referenceText) {
      const copied = sharedRuns([item.text, ...item.examples.flatMap((e) => [e.before, e.after])].join('\n'), order.referenceText, order.settings.maxSharedRun)
      if (copied.length) {
        omitted.push({ source: `item ${item.name}`, why: `copies the reference's wording: "${copied[0]}"` })
        continue
      }
    }
    items.push(item)
  }
  const droppableItems = items.filter((i) => !i.fixed && !i.required).sort((a, b) => a.priority - b.priority)

  // 3. Every piece, in recipe order.
  const slots: Slot[] = []
  const add = (entry: string, where: Where, source: string, text: string, dropRank?: number) => slots.push({ entry, source, text, where, tokens: tokens(text), dropRank })
  const addItems = (where: Where, list: ResolvedItem[]) => {
    for (const item of list) {
      const r = renderItem(item, order.settings)
      for (const u of r.unfilled) notes.push(`item ${item.name}: {{${u}}} has no value`)
      const rank = droppableItems.indexOf(item)
      add(item.fixed ? 'fixed' : 'items', where, `item ${item.name}${item.fixed ? ' (fixed)' : ` (from ${item.from})`}`, r.text, rank === -1 ? undefined : rank)
    }
  }
  const droppableEntries = recipe.filter((e) => e.need === 'droppable')
  for (const e of recipe) {
    if (e.name === 'prompt') {
      const p = resource(`${order.agent}.md`)
      add('prompt', e.where, p.source, p.text)
      addItems(e.where, items.filter((i) => i.fixed))
    } else if (e.name === 'items') addItems(e.where, items.filter((i) => !i.fixed && !i.nearTask))
    else if (e.name === 'items-near-task') addItems(e.where, items.filter((i) => !i.fixed && i.nearTask))
    else if (e.name === 'task') {
      if (order.rejected) add('task', e.where, 'your last answer', `<your-last-answer>\n${order.rejected.answer.trim()}\n</your-last-answer>`)
      const why = order.rejected ? `\n\nYour last answer could not be used. Answer again in full, fixing this: ${order.rejected.why}` : ''
      add('task', e.where, 'task', `<task>\n${order.task.trim()}${why}\n</task>`)
    } else {
      const list = given.filter((i) => i.name === e.name)
      const base = 1000 * (droppableEntries.length - droppableEntries.indexOf(e))
      list.forEach((i, n) => add(e.name, e.where, i.source, `<${e.name} source="${esc(i.source)}">\n${i.text.trim()}\n</${e.name}>`, e.need === 'droppable' ? base + (list.length - n) : undefined))
    }
  }

  // 4. Fit the limit: optional items first, lowest priority first; then droppable inputs, last in the recipe first.
  const total = () => slots.reduce((n, s) => n + s.tokens, 0)
  // Item ranks are below 1000; input ranks start at 1000.
  const dropOrder = slots.filter((s) => s.dropRank !== undefined).sort((a, b) => a.dropRank! - b.dropRank!)
  while (total() > connection.maxInput) {
    const drop = dropOrder.shift()
    if (!drop) throw new Error(`what it must have is ~${total()} tokens, over its limit of ${connection.maxInput}: ${slots.map((s) => `${s.source} ${s.tokens}`).join(', ')}`)
    slots.splice(slots.indexOf(drop), 1)
    omitted.push({ source: drop.source, why: `over the ${connection.maxInput}-token limit` })
  }

  const content = (where: Where) => slots.filter((s) => s.where === where).map((s) => s.text).join('\n\n')
  const messages: Packet['messages'] = [
    { role: 'system', content: content('system') },
    { role: 'user', content: content('user') },
  ]
  return {
    ok: true,
    id: createHash('sha256').update(JSON.stringify(messages)).digest('hex').slice(0, 12),
    agent: order.agent,
    label: order.label,
    messages,
    included: slots.map(({ source, tokens, where }) => ({ source, tokens, where })),
    omitted,
    notes,
    tokens: total(),
    limit: connection.maxInput,
  }
}

/** Short listing for logs and the command line. */
export function renderPacket(p: Packet): string {
  const rows = (where: string) => p.included.filter((i) => i.where === where).map((i) => `  ${String(i.tokens).padStart(6)}  ${i.source}`)
  return [
    `${p.agent} · ${p.label} · ~${p.tokens} of ${p.limit} tokens · packet ${p.id}`,
    ' system:',
    ...rows('system'),
    ' user:',
    ...rows('user'),
    ...(p.omitted.length ? [' left out:', ...p.omitted.map((o) => `          ${o.source}: ${o.why}`)] : []),
    ...(p.notes.length ? [' notes:', ...p.notes.map((n) => `          ${n}`)] : []),
  ].join('\n')
}

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildPacket, type Order, type Packet } from '../src/packet.ts'
import { FIXED_ITEMS, type ResolvedItem } from '../src/profiles.ts'
import { DEFAULT_SETTINGS, type Settings } from '../src/settings.ts'

const rule = (name: string, text: string, extra: Partial<ResolvedItem> = {}): ResolvedItem => ({ name, text, for: ['writer'], nearTask: false, required: false, priority: 0, examples: [], from: 'p', replaces: [], ...extra })
const settings = (over: (s: Settings) => void = () => {}): Settings => {
  const s = structuredClone(DEFAULT_SETTINGS)
  over(s)
  return s
}
const order = (o: Partial<Order> = {}): Order => ({ agent: 'writer', label: 'test', task: 'Write it.', settings: settings(), items: [...FIXED_ITEMS, rule('pace', 'Keep it brisk.')], inputs: [{ name: 'scene', source: 'prompt p01', text: 'Two strangers in a storm.' }], ...o })
const ok = (p: ReturnType<typeof buildPacket>): Packet => {
  if (!p.ok) assert.fail(p.reason)
  return p
}

test('a packet holds only what the recipe allows; anything else is refused', () => {
  const p = buildPacket(order({ inputs: [{ name: 'glossary', source: 'glossary', text: 'secret wordings' }] }))
  assert.ok(!p.ok && /may not be given "glossary"/.test(p.reason))
  const c = buildPacket(order({ agent: 'checker', inputs: [{ name: 'draft', source: 'd', text: 'x' }] }))
  assert.ok(!c.ok && /needs "reference"/.test(c.reason))
  // The writer's recipe has no scores, no context-set and no reference by name other than its own slot.
  for (const name of ['context-set', 'history', 'comments', 'version-a']) assert.equal(buildPacket(order({ inputs: [{ name, source: name, text: 'x' }] })).ok, false, name)
})

test('stable text first, the task last; an item can sit next to the task', () => {
  const p = ok(buildPacket(order({ items: [...FIXED_ITEMS, rule('pace', 'Keep it brisk.'), rule('last', 'End on an image.', { nearTask: true })] })))
  const [system, user] = p.messages.map((m) => m.content)
  assert.ok(system.startsWith('You are the writer'))
  assert.ok(system.indexOf('name="minors"') < system.indexOf('name="pace"'))
  assert.ok(!system.includes('name="last"'))
  assert.ok(user.indexOf('<scene') < user.indexOf('name="last"') && user.indexOf('name="last"') < user.indexOf('<task>'))
  assert.ok(user.trimEnd().endsWith('</task>'))
  assert.equal(p.id, ok(buildPacket(order({ items: [...FIXED_ITEMS, rule('pace', 'Keep it brisk.'), rule('last', 'End on an image.', { nearTask: true })] }))).id)
})

test('fixed items reach every agent they name, even those without profile items; others get no style', () => {
  const p = ok(buildPacket(order({ agent: 'planner', inputs: [], items: [...FIXED_ITEMS, rule('pace', 'Keep it brisk.', { for: ['writer', 'planner'] })] })))
  assert.match(p.messages[0].content, /name="minors"/)
  assert.doesNotMatch(p.messages[0].content, /name="pace"/)
  const c = ok(buildPacket(order({ agent: 'continuity', inputs: [{ name: 'draft', source: 'd', text: 'x' }] })))
  assert.doesNotMatch(c.messages.map((m) => m.content).join(), /<rule/)
})

test('over the limit: optional items go first, lowest priority first; then droppable inputs; required ones are never cut', () => {
  const long = 'word '.repeat(900)
  const items = [...FIXED_ITEMS, rule('low', long, { priority: 0 }), rule('high', long, { priority: 5 }), rule('must', 'Short and required.', { required: true })]
  const inputs = [{ name: 'recent', source: 'recent text', text: long }, { name: 'brief', source: 'brief', text: 'The brief.' }]
  const s = settings((x) => (x.agents.writer.maxInput = 2000))
  const p = ok(buildPacket(order({ settings: s, items, inputs })))
  assert.deepEqual(p.omitted.map((o) => o.source), ['item low (from p)', 'item high (from p)'])
  assert.ok(p.included.some((i) => i.source === 'recent text') && p.included.some((i) => i.source === 'item must (from p)'))
  const tight = ok(buildPacket(order({ settings: settings((x) => (x.agents.writer.maxInput = 900)), items, inputs })))
  assert.ok(tight.omitted.some((o) => o.source === 'recent text'))
  const refused = buildPacket(order({ settings: settings((x) => (x.agents.writer.maxInput = 200)), items, inputs }))
  assert.ok(!refused.ok && /over its limit of 200/.test(refused.reason))
})

test('excerpts show only when the writer may see them; copied items are left out, with the reason logged', () => {
  const ref = 'the lighthouse keeper brought bread and bad news and set both on the table'
  const items = [...FIXED_ITEMS, rule('x', 'Pair kindness with bad news.', { excerpt: 'brought bread and bad news' }), rule('copy', `Do this: ${ref}.`)]
  const none = ok(buildPacket(order({ items, referenceText: ref })))
  assert.doesNotMatch(none.messages[0].content, /<excerpt>/)
  assert.ok(none.omitted.some((o) => o.source === 'item copy' && /copies the reference/.test(o.why)))
  const ex = ok(buildPacket(order({ items, referenceText: ref, settings: settings((s) => (s.referenceForWriter = 'excerpts')) })))
  assert.match(ex.messages[0].content, /<excerpt>\nbrought bread and bad news\n<\/excerpt>/)
})

test('placeholders are filled from settings; an unfilled one is noted', () => {
  const p = ok(buildPacket(order({ items: [...FIXED_ITEMS, rule('n', '{{char}} never says {{other}}.')], settings: settings((s) => (s.placeholders = { char: 'Mai' })) })))
  assert.match(p.messages[0].content, /Mai never says \{\{other\}\}/)
  assert.deepEqual(p.notes, ['item n: {{other}} has no value'])
})

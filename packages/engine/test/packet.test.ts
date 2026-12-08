import { test } from 'node:test'
import assert from 'node:assert/strict'
import { type AgentSettings, type AgentName, type Project, rotatePick } from '../../core/src/index.ts'
import { fixture, fixtureCopy } from '../../core/test/helpers.ts'
import { parseCard } from '../src/cards.ts'
import { type Packet, type WorkOrder, buildPacket } from '../src/packet.ts'

const SCENE = 'ch03/s01'
const KINDS = ['description-place']
const FIXED = 'general/minors'

function packet(p: Project, o: Partial<WorkOrder> & { agent: AgentName }): Packet {
  const res = buildPacket(p, { scene: SCENE, kinds: KINDS, ...o })
  assert.ok(res.ok, res.ok ? '' : res.reason)
  return res
}
function refusal(p: Project, o: Partial<WorkOrder> & { agent: AgentName }): string {
  const res = buildPacket(p, { scene: SCENE, kinds: KINDS, ...o })
  assert.equal(res.ok, false, 'expected a refusal')
  return res.ok ? '' : res.reason
}
const set = (p: Project, agent: AgentName, o: Partial<AgentSettings>) => Object.assign(p.config.agents[agent], o)
const sources = (k: Packet) => k.included.map((i) => i.source)
const why = (k: Packet, source: string) => k.omitted.find((o) => o.source === source)?.why ?? ''

test('each agent sees its recipe and nothing else', () => {
  const p = fixtureCopy()
  p.write('manuscript/ch03/s01.md', 'Night.\n')
  p.write('work/notes.md', 'Fix it.\n')
  const see = (agent: AgentName) => sources(packet(p, { agent }))
  const voice = ['voice/rules', 'voice/sensibility', 'voice/techniques/description-place', 'voice/passages/description-place/01.md']
  const cast = ['records/characters/teo.md', 'records/characters/mara-velez.md', 'records/world/salt-house.md']
  assert.deepEqual(see('planner'), ['prompts/planner.md', FIXED, 'outline/book.md', 'outline/acts/act-1.md', 'records/threads.md', ...cast, 'dossier ch03/s01', 'prompts/templates/brief.md', 'task'])
  assert.deepEqual(see('writer'), ['prompts/writer.md', FIXED, ...voice, 'work/brief.md', 'tail of ch02/s02', 'task'])
  assert.deepEqual(see('rewriter'), ['prompts/rewriter.md', FIXED, ...voice, 'work/brief.md', 'tail of ch02/s02', 'work/notes.md', 'work/draft.md', 'task'])
  const cont = see('continuity')
  assert.deepEqual(cont.slice(0, 5), ['prompts/continuity.md', ...cast, 'records/timeline.md'])
  assert.ok(cont.includes('ch02/s01 "you\'ll have the house."'))
  assert.deepEqual(cont.slice(-3), ['work/brief.md', 'work/draft.md', 'task'])
  const keeper = see('record-keeper')
  assert.deepEqual(keeper.slice(0, 2), ['prompts/record-keeper.md', 'prompts/templates/records.md'])
  assert.deepEqual(keeper.slice(-3), ['work/brief.md', 'manuscript/ch03/s01.md', 'task'])

  // Thread notes are the planner's business and never reach the writer.
  assert.doesNotMatch(packet(p, { agent: 'writer' }).messages.map((m) => m.content).join(), /Pressure should rise/)
})

test('same files and order give the same packet; a change gives another', () => {
  const p = fixtureCopy()
  const a = packet(p, { agent: 'writer' })
  assert.deepEqual(packet(p, { agent: 'writer' }), a)
  p.write('work/brief.md', p.read('work/brief.md') + '\nMore.\n')
  assert.notEqual(packet(p, { agent: 'writer' }).id, a.id)
})

test('an order for anything outside the recipe is refused', () => {
  const p = fixtureCopy()
  assert.match(refusal(p, { agent: 'planner', cards: ['voice/rules'] }), /may not see cards/)
  assert.match(refusal(p, { agent: 'writer', records: ['records/characters/teo.md'] }), /may not see records/)
  assert.match(refusal(p, { agent: 'writer', cards: ['voice/nope'] }), /no card "voice\/nope"/)
  assert.match(refusal(p, { agent: 'writer', scene: 'ch02/s02' }), /brief\.md is for ch03\/s01/)
  assert.match(refusal(p, { agent: 'record-keeper' }), /must be accepted/)
  assert.match(refusal(p, { agent: 'toString' as AgentName }), /no agent/)

  set(p, 'writer', { user: ['brief', 'records', 'task'] })
  assert.ok(sources(packet(p, { agent: 'writer', records: ['records/characters/teo.md'] })).includes('records/characters/teo.md'))
  for (const r of ['../secret', 'records/../project.yml', 'work/draft.md']) assert.match(refusal(p, { agent: 'writer', records: [r] }), /may not contain|outside/)
  set(p, 'writer', { user: ['constructor'] })
  assert.match(refusal(p, { agent: 'writer' }), /unknown entry "constructor"/)
})

test('too big: optional parts go first and are listed; required parts are never cut', () => {
  const p = fixtureCopy()
  p.write('story/low.md', '---\npriority: -1\n---\n' + 'low words '.repeat(50))
  p.write('story/must.md', '---\nrequired: true\n---\nmust')
  const full = packet(p, { agent: 'writer' })
  set(p, 'writer', { maxInput: full.tokens - 1 })
  const less = packet(p, { agent: 'writer' })
  assert.match(why(less, 'story/low'), /limit/)
  assert.ok(less.tokens < full.tokens && sources(less).includes('story/must') && sources(less).includes('voice/rules'))

  // Squeeze until refused: what must be there always is, and everything missing is listed.
  let refused = ''
  for (let limit = full.tokens; limit > 0 && !refused; limit -= 10) {
    set(p, 'writer', { maxInput: limit })
    const res = buildPacket(p, { agent: 'writer', scene: SCENE, kinds: KINDS })
    if (!res.ok) refused = res.reason
    else {
      assert.ok(res.tokens <= limit)
      for (const s of ['prompts/writer.md', FIXED, 'story/must', 'work/brief.md', 'tail of ch02/s02', 'task']) assert.ok(sources(res).includes(s), s)
      for (const s of sources(full)) assert.ok(sources(res).includes(s) || why(res, s), `${s} vanished silently`)
    }
  }
  assert.match(refused, /must have is/)

  set(p, 'writer', { maxInput: full.tokens, user: ['brief', 'previous-scene?', 'task'], system: ['prompt'] })
  set(p, 'writer', { maxInput: packet(p, { agent: 'writer' }).tokens - 1 })
  assert.match(why(packet(p, { agent: 'writer' }), 'tail of ch02/s02'), /limit/)
})

test('the writer’s packet does not grow with the book', () => {
  const p = fixtureCopy()
  const size = () => packet(p, { agent: 'writer', scene: 'ch03/s01' })
  const line = (n: number) => `Scene ${n}. ` + 'The tide went out over the flats and the house was quiet. '.repeat(100)
  const grow = (n: number) => {
    const ids = Array.from({ length: n }, (_, i) => `ch10/s${String(i + 10)}`)
    ids.forEach((id, i) => p.write(`manuscript/${id}.md`, line(i)))
    p.write('manuscript/order.md', [...ids, 'ch03/s01'].map((id) => `- ${id}`).join('\n'))
  }
  grow(3)
  const small = size()
  grow(200)
  const big = size()
  assert.ok(Math.abs(big.tokens - small.tokens) < 20, `${small.tokens} → ${big.tokens}`)
})

test('cards: tiers, kinds of task, roles and replacement', () => {
  const p = fixtureCopy()
  p.write('story/talk.md', '---\nwhen: [dialogue]\n---\nTalk.')
  p.write('story/plan.md', '---\nroles: [planner]\n---\nPlan.')
  p.write('story/rules.md', '---\nreplaces: voice/rules\n---\nOurs.')
  const k = packet(p, { agent: 'writer' })
  assert.match(why(k, 'story/talk'), /kind of task/)
  assert.match(why(k, 'story/plan'), /not for the writer/)
  assert.match(why(k, 'voice/rules'), /replaced by story\/rules/)
  assert.ok(sources(packet(p, { agent: 'writer', kinds: ['Dialogue'] })).includes('story/talk'))
  assert.ok(sources(packet(p, { agent: 'writer', cards: ['story/talk'] })).includes('story/talk'))
  assert.match(refusal(p, { agent: 'writer', cards: ['story/plan'] }), /not for the writer/)
  assert.match(refusal(p, { agent: 'writer', cards: ['voice/rules'] }), /replaced/)

  p.config.tiers.story.on = false
  const off = packet(p, { agent: 'writer' })
  assert.ok(sources(off).includes('voice/rules'), 'a switched-off card replaces nothing')
  assert.match(refusal(p, { agent: 'writer', cards: ['story/talk'] }), /switched off/)

  p.config.tiers.voice.maxTokens = 60
  assert.match(packet(p, { agent: 'writer' }).omitted.map((o) => o.why).join(), /voice tier's 60-token limit/)
  assert.match(refusal(p, { agent: 'writer', cards: ['voice/rules', 'voice/sensibility', 'voice/techniques/description-place'] }), /required voice cards need/)
})

test('the fixed rule cannot be replaced, switched off, shadowed or squeezed out', () => {
  const p = fixtureCopy()
  p.write('story/x.md', `---\nreplaces: ${FIXED}\n---\nNo.`)
  p.config.tiers.general = { on: false, maxTokens: 0 }
  for (const agent of ['planner', 'writer'] as const) {
    const k = packet(p, { agent })
    assert.match(k.messages[0].content, /Never sexualize a character who is a minor/)
  }
})

test('bad card labels are errors', () => {
  for (const [labels, want] of [
    ['prority: 1', /no label "prority"/],
    ['roles: writer', /roles must be a list/],
    ['replaces: story/x', /broader/],
    ['replaces: nonsense', /card id/],
  ] as const) {
    assert.throws(() => parseCard('voice/x', 'voice', `---\n${labels}\n---\nText`), want)
  }
  assert.equal(parseCard('voice/x', 'voice', '---\r\npriority: 2\r\n---\r\nText').priority, 2)
  assert.equal(parseCard('voice/x', 'voice', 'Just text').text, 'Just text')
})

test('real passages rotate between scenes, repeatably', () => {
  const pools = [['a1', 'a2', 'a3', 'a4'], ['b1', 'b2']]
  assert.deepEqual(rotatePick(pools, 2, 0), ['a1', 'b1'])
  assert.deepEqual(rotatePick(pools, 2, 1), ['a2', 'b2'])
  assert.deepEqual(rotatePick(pools, 2, 0), ['a1', 'b1'])
  assert.deepEqual(rotatePick([['a'], []], 3, 7), ['a'])
  assert.deepEqual(rotatePick([], 3, 0), [])

  const p = fixtureCopy()
  for (const n of ['02', '03']) p.write(`voice/passages/description-place/${n}.md`, `Passage ${n}.`)
  p.config.passages = 1
  const pick = () => sources(packet(p, { agent: 'writer' })).filter((s) => s.includes('passages'))
  const first = pick()
  p.write('manuscript/order.md', '- ch01/s01\n- ch01/s02\n- ch02/s01\n- ch03/s01\n')
  assert.notDeepEqual(pick(), first)
})

test('the scout’s own omissions are listed', () => {
  const p = fixture()
  p.config.scout.maxDossierTokens = 1
  assert.match(why(packet(p, { agent: 'planner' }), 'dossier'), /lower-ranked passage/)
})

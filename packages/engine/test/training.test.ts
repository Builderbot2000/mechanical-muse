import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FourWayTest } from '../src/fourway.ts'
import { Trainer } from '../src/training.ts'
import { agentOf, type FakeRequest } from './fake-deepseek.ts'
import { BOOK, withFake } from './helpers.ts'

const text = (r: FakeRequest) => r.messages.map((m) => m.content ?? '').join('\n')
const CHAPTER_1 = 'rain came down on the old harbor town'
const CHAPTER_2 = 'lighthouse keeper brought bread'

async function trainer(t: Parameters<typeof withFake>[0], o: Parameters<typeof withFake>[1] = {}) {
  const env = await withFake(t, o)
  env.lib.addReference('book', BOOK, { kind: 'text', exclude: [1] })
  env.lib.createProfile('style', { reference: 'book' })
  return { ...env, tr: new Trainer(env.lib, 'style', env.host('style')) }
}

test('scene prompts: practice at the profile\'s variation, held-back ones at every level', async (t) => {
  const { tr } = await trainer(t)
  await tr.makePrompts()
  const p = tr.session().prompts
  assert.equal(p.filter((x) => !x.heldBack).length, 9)
  assert.ok(p.filter((x) => !x.heldBack).every((x) => x.variation === 'far'))
  assert.deepEqual(p.filter((x) => x.heldBack).map((x) => x.variation), ['near', 'medium', 'far', 'far'])
  assert.deepEqual(await tr.makePrompts(), [])
})

test('a steered round: drafts, comments on highlighted text, proposed edits, a redo, and a blind choice', async (t) => {
  const { tr, fake, lib } = await trainer(t)
  await tr.makePrompts()
  let r = await tr.startRound('steered')
  assert.equal(r.scenes.length, 3)
  assert.ok(r.scenes.every((id) => !tr.prompt(id).heldBack))
  assert.throws(() => tr.comment(r.n, { scene: r.scenes[0], quote: 'not in the draft', text: 'x' }), /not in the draft/)
  tr.comment(r.n, { scene: r.scenes[0], quote: 'said Rin', text: 'Too many tags.' })
  r = await tr.propose(r.n)
  assert.equal(r.state, 'proposed')
  assert.deepEqual(r.proposals.map((e) => e.name), ['dialogue-tags'])
  const evaluator = text(fake.of('evaluator').at(-1)!)
  assert.match(evaluator, /<comments[^>]*>\n- p0\d "said Rin": Too many tags\./)
  assert.match(evaluator, /no rules yet/)
  r = await tr.approve(r.n)
  assert.equal(r.state, 'compare')
  const redo = fake.of('writer').at(-1)!
  assert.match(text(redo), /name="dialogue-tags"/)
  assert.match(text(redo), /<notes[^>]*>\nCut the tags\./)
  for (const id of r.scenes) r = tr.pick(r.n, id, r.shownFirst[id] === 'after' ? 'A' : 'B')
  assert.deepEqual([r.state, r.result], ['done', 'kept'])
  assert.ok(lib.resolve('style').items.some((i) => i.name === 'dialogue-tags' && i.from === 'style'))
  assert.match(lib.history('style').at(-1)!.what, /round 1: set dialogue-tags/)
  // Every draft is kept.
  for (const id of r.scenes) assert.ok(tr.draft(r.n, id, 'before') && tr.draft(r.n, id, 'after'))
  // The writer never saw the reference; the evaluator never saw the benchmark chapter.
  assert.ok(fake.of('writer').every((q) => !text(q).includes('<reference')))
  assert.ok(fake.requests.every((q) => !text(q).includes(CHAPTER_1)))
  assert.ok(fake.of('evaluator').some((q) => text(q).includes(CHAPTER_2)))
})

test('steered: the evaluator may ask; preferring the old drafts drops the edit', async (t) => {
  let asked = false
  const { tr, lib } = await trainer(t, { reply: (r) => (agentOf(r) === 'evaluator' && !asked ? ((asked = true), '{"question": "Which tags do you mean?", "edits": []}') : undefined) })
  tr.addPrompt('A woman returns a library book forty years late.')
  let r = await tr.startRound('steered')
  tr.comment(r.n, { scene: r.scenes[0], quote: '', text: 'The tags.' })
  r = await tr.propose(r.n)
  assert.deepEqual([r.state, r.question], ['question', 'Which tags do you mean?'])
  r = await tr.answer(r.n, 'Said, mostly.')
  assert.equal(r.state, 'proposed')
  r = await tr.approve(r.n)
  r = tr.pick(r.n, r.scenes[0], r.shownFirst[r.scenes[0]] === 'before' ? 'A' : 'B')
  assert.equal(r.result, 'dropped')
  assert.ok(!lib.resolve('style').items.some((i) => i.name === 'dialogue-tags'))
})

test('automatic training: term check with the blind describer, comparison in both orders, held-back check', async (t) => {
  const { tr, fake, lib } = await trainer(t)
  const why = await tr.train(2)
  const [r1, r2] = tr.rounds()
  assert.deepEqual([r1.result, r1.terms[0].matched], ['kept', true])
  assert.ok(Object.values(r1.votes).every((v) => v.winner === 'after'))
  assert.equal(r2.result, 'dropped') // The same rule again: no better.
  assert.equal(tr.session().heldBack.length, 1)
  assert.ok(tr.session().heldBack[0].passed)
  assert.equal(why, '2 round(s) done')
  assert.equal(tr.glossary()[0].worked, true)
  // Judges' answer formats offer every choice, so the example does not hand them a verdict.
  assert.ok(fake.of('comparer').every((q) => text(q).includes('"closer": "A" or "B"')))
  assert.ok(fake.of('checker').every((q) => text(q).includes('"mannerisms": true or false, "borrowed": true or false')))
  assert.ok(fake.of('evaluator').filter((q) => text(q).includes('"matches"')).every((q) => text(q).includes('"matches": true or false')))
  // The describer never learns the rule.
  assert.ok(fake.of('describer').every((q) => !text(q).includes('Let most lines of dialogue stand')))
  // After a held-back run the evaluator learns only whether it passed.
  assert.match(text(fake.of('evaluator').filter((q) => text(q).includes('"edits"')).at(-1)!), /Held-back check after round 1: passed/)
  const held = tr.session().prompts.filter((p) => p.heldBack).map((p) => p.text)
  assert.ok(fake.requests.filter((q) => agentOf(q) !== 'writer' && agentOf(q) !== 'checker').every((q) => held.every((h) => !text(q).includes(h))))
  assert.ok(lib.resolve('style').items.some((i) => i.name === 'dialogue-tags'))
})

test('automatic training picks up a round that a call limit stopped, without redoing finished steps', async (t) => {
  const { tr, fake, lib, host } = await trainer(t)
  await tr.makePrompts()
  const full = structuredClone(lib.loadProfile('style').settings)
  lib.updateProfile('style', { settings: { ...full, limits: { maxCalls: 6, minutes: 45 } } }, 'small limit')
  await assert.rejects(new Trainer(lib, 'style', host('style')).train(1), /model calls/)
  const stopped = tr.rounds()[0]
  assert.notEqual(stopped.state, 'done')
  const before = Object.fromEntries(stopped.scenes.map((id) => [id, tr.draft(1, id, 'before')]))
  lib.updateProfile('style', { settings: full }, 'limit back')
  await new Trainer(lib, 'style', host('style')).train(1)
  const [r] = tr.rounds()
  assert.equal(tr.rounds().length, 1)
  assert.deepEqual([r.result, r.terms.length], ['kept', 1])
  // The drafts made before the stop were kept, not written again.
  for (const id of r.scenes) assert.equal(tr.draft(1, id, 'before'), before[id])
})

test('earning a place: an item that makes no difference is deleted; one that helps stays', async (t) => {
  const { tr, lib } = await trainer(t)
  tr.addPrompt('Two neighbors share one ladder.')
  lib.editProfile('style', [{ op: 'set', name: 'helps', item: { text: 'Be brief.', for: ['writer'], nearTask: false, required: false, priority: 0, examples: [] } }], 'add')
  const [kept] = await tr.prune('automatic')
  assert.equal(kept.result, 'dropped') // The removal was dropped: the item stays.
  assert.ok(lib.resolve('style').items.some((i) => i.name === 'helps'))

  const env = await trainer(t, { reply: (r) => (agentOf(r) === 'comparer' ? '{"closer": "A"}' : undefined) })
  env.tr.addPrompt('Two neighbors share one ladder.')
  env.lib.editProfile('style', [{ op: 'set', name: 'idle', item: { text: 'Be brief.', for: ['writer'], nearTask: false, required: false, priority: 0, examples: [] } }], 'add')
  const [gone] = await env.tr.prune('automatic')
  assert.equal(gone.result, 'kept')
  assert.ok(!env.lib.resolve('style').items.some((i) => i.name === 'idle'))
})

test('proposed rules may not copy the reference; examples the writer borrows from are taken off', async (t) => {
  const copying = { question: null, faults: [], edits: [{ op: 'set', name: 'x', text: 'Write like: the lighthouse keeper brought bread and bad news, and set both.' }] }
  const { tr, fake } = await trainer(t, { reply: (r) => (agentOf(r) === 'evaluator' ? JSON.stringify(copying) : undefined) })
  tr.addPrompt('A pilot lands in the wrong country.')
  const r = await tr.startRound('automatic')
  await assert.rejects(tr.propose(r.n), /no usable answer.*copies the reference/s)
  assert.match(text(fake.of('evaluator').at(-1)!), /Your last answer could not be used/)

  const after = 'Rin spoke up from beside the open door at last'
  const example = { question: null, faults: [], edits: [{ op: 'set', name: 'tags', text: 'Fewer tags.', examples: [{ before: 'said Rin from the doorway', after }] }] }
  const env = await trainer(t, {
    reply: (q) => {
      if (agentOf(q) === 'evaluator') return JSON.stringify(example)
      if (agentOf(q) === 'writer' && text(q).includes('<example>')) return `${after}, and nothing else happened. Written with: tags.`
      return undefined
    },
  })
  env.tr.addPrompt('A pilot lands in the wrong country.')
  const s = await env.tr.startRound('automatic')
  await env.tr.propose(s.n)
  const done = await env.tr.approve(s.n)
  const tried = done.tried[0]
  assert.ok(tried.op === 'set' && tried.item.examples.length === 0)
})

test('the four-way test: the same new scenes four ways, read blind, revealed after every pick', async (t) => {
  const { tr, fake, lib } = await trainer(t)
  lib.editProfile('style', [{ op: 'set', name: 'tags', item: { text: 'Fewer tags.', for: ['writer'], nearTask: false, required: false, priority: 0, examples: [{ before: 'a', after: 'b' }], excerpt: 'brought bread and bad news' } }], 'add')
  const f = new FourWayTest(tr)
  const run = await f.start()
  assert.equal(run.prompts.length, 4)
  const writers = fake.of('writer').map(text)
  assert.equal(writers.length, 16)
  assert.equal(writers.filter((w) => w.includes('<reference')).length, 4)
  assert.ok(writers.filter((w) => w.includes('<reference')).every((w) => !w.includes('name="tags"')))
  assert.equal(writers.filter((w) => w.includes('<excerpt>')).length, 4)
  assert.equal(writers.filter((w) => w.includes('<example>')).length, 4)
  assert.equal(f.results(1).done, false)
  for (const p of run.prompts) f.pick(1, p.id, 'C')
  const res = f.results(1)
  assert.ok(res.done && Object.values(res.tally!).reduce((a, b) => a + b, 0) === 4)
})

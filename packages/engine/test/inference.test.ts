import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Reader, setUpStory } from '../src/inference.ts'
import { agentOf, type FakeRequest, PROSE } from './fake-deepseek.ts'
import { BOOK, withFake } from './helpers.ts'

const text = (r: FakeRequest) => r.messages.map((m) => m.content ?? '').join('\n')
const MARA = '# Mara Velez\nas of: start\nwhere: the quay\nwants (now): to count the boats right\n'

async function reader(t: Parameters<typeof withFake>[0], o: Parameters<typeof withFake>[1] = {}) {
  const env = await withFake(t, o)
  env.lib.createProfile('style')
  env.lib.editProfile('style', [{ op: 'set', name: 'tags', item: { text: 'Fewer tags.', for: ['writer'], nearTask: false, required: false, priority: 0, examples: [] } }], 'add')
  env.lib.createWork('tale', { parents: ['style'] })
  const r = new Reader(env.lib, 'tale', env.host('works/tale'))
  r.story.write('state/characters/mara-velez.md', MARA)
  r.story.write('state/key-facts.md', '- The harbor floods every spring.\n')
  return { ...env, r }
}

test('Continue: the planner writes a brief, the writer streams the scene; every take is kept', async (t) => {
  const { r, fake } = await reader(t)
  const pieces: string[] = []
  const { scene, take } = await r.continue({ direction: 'Mara finds a boat that is not hers.', onText: (p) => pieces.push(p) })
  assert.equal(scene, 'ch01/s01')
  assert.ok(pieces.length > 1 && pieces.join('').trim() === take.text)
  const planner = text(fake.of('planner')[0])
  assert.match(planner, /The reader wants this to happen next: Mara finds a boat/)
  assert.doesNotMatch(planner, /name="tags"/)
  const writer = text(fake.of('writer')[0])
  assert.match(writer, /<brief[^>]*>\n# Brief: ch01\/s01/)
  assert.match(writer, /state\/key-facts.md \(key facts\)/)
  assert.match(writer, /state\/characters\/mara-velez.md \(named in the brief\)/) // "Mara" in the direction
  const again = await r.retry(scene)
  assert.deepEqual(r.takes(scene).map((x) => x.n), [1, 2])
  assert.notEqual(again.text, take.text)
})

test('Keep: the scene joins the manuscript; continuity and the state update run behind it; hand edits win', async (t) => {
  const keeper = (q: FakeRequest) => {
    if (agentOf(q) !== 'record keeper') return undefined
    const turns = q.messages.filter((m) => m.role === 'tool').length
    if (turns === 0) return { name: 'write_state', args: { path: 'state/characters/mara-velez.md', content: MARA.replace('as of: start', 'as of: ch01/s01').replace('the quay', 'the kitchen') } }
    if (turns === 1) return { name: 'append_timeline', args: { lines: ['- ch01/s01 | Day 1 | A thing happened.'] } }
    return 'Done.'
  }
  const { r, fake } = await reader(t, { fatalRounds: 1, reply: keeper })
  await r.continue()
  r.editState('state/characters/mara-velez.md', MARA.replace('the quay', 'the lighthouse'))
  assert.throws(() => r.editState('state/characters/mara-velez.md', MARA + 'mood: grim\n'), /Unknown field/)
  r.keep('ch01/s01', 1)
  assert.match(r.story.read('manuscript/ch01/s01.md'), /Haruki sneezed/)
  await r.background
  assert.equal(fake.of('continuity checker').length, 1)
  assert.match(r.story.read('state/timeline.md'), /ch01\/s01 \| Day 1/)
  assert.ok(r.flags().some((f) => /contradiction/.test(f.what)))
  assert.ok(r.story.exists('history/ch01-s01/state/timeline.md'))
  assert.match(r.story.read('state/characters/mara-velez.md'), /the lighthouse/)
  assert.ok(r.flags().some((f) => /edited by hand/.test(f.what)))
  r.releaseHandEdit('state/characters/mara-velez.md')
  assert.deepEqual(r.handEdits(), {})
  assert.deepEqual(r.chapters().map((c) => c.scenes.map((s) => s.id)), [['ch01/s01']])
  assert.equal(r.nextScene(), 'ch01/s02')
  assert.equal(r.nextScene(true), 'ch02/s01')
})

test('Revise and Edit: a new version of the selection; later scenes are flagged, not rewritten; forks keep the state as it stood', async (t) => {
  const { r } = await reader(t, { reply: (q) => (agentOf(q) === 'writer' && text(q).includes('<selection') ? 'Bless you, said nobody.' : undefined) })
  for (let i = 0; i < 2; i++) {
    const { scene, take } = await r.continue()
    r.keep(scene, take.n)
    await r.background
  }
  const replacement = await r.revise('ch01/s01', '"Bless you," said Rin', 'Make it sadder.')
  assert.equal(replacement, 'Bless you, said nobody.')
  await assert.rejects(r.revise('ch01/s01', 'not there', 'x'), /not in the scene/)
  r.replace('ch01/s01', '"Bless you," said Rin', replacement)
  assert.match(r.story.sceneText('ch01/s01'), /said nobody/)
  assert.ok(r.flags().some((f) => f.scene === 'ch01/s02' && /may now conflict/.test(f.what)))
  const fork = r.fork('ch01/s01', 'tale-b')
  assert.deepEqual(fork.scenes(), ['ch01/s01'])
  assert.doesNotMatch(fork.story.read('state/timeline.md'), /ch01\/s02/)
  assert.deepEqual(fork.flags(), [])
})

test('write a chapter: unattended scenes with the evaluator\'s revision loop', async (t) => {
  let accept = false
  const { r, fake } = await reader(t, { reply: (q) => (agentOf(q) === 'evaluator' ? ((accept = !accept), accept ? '{"accept": false, "notes": "Cut the tags."}' : '{"accept": true}') : undefined) })
  const done = await r.writeChapter({ scenes: 2 })
  assert.deepEqual(done, ['ch01/s01', 'ch01/s02'])
  // Scene 1: notes, a rewrite, and a split comparison, so the first take stays. Scene 2: accepted at once.
  assert.equal(fake.of('comparer').length, 2)
  assert.equal(r.story.sceneText('ch01/s01'), r.takes('ch01/s01')[0].text)
  assert.equal(r.takes('ch01/s02').length, 1)
  assert.ok(fake.of('writer').some((q) => /<notes[^>]*>\nCut the tags/.test(text(q))))
  assert.equal(fake.of('record keeper').filter((q) => !q.messages.some((m) => m.role === 'tool')).length, 2) // one call per scene; each makes two requests
})

test('story setup reads the whole book; facts may come from it, prose may not', async (t) => {
  const files = (copy: boolean) => [
    '=== FILE outline/book.md',
    'A harbor story.',
    '=== FILE outline/acts/act-1.md',
    '## ch01 The count',
    '### s01 Boats  @Mara-Velez ~quay',
    `- ${copy ? 'The lighthouse keeper brought bread and bad news, and set both on the table' : 'Mara counts boats'}.`,
    '=== FILE state/characters/mara-velez.md',
    MARA,
    '=== FILE state/world/quay.md',
    '# Quay\nas of: start\nWet stone.',
  ].join('\n')
  let n = 0
  const { lib, host, fake } = await withFake(t, { reply: (q) => (agentOf(q) === 'story-setup' ? files(n++ === 0) : undefined) })
  lib.addReference('book', BOOK, { kind: 'text', exclude: [1] })
  lib.createProfile('style', { reference: 'book' })
  lib.createWork('fan', { parents: ['style'] })
  await setUpStory(lib, 'fan', host('works/fan'), { premise: 'Mara loses count.', scenes: 1, words: 800 })
  assert.equal(n, 2)
  assert.match(text(fake.of('story-setup')[1]), /copies the book's prose/)
  assert.match(text(fake.of('story-setup')[0]), /rain came down on the old harbor/) // chapter 1 too
  const s = lib.story('fan')
  assert.match(s.read('outline/acts/act-1.md'), /Mara counts boats/)
  assert.ok(s.exists('history/start/state/world/quay.md'))
  assert.equal(PROSE.length > 0, true)
})

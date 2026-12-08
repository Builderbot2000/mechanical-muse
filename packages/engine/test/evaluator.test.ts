import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readSceneLog, sharedRuns } from '../../core/src/index.ts'
import { fixtureCopy } from '../../core/test/helpers.ts'
import { loadPassages, readGuide, writeGuide } from '../src/cards.ts'
import { DeepSeekClient } from '../src/client.ts'
import { deepSeekJudge, plainTypography } from '../src/judge.ts'
import { Limiter, LimitError } from '../src/limits.ts'
import type { Host } from '../src/order.ts'
import { buildPacket } from '../src/packet.ts'
import { runScene } from '../src/pipeline.ts'
import { runPractice } from '../src/practice.ts'
import { type FakeRequest, type Reply, PROSE, fakeDeepSeek } from './fake-deepseek.ts'

const SCENE = 'ch03/s01'
type Who = 'evaluator' | 'comparer' | 'rewriter' | 'writer' | 'note-taker' | 'practice-writer' | 'continuity' | 'other'

function who(r: FakeRequest): Who {
  const s = r.messages[0].content ?? ''
  if (s.startsWith('You are the evaluator')) return 'evaluator'
  if (s.includes('"closer"')) return 'comparer'
  if (s.includes('received notes')) return 'rewriter'
  if (s.startsWith('You are the writer')) return 'writer'
  if (s.startsWith('You receive a passage from a novel')) return 'note-taker'
  if (s.startsWith('You are practicing')) return 'practice-writer'
  if (s.startsWith('You are the continuity')) return 'continuity'
  return 'other'
}
const text = (r: FakeRequest) => r.messages.map((m) => m.content).join('\n')

/** Replies by agent. A list is used up in order, and its last reply repeats. */
async function setup(t: TestContext, replies: Partial<Record<Who, Reply[] | ((r: FakeRequest) => Reply)>>, maxCalls = 100) {
  const used: Partial<Record<Who, number>> = {}
  const fake = await fakeDeepSeek({
    reply: (r) => {
      const w = who(r)
      const given = replies[w]
      if (!given || typeof given === 'function') return given?.(r)
      used[w] = (used[w] ?? 0) + 1
      return given[Math.min(used[w], given.length) - 1]
    },
  })
  t.after(fake.close)
  const p = fixtureCopy()
  p.config.approvals = { brief: false, scene: false, records: false }
  const logs: string[] = []
  const limiter = new Limiter({ maxCalls, deadlineMs: 20_000, maxTokensPerCall: 32000 })
  const client = new DeepSeekClient({ apiKey: 'sk-dummy', baseUrl: fake.url, limiter, retryDelayMs: 1 })
  const host: Host = { client, approve: async () => assert.fail('not asked for'), log: (l) => void logs.push(l) }
  return { fake, p, host, logs, of: (w: Who) => fake.requests.filter((r) => who(r) === w) }
}

const evaluation = (o: object = {}) => JSON.stringify({ accept: false, notes: [{ draft: 'smelled of dust', change: 'CHANGE-IT' }], guide: null, ...o })
const ACCEPT = '{"accept": true, "notes": [], "guide": null}'
/** A comparer that knows the better version when it sees it. */
const prefers = (word: string) => (r: FakeRequest) => `{"closer": "${/source="A">\n([\s\S]*?)<\/version>/.exec(text(r))?.[1].includes(word) ? 'A' : 'B'}"}`

test('a rewrite that is closer is kept; the notes went straight to the writer', async (t) => {
  const s = await setup(t, { evaluator: [evaluation({ guide: 'GUIDE-ONE' }), ACCEPT], rewriter: ['Better prose.'], comparer: prefers('Better') })
  const res = await runScene(s.p, SCENE, s.host)
  assert.deepEqual([res.status, res.rewrites], ['done', 1])
  assert.equal(s.p.sceneText(SCENE), 'Better prose.')
  assert.match(text(s.of('rewriter')[0]), /"smelled of dust"\n {2}CHANGE-IT/)
  // The evaluator's second look has its first notes and what came of them.
  assert.match(text(s.of('evaluator')[1]), /CHANGE-IT[\s\S]*The rewrite was kept/)
  // The guide waits until the scene is accepted, then reaches the next scene's writer.
  assert.doesNotMatch(text(s.of('rewriter')[0]), /GUIDE-ONE/)
  assert.equal(readGuide(s.p), 'GUIDE-ONE')
  await runScene(s.p, 'ch03/s02', s.host)
  assert.match(text(s.of('writer')[1]), /GUIDE-ONE/)
})

test('a rewrite that is no closer is set aside, and the evaluator is told', async (t) => {
  const s = await setup(t, { evaluator: [evaluation(), ACCEPT], rewriter: ['Worse prose.'], comparer: prefers('dust') })
  await runScene(s.p, SCENE, s.host)
  assert.equal(s.p.sceneText(SCENE), PROSE)
  assert.match(text(s.of('evaluator')[1]), /set aside: it was no closer[\s\S]*<draft[\s\S]*smelled of dust/)
})

test('a comparer that always names the same position cannot replace a draft', async (t) => {
  for (const always of ['A', 'B']) {
    const s = await setup(t, { evaluator: [evaluation()], rewriter: ['New prose.'], comparer: [`{"closer": "${always}"}`] })
    s.p.config.rewrites = 1
    await runScene(s.p, SCENE, s.host)
    assert.equal(s.p.sceneText(SCENE), PROSE)
  }
})

test('the comparer sees real passages and two versions, and nothing that tells them apart', async (t) => {
  const s = await setup(t, { evaluator: [evaluation(), ACCEPT], rewriter: ['Better prose.'], comparer: prefers('Better') })
  s.p.config.rewrites = 1
  await runScene(s.p, SCENE, s.host)
  const [first, second] = s.of('comparer').map(text)
  const swap = (x: string) => x.replace('Better prose.', '@').replace(PROSE, 'Better prose.').replace('@', PROSE)
  assert.equal(swap(first), second)
  assert.match(first, /<real-passage/)
  assert.doesNotMatch(first, /CHANGE-IT|<brief|<style-guide/)
})

test('facts come before style: a rewrite with more contradictions is not even compared', async (t) => {
  const fatal = '{"issues": [{"severity": "fatal"}]}'
  const s = await setup(t, { evaluator: [evaluation()], rewriter: ['Wrong prose.'], continuity: ['{"issues": []}', fatal] })
  s.p.config.rewrites = 1
  const res = await runScene(s.p, SCENE, s.host)
  assert.deepEqual([res.fatal, s.p.sceneText(SCENE), s.of('comparer').length], [0, PROSE, 0])

  const fixed = await setup(t, { rewriter: ['Right prose.'], continuity: [fatal, '{"issues": []}'] })
  assert.equal((await runScene(fixed.p, SCENE, fixed.host)).fatal, 0)
  assert.equal(fixed.p.sceneText(SCENE), 'Right prose.')
})

test('notes with made-up quotes never reach the writer', async (t) => {
  const made = { draft: 'never written', change: 'MADE-UP' }
  const madeAuthor = { draft: 'dust', author: 'the author never wrote this', change: 'MADE-UP' }
  const s = await setup(t, { evaluator: [evaluation({ notes: [made, madeAuthor, { draft: 'Haruki sneezed', change: 'REAL-ONE' }] }), ACCEPT], rewriter: ['x'] })
  await runScene(s.p, SCENE, s.host)
  assert.match(text(s.of('rewriter')[0]), /REAL-ONE/)
  assert.doesNotMatch(text(s.of('rewriter')[0]), /MADE-UP/)
  assert.ok(s.logs.some((l) => l.includes('2 evaluator note(s) dropped')))

  // With nothing usable left, it is asked again and told why; three failures end the run.
  const bad = await setup(t, { evaluator: [evaluation({ notes: [made] })] })
  await assert.rejects(runScene(bad.p, SCENE, bad.host), /evaluator gave no usable answer/)
  assert.equal(bad.of('evaluator').length, 3)
  assert.match(text(bad.of('evaluator')[1]), /could not be used[\s\S]*word for word/)
})

test('a guide over its size limit goes back to the evaluator', async (t) => {
  const s = await setup(t, { evaluator: [evaluation({ accept: true, guide: 'long words '.repeat(1500) }), evaluation({ accept: true, guide: 'Short.' })] })
  await runScene(s.p, SCENE, s.host)
  assert.match(text(s.of('evaluator')[1]), /the limit is 2500/)
  assert.equal(readGuide(s.p), 'Short.')
})

test('without real passages, or switched off, there is no evaluator, and the log says so', async (t) => {
  for (const off of [true, false]) {
    const s = await setup(t, {})
    if (off) s.p.config.evaluator = false
    else s.p.remove('voice/passages')
    await runScene(s.p, SCENE, s.host)
    assert.ok(!readSceneLog(s.p, SCENE).runs.some((r) => r.agent === 'evaluator'))
    assert.ok(s.logs.some((l) => /nothing checks style/.test(l)))
  }
})

// ---- practice

const guideIs = (g: string) => evaluation({ guide: g })
/** Writes "GOOD" only when the guide says so. */
const obeys = (r: FakeRequest) => (text(r).includes('SAY-GOOD') ? 'GOOD smelled of dust' : 'Plain, it smelled of dust')

test('practice: a guide change stays only if it brings a fresh attempt closer', async (t) => {
  const s = await setup(t, { 'note-taker': ['EVENTS'], 'practice-writer': obeys, evaluator: [guideIs('SAY-GOOD'), guideIs('SAY-BAD')], comparer: prefers('GOOD') })
  s.p.config.practice.passages = 1
  s.p.write('story/x.md', 'STORY-CARD')
  const res = await runPractice(s.p, s.host)
  assert.deepEqual([res.passages.length, res.passages[0].guideChanges, res.why], [1, 1, 'every passage was practiced'])
  assert.equal(readGuide(s.p), 'SAY-GOOD')

  const original = [...loadPassages(s.p).values()].flat().find((p) => p.source === res.passages[0].source)!.text.split('\n')[0]
  assert.ok(s.of('evaluator').every((r) => text(r).includes(original)))
  for (const r of s.of('practice-writer')) {
    assert.ok(text(r).includes('EVENTS') && !text(r).includes(original) && !text(r).includes('STORY-CARD'))
    assert.match(text(r), /Never sexualize/)
    assert.ok(!text(r).includes('CHANGE-IT'), 'it learns only through the guide')
  }
  assert.match(text(s.of('evaluator')[1]), /SAY-GOOD[\s\S]*The guide was kept/)
  assert.ok(!s.p.exists('work/practice') && !s.p.exists('work/version-a.md'))
})

test('practice: a guide change is tested on a passage it was not learned from', async (t) => {
  const s = await setup(t, { 'note-taker': ['EVENTS'], 'practice-writer': obeys, evaluator: [guideIs('SAY-GOOD'), ACCEPT], comparer: prefers('GOOD') })
  s.p.config.practice.passages = 2
  await runPractice(s.p, s.host)
  const [one, two] = [...loadPassages(s.p).values()].flat().map((p) => p.text.split('\n')[0])
  assert.ok(text(s.of('evaluator')[0]).includes(one) && !text(s.of('evaluator')[0]).includes(two))
  for (const r of s.of('comparer')) assert.ok(text(r).includes(two) && !text(r).includes(one))
  // The second passage starts from the attempt made with the new guide.
  assert.match(text(s.of('evaluator')[1 + 1]), /GOOD smelled/)
  assert.equal(readGuide(s.p), 'SAY-GOOD')
})

test('practice: a failed or interrupted change leaves the old guide', async (t) => {
  const failed = await setup(t, { 'note-taker': ['EVENTS'], 'practice-writer': obeys, evaluator: [guideIs('SAY-BAD')], comparer: prefers('GOOD') })
  failed.p.config.practice.patience = 1
  writeGuide(failed.p, 'OLD')
  assert.match((await runPractice(failed.p, failed.host)).why, /did not improve on 1/)
  assert.equal(readGuide(failed.p), 'OLD')
  assert.match(text(failed.of('evaluator')[1]), /The guide was not kept/)

  // note-taker, attempt, evaluator, then the limit falls on the new attempt.
  const cut = await setup(t, { 'note-taker': ['EVENTS'], evaluator: [guideIs('NEW')], 'practice-writer': obeys }, 3)
  await assert.rejects(runPractice(cut.p, cut.host), LimitError)
  assert.equal(readGuide(cut.p), '')
  assert.equal(JSON.parse(cut.p.read('log/practice.json')).usage.calls, 3)
})

test('practice: event notes may not copy the passage', async (t) => {
  const s = await setup(t, { 'note-taker': (r) => (text(r).includes('could not be used') ? 'EVENTS' : (/<real-passage[^\n]*\n([\s\S]*?)<\/real-passage>/.exec(text(r))?.[1] ?? '')), evaluator: [ACCEPT] })
  s.p.config.practice.passages = 1
  await runPractice(s.p, s.host)
  assert.match(text(s.of('note-taker')[1]), /<your-last-answer[\s\S]*copy the passage's wording/)

  // An agent that never gets it right costs that passage, not the run.
  const stuck = await setup(t, { 'note-taker': [''] })
  const res = await runPractice(stuck.p, stuck.host)
  assert.equal(res.passages.length, 2)
  assert.match(res.passages[0].problem ?? '', /note-taker gave no usable answer/)
  assert.deepEqual(sharedRuns('x a b c d y b c d e z', 'a b c d e', 2), ['a b c d', 'b c d e'])
  s.p.remove('voice/passages')
  await assert.rejects(runPractice(s.p, s.host), /no real passages/)
})

test('only practice agents can get the passage under practice', () => {
  const p = fixtureCopy()
  const refused = buildPacket(p, { agent: 'note-taker', scene: 'practice/p01', passage: 'manuscript/ch01/s01.md' })
  assert.match(refused.ok ? '' : refused.reason, /no real passage/)
  const source = 'voice/passages/dialogue/01.md'
  const k = buildPacket(p, { agent: 'writer', scene: SCENE, kinds: ['dialogue'], passage: source })
  assert.ok(k.ok && !k.included.some((i) => i.source === source))
})

// ---- judge

test('the judge: two unlabeled passages in plain typography; bad answers are asked again', async (t) => {
  const replies = ['no idea', '```json\n{"author": "B", "richer": "neither", "tells": "none"}\n```']
  const fake = await fakeDeepSeek({ reply: () => replies.shift() })
  t.after(fake.close)
  const client = new DeepSeekClient({ apiKey: 'sk-dummy', baseUrl: fake.url, limiter: new Limiter({ maxCalls: 5, deadlineMs: 5000, maxTokensPerCall: 100 }) })
  const judge = deepSeekJudge(client, { model: 'm', effort: 'none', maxTokens: 100 })
  assert.deepEqual(await judge('“Yes—no…”', '"Yes -- no..."', 'ref'), { author: 'B', richer: undefined, tells: [] })
  const sent = fake.requests[0].messages[1].content ?? ''
  const part = (x: string) => new RegExp(`<passage-${x}>\\n([\\s\\S]*?)\\n</`).exec(sent)?.[1]
  assert.equal(part('a'), part('b'))
  assert.equal(plainTypography('“a”\n\n—b'), '"a"\n\n - b')
})

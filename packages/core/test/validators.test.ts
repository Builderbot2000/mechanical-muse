import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkWrite } from '../src/lint.ts'
import { archiveThreads, archiveTimeline, parseThreads } from '../src/threads.ts'
import { fixture, fixtureCopy } from './helpers.ts'

test('size cap rejects an oversized snapshot with a rewrite-to-fit message', () => {
  const p = fixture()
  const big = p.read('state/characters/teo.md') + `knows: ${'a long list of things. '.repeat(120)}\n`
  const issues = checkWrite(p, 'state/characters/teo.md', big)
  const cap = issues.find((i) => /limit is 800/.test(i.message))
  assert.ok(cap, 'expected a cap error')
  assert.match(cap.message, /Rewrite it to fit/)
})

test('snapshot schema: duplicates, unknown fields, narrative lines, as-of rules', () => {
  const p = fixture()
  const base = p.read('state/characters/teo.md')
  const msgs = (content: string, opts = {}) => checkWrite(p, 'state/characters/teo.md', content, opts).map((i) => i.message)

  assert.deepEqual(msgs(base), [])
  assert.ok(msgs(base + 'knows: also something new\n').some((m) => /appears more than once/.test(m)))
  assert.ok(msgs(base + 'mood: grim\n').some((m) => /Unknown field "mood"/.test(m)))
  assert.ok(msgs(base + 'Later that night he wept.\n').some((m) => /not a "field: value"/.test(m)))
  assert.ok(msgs(base.replace('as of: ch02/s02', 'as of: ch01/s01')).some((m) => /moved backward/.test(m)))
  assert.ok(msgs(base, { currentScene: 'ch02/s01' }).some((m) => /must be updated to ch02\/s01/.test(m)))
})

test('thread format is checked and paid threads archive', () => {
  const p = fixtureCopy()
  const bad = p.read('state/threads.md').replace('state: planted', 'state: simmering')
  assert.ok(checkWrite(p, 'state/threads.md', bad).some((i) => /state must be one of/.test(i.message)))

  p.write('state/threads.md', p.read('state/threads.md').replace('state: planted', 'state: paid'))
  assert.deepEqual(archiveThreads(p).moved, ['T-001'])
  assert.equal(parseThreads(p.read('state/threads.md')).threads.length, 0)
  assert.equal(parseThreads(p.read('state/threads-archive.md')).threads[0].id, 'T-001')
})

test('timeline keeps only the recent window', () => {
  const p = fixtureCopy() // fixture config: windowScenes 2; 4 written scenes
  assert.equal(archiveTimeline(p).moved, 2)
  assert.doesNotMatch(p.read('state/timeline.md'), /ch01\/s01/)
  assert.match(p.read('state/timeline-archive.md'), /ch01\/s02/)
})

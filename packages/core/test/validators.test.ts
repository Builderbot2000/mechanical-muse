import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkWrite } from '../src/lint.ts'
import { archiveThreads, archiveTimeline, parseThreads } from '../src/threads.ts'
import { parseBanned, runFilter } from '../src/filter.ts'
import { fixture, fixtureCopy } from './helpers.ts'

test('size cap rejects an oversized snapshot with a rewrite-to-fit message', () => {
  const p = fixture()
  const big = p.read('records/characters/teo.md') + `knows: ${'a long list of things. '.repeat(120)}\n`
  const issues = checkWrite(p, 'records/characters/teo.md', big)
  const cap = issues.find((i) => /limit is 400/.test(i.message))
  assert.ok(cap, 'expected a cap error')
  assert.match(cap.message, /Rewrite it to fit/)
})

test('snapshot schema: duplicates, unknown fields, narrative lines, as-of rules', () => {
  const p = fixture()
  const base = p.read('records/characters/teo.md')
  const msgs = (content: string, opts = {}) => checkWrite(p, 'records/characters/teo.md', content, opts).map((i) => i.message)

  assert.deepEqual(msgs(base), [])
  assert.ok(msgs(base + 'knows: also something new\n').some((m) => /appears more than once/.test(m)))
  assert.ok(msgs(base + 'mood: grim\n').some((m) => /Unknown field "mood"/.test(m)))
  assert.ok(msgs(base + 'Later that night he wept.\n').some((m) => /not a "field: value"/.test(m)))
  assert.ok(msgs(base.replace('as of: ch02/s02', 'as of: ch01/s01')).some((m) => /moved backward/.test(m)))
  assert.ok(msgs(base, { currentScene: 'ch02/s01' }).some((m) => /must be updated to ch02\/s01/.test(m)))
})

test('thread format is checked and paid threads archive', () => {
  const p = fixtureCopy()
  const bad = p.read('records/threads.md').replace('state: planted', 'state: simmering')
  assert.ok(checkWrite(p, 'records/threads.md', bad).some((i) => /state must be one of/.test(i.message)))

  p.write('records/threads.md', p.read('records/threads.md').replace('state: planted', 'state: paid'))
  assert.deepEqual(archiveThreads(p).moved, ['T-001'])
  assert.equal(parseThreads(p.read('records/threads.md')).threads.length, 0)
  assert.equal(parseThreads(p.read('records/threads-archive.md')).threads[0].id, 'T-001')
})

test('timeline keeps only the recent window', () => {
  const p = fixtureCopy() // fixture config: windowScenes 2; 4 written scenes
  assert.equal(archiveTimeline(p).moved, 2)
  assert.doesNotMatch(p.read('records/timeline.md'), /ch01\/s01/)
  assert.match(p.read('records/timeline-archive.md'), /ch01\/s02/)
})

test('banned filter: phrases, curly apostrophes, regex, positions', () => {
  const pats = parseBanned('- a testament to\n- couldn\'t help but\n- /\\bdelve[sd]?\\b/i  # regex')
  const hits = runFilter('It was a testament to grit.\nShe couldn’t help but delve.', pats)
  assert.deepEqual(
    hits.map((h) => [h.match, h.line, h.column]),
    [
      ['a testament to', 1, 8],
      ['couldn’t help but', 2, 5],
      ['delve', 2, 23],
    ],
  )
  assert.equal(runFilter('a testamentary act', pats).length, 0)
})

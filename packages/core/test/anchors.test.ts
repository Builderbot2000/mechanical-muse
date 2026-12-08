import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractAnchors, findQuote, validateAnchors, quoteWindow } from '../src/anchors.ts'
import { lintProject } from '../src/lint.ts'
import { fixture, fixtureCopy } from './helpers.ts'

test('extracts pointer and callback forms', () => {
  const text = [
    '- [promise] Mara promises: ch02/s01 "you\'ll have the house"',
    '> "the needle that wouldn\'t settle" (ch01/s01)',
    '- [motif] rain: ch01/s01, ch02/s01',
  ].join('\n')
  const a = extractAnchors(text)
  assert.deepEqual(
    a.map((x) => [x.id, x.quote ?? null]),
    [
      ['ch02/s01', "you'll have the house"],
      ['ch01/s01', "the needle that wouldn't settle"],
      ['ch01/s01', null],
      ['ch02/s01', null],
    ],
  )
})

test('quote matching ignores typography and trailing punctuation', () => {
  const src = 'He said, “You’ll have the house,” and left—quickly.'
  assert.equal(findQuote(src, '"You\'ll have the house."').match, 'exact')
  assert.equal(findQuote(src, 'left-quickly').match, 'exact')
  assert.equal(findQuote(src, 'YOU\'LL HAVE').match, 'case-insensitive')
  assert.equal(findQuote(src, 'you will have the house').match, 'missing')
})

test('fixture records validate, including an alias anchor', () => {
  const p = fixture()
  assert.equal(p.resolveScene('ch02/s09'), 'ch02/s02')
  assert.deepEqual(validateAnchors(p, p.read('records/index.md')), [])
  assert.deepEqual(validateAnchors(p, p.read('work/brief.md')), [])
})

test('invented quote is rejected; forward refs only as bare ids', () => {
  const p = fixture()
  const bad = validateAnchors(p, '> "you can keep the house" (ch02/s01)')
  assert.equal(bad.length, 1)
  assert.equal(bad[0].severity, 'error')
  assert.match(bad[0].message, /not found verbatim/)

  assert.deepEqual(validateAnchors(p, 'Sets up ch03/s02.'), [])
  assert.match(validateAnchors(p, 'ch03/s02 "anything"')[0].message, /not written yet/)
  assert.match(validateAnchors(p, 'ch09/s01')[0].message, /not a planned scene/)
})

test('lint is clean on the fixture and catches a stale quote after a prose edit', () => {
  assert.equal(lintProject(fixture()).filter((i) => i.severity === 'error').length, 0)

  const p = fixtureCopy()
  const scene = p.read('manuscript/ch01/s02.md').replace('switched the knife to his left', 'moved the knife to his left hand')
  p.write('manuscript/ch01/s02.md', scene)
  const errors = lintProject(p).filter((i) => i.severity === 'error')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].file, 'records/index.md')
  assert.match(errors[0].message, /switched the knife/)
})

test('quote window returns surrounding words', () => {
  const w = quoteWindow('one two three four five six seven', 'four', 2)!
  assert.equal(w, '…two three four five six…')
})

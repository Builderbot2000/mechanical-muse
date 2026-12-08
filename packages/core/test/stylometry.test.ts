import { test } from 'node:test'
import assert from 'node:assert/strict'
import { measure, splitSentences, splitPassages, buildProfile, delta, compareToProfile, logOdds } from '../src/stylometry.ts'

test('sentence splitting handles dialogue and closing quotes', () => {
  const s = splitSentences('"Once." She set the plate down. "It\'s a receipt!" He laughed… Then nothing.')
  assert.equal(s.length, 5)
})

test('measure counts punctuation, dialogue and fragments', () => {
  const m = measure('He waited.\n\n"I know," she said. The sea — grey, flat — said nothing; it never did.')
  assert.equal(m.paragraphs, 2)
  assert.ok(m.per1k.emDash > 0)
  assert.ok(m.per1k.semicolon > 0)
  assert.ok(m.dialogueShare > 0 && m.dialogueShare < 0.5)
  assert.ok(m.shortSentenceShare > 0)
  assert.equal(m.saidShare, 1)
})

// Two synthetic "authors" with different habits.
const terse = (i: number) =>
  `He went out. The rain came. He did not look back, not once, not at the house ${i}. She said nothing. The door shut. ` +
  `It was cold and he was tired and the road was long. He walked. He did not stop.\n\n`
const ornate = (i: number) =>
  `Whereupon, having considered the matter at considerable length, she resolved — though not without some hesitation, ` +
  `which her friends would later remark upon — to undertake the journey ${i}; for there was, she reflected, very little else to be done.\n\n`

test('delta separates authors; profile bands flag out-of-range text', () => {
  const corpus = Array.from({ length: 12 }, (_, i) => terse(i).repeat(6))
  const profile = buildProfile(corpus)
  const same = terse(99).repeat(6)
  const other = ornate(99).repeat(6)
  assert.ok(delta(same, profile) < delta(other, profile))
  const checks = compareToProfile(other, profile)
  assert.equal(checks.find((c) => c.metric === 'sentenceLength.mean')?.status, 'high')
  assert.equal(checks.find((c) => c.metric === 'per1k.semicolon')?.status, 'high')
})

test('splitPassages respects paragraph boundaries', () => {
  const text = Array.from({ length: 20 }, (_, i) => terse(i)).join('')
  const ps = splitPassages(text, 120)
  assert.ok(ps.length >= 4)
  assert.ok(ps.every((p) => !p.startsWith(' ')))
})

test('log-odds finds words the author favours over a neutral twin', () => {
  const author = 'the sea, the grey sea, the sea again and the gulls over the sea '.repeat(5)
  const twin = 'the ocean, the gray ocean, the ocean again and the birds over the ocean '.repeat(5)
  const lex = logOdds(author, twin)
  assert.equal(lex[0].word, 'sea')
  assert.equal(lex[lex.length - 1].word, 'ocean')
})

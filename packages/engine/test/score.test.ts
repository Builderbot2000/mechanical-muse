import { test } from 'node:test'
import assert from 'node:assert/strict'
import { judgeBothOrders, makePairs, maskNames, scoreChapter, spread, type Judge, type PairResult } from '../src/score.ts'

const result = (caught: boolean, otherRicher = true): PairResult => ({ caught, otherRicher, saidA: caught, tells: [] })
const half = [result(true), result(false)]

test('spread and pairs cover the list evenly', () => {
  assert.deepEqual(spread([0, 1, 2, 3, 4, 5], 3), [1, 3, 5])
  assert.deepEqual(makePairs(['r1'], ['o1', 'o2'], 2), [{ real: 'r1', other: 'o1' }, { real: 'r1', other: 'o2' }])
  assert.throws(() => makePairs([], ['o'], 1))
})

test('names are masked as whole words only', () => {
  assert.equal(maskNames('Mai said Maison. Mai’s.', ['Mai']), 'Name1 said Maison. Name1’s.')
})

test('each pair is judged in both orders, masked; a judge that always says A scores 50%', async () => {
  const seen: string[][] = []
  const alwaysA: Judge = async (a, b, ref) => {
    seen.push([a, b, ref])
    return { author: 'A', richer: 'B', tells: [] }
  }
  const out = await judgeBothOrders(alwaysA, [{ real: 'Mai real', other: 'fake' }], 'Mai ref', ['Mai'])
  assert.deepEqual(seen, [['Name1 real', 'fake', 'Name1 ref'], ['fake', 'Name1 real', 'Name1 ref']])
  assert.deepEqual(out.map((r) => [r.caught, r.otherRicher]), [[true, true], [false, false]])
})

test('the pass bar: an untrusted judge or copied text fails', () => {
  const words = (seed: string) => Array.from({ length: 1200 }, (_, i) => `${seed}${(i * 7) % 97}${i % 9 === 8 ? '.' : ''}`).join(' ')
  const base = { chapter: words('a'), benchmark: words('b'), training: [words('c')], fatalScenes: [], score: half, plain: [result(true), result(true)], same: half, countMeasuredStyle: false }
  const good = scoreChapter(base)
  assert.equal(good.pass, true, JSON.stringify(good.checks))
  assert.equal(scoreChapter({ ...base, plain: half }).checks.judgeTrusted, false)
  assert.equal(scoreChapter({ ...base, same: [result(true), result(true)] }).checks.judgeTrusted, false)
  assert.equal(scoreChapter({ ...base, score: [] }).pass, false, 'no verdicts is not a pass')
  assert.equal(scoreChapter({ ...base, chapter: words('b') }).checks.originality, false)
  assert.equal(scoreChapter({ ...base, fatalScenes: ['ch01/s01'] }).pass, false)
  assert.ok('styleMeasured' in scoreChapter({ ...base, countMeasuredStyle: true }).checks)
})

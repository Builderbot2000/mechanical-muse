import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadProject, parseBook } from '../../core/src/index.ts'
import { DeepSeekClient } from '../src/client.ts'
import { type ExperimentInput, fingerprint, loadInput, runReplicate, usedSoFar } from '../src/experiment.ts'
import { properNames } from '../src/judge.ts'
import { Limiter, LimitError } from '../src/limits.ts'
import { parseFiles } from '../src/setup.ts'
import { type FakeRequest, type Reply, fakeDeepSeek } from './fake-deepseek.ts'

/** Chapter n is about 450 words of its own vocabulary. */
const chapter = (n: number) => Array.from({ length: 45 }, (_, i) => `    Word${n}x${i} then came along and the chap${n} lamp was lit.`).join('\n\n')
const BOOK = [1, 2, 3].map((n) => `1\n\n${chapter(n)}`).join('\n\n')
const SECRET = 'chap1 lamp'

const FILES = `=== FILE outline/book.md
# Book
The story.
=== FILE outline/acts/act-1.md
# Act 1
## ch01 One
### s01 Start @Ann-Lee ~hill
- A thing.
### s02 End @Ann-Lee ~hill
- Another thing.
=== FILE records/characters/ann-lee.md
# Ann Lee
as of: start
where: the hill
=== FILE records/world/hill.md
# Hill
as of: start
Green.
`
const system = (r: FakeRequest) => r.messages[0].content ?? ''
const all = (r: FakeRequest) => r.messages.map((m) => m.content ?? '').join('\n')

function experiment() {
  const file = join(mkdtempSync(join(tmpdir(), 'muse-exp-')), 'in.yml')
  writeFileSync(join(file, '..', 'book.txt'), BOOK)
  writeFileSync(file, 'source: book.txt\npremise: PREMISE\nbenchmark: 1\nsceneWords: 225\npairs: 2\ncalibrationPairs: 1\nlevers: { practice: { passages: 2 } }\n')
  return { file, input: loadInput(file), dir: join(file, '..', 'exp', 'r1') }
}

async function run(t: TestContext, dir: string, input: ExperimentInput, o: { maxCalls?: number; reply?: (r: FakeRequest) => Reply | undefined } = {}) {
  const fake = await fakeDeepSeek({
    reply: (r) => {
      const custom = o.reply?.(r)
      if (custom !== undefined) return custom
      const s = system(r)
      if (s.startsWith('You set up')) return FILES
      if (s.includes('"richer"')) return '{"author": "A", "richer": "B", "tells": []}'
      if (s.startsWith('You receive a passage')) return 'EVENTS'
      return undefined
    },
  })
  t.after(fake.close)
  const limiter = new Limiter({ maxCalls: o.maxCalls ?? 200, deadlineMs: 30_000, maxTokensPerCall: 32_000 })
  const client = new DeepSeekClient({ apiKey: 'sk-dummy', baseUrl: fake.url, limiter, retryDelayMs: 1 })
  return { fake, result: runReplicate(dir, input, { client, log: () => {} }) }
}

function everyFile(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name))
}

test('a replicate runs end to end, and the benchmark reaches only story setup and the judge', async (t) => {
  const { input, dir } = experiment()
  assert.equal(parseBook(BOOK).length, 3)
  const { fake, result } = await run(t, dir, input)
  assert.match(await result, /calibrate, setup, practice, scenes, score; scenes written: 2/)
  const score = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'))
  assert.equal(score.pass, false, 'canned text must not pass')
  assert.equal(score.numbers.caughtRate, 0.5)
  assert.ok(existsSync(join(dir, 'chapter.md')))
  assert.equal(usedSoFar(dir).calls, fake.requests.length)

  for (const r of fake.requests) if (all(r).includes(SECRET)) assert.match(system(r), /^You set up|"richer"/)
  assert.ok(fake.requests.some((r) => system(r).startsWith('You set up') && all(r).includes(SECRET) && all(r).includes('PREMISE')))
  for (const f of everyFile(join(dir, 'project'))) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), f)
  const { settings } = loadProject(join(dir, 'project'))
  assert.deepEqual([settings.approvals.scene, settings.practice.passages], [false, 2])
})

test('a stopped replicate resumes where it left off, and its calls add up', async (t) => {
  const { input, dir } = experiment()
  const first = await run(t, dir, input, { maxCalls: 18 })
  await assert.rejects(first.result, LimitError)
  assert.equal(usedSoFar(dir).calls, 18)
  const second = await run(t, dir, input)
  await second.result
  assert.equal(usedSoFar(dir).calls, 18 + second.fake.requests.length)
  assert.ok(!second.fake.requests.some((r) => system(r).startsWith('You set up')), 'story setup is not paid for twice')
})

test('the harness may not change during an experiment', async (t) => {
  const { input, dir } = experiment()
  await (await run(t, dir, input)).result
  const changed = { ...input, premise: 'OTHER' }
  assert.notEqual(fingerprint(changed), fingerprint(input))
  await assert.rejects((await run(t, join(dir, '..', 'r2'), changed)).result, /has changed since/)

  // A second replicate shares the judge's test.
  const again = await run(t, join(dir, '..', 'r2'), input)
  await again.result
  assert.ok(!again.fake.requests.some((r) => system(r).startsWith('You are a novelist')))
})

test('story setup is told what is wrong, and fixes it', async (t) => {
  const { input, dir } = experiment()
  const bad = FILES.replace(/=== FILE records\/world[\s\S]*/, '').replace('### s02', '### s03') + '=== FILE voice/rules.md\nx\n'
  const replies = [bad]
  const { fake, result } = await run(t, dir, input, { reply: (r) => (system(r).startsWith('You set up') ? replies.shift() : undefined) })
  await result
  const retry = all(fake.requests.filter((r) => system(r).startsWith('You set up'))[1])
  for (const want of [/no scene ch01\/s02/, /records\/world\/hill\.md, which is missing/, /unexpected file voice\/rules\.md/, /<your-last-answer>/]) assert.match(retry, want)
})

test('inputs and names', () => {
  const { file } = experiment()
  writeFileSync(file, 'source: book.txt\npremise: x\nbenchmark: 1\npears: 2\n')
  assert.throws(() => loadInput(file), /no setting "pears"/)
  assert.deepEqual([...parseFiles('=== FILE a.md\nA\n=== FILE b.md\nB')], [['a.md', 'A\n'], ['b.md', 'B\n']])
  assert.deepEqual(properNames('The dog saw Mai, and Mai ran. Then Rose saw Rose, a rose. But saw Mai'), ['Mai'])
})

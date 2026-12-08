import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { type Project, readSceneLog } from '../../core/src/index.ts'
import { fixtureCopy } from '../../core/test/helpers.ts'
import { DeepSeekClient } from '../src/client.ts'
import { Limiter, LimitError, type RunLimits } from '../src/limits.ts'
import { buildPacket } from '../src/packet.ts'
import { type SceneHost, runScene } from '../src/pipeline.ts'
import { type FakeOptions, PROSE, fakeDeepSeek } from './fake-deepseek.ts'

async function setup(t: TestContext, o: FakeOptions & { limits?: Partial<RunLimits> } = {}) {
  const fake = await fakeDeepSeek(o)
  t.after(fake.close)
  const p = fixtureCopy()
  p.config.approvals = { brief: false, scene: false, records: false }
  const limiter = new Limiter({ maxCalls: 60, deadlineMs: 20_000, maxTokensPerCall: 4000, ...o.limits })
  const host: SceneHost = { client: new DeepSeekClient({ apiKey: 'sk-dummy', baseUrl: fake.url, limiter, retryDelayMs: 1 }), approve: async () => assert.fail('not asked for'), log: () => {} }
  return { fake, p, host }
}
const agents = (p: Project, scene: string) => readSceneLog(p, scene).runs.map((r) => r.agent)

test('a three-scene chapter runs end to end', async (t) => {
  const { fake, p, host } = await setup(t)
  const expected = buildPacket(p, { agent: 'planner', scene: 'ch03/s01' })
  for (const s of ['ch03/s01', 'ch03/s02', 'ch03/s03']) {
    const res = await runScene(p, s, host)
    assert.deepEqual([res.status, res.fatal, res.rewrites], ['done', 0, 0])
    assert.equal(p.sceneText(s), PROSE)
    assert.deepEqual(agents(p, s), ['planner', 'writer', 'continuity', 'record-keeper'])
    assert.match(p.read('records/timeline.md'), new RegExp(`${s} \\| Day 1`))
  }
  assert.deepEqual(p.order().slice(-3), ['ch03/s01', 'ch03/s02', 'ch03/s03'])
  assert.deepEqual(p.list('work'), [])

  // What was sent is exactly the packet: one system and one user message, no tools the settings do not name.
  assert.ok(expected.ok)
  assert.deepEqual(fake.requests[0].messages, expected.messages)
  for (const r of fake.requests) {
    assert.deepEqual(r.messages.slice(0, 2).map((m) => m.role), ['system', 'user'])
    assert.ok(r.max_tokens <= 4000)
    const tools = r.tools?.map((x) => x.function.name)
    if (r.messages[0].content?.startsWith('You are the planner')) assert.deepEqual(tools, ['read_project_file', 'search_project', 'write_brief'])
    if (/^You are the (writer|continuity)/.test(r.messages[0].content ?? '')) assert.equal(tools, undefined)
  }

  // The log names the exact packet, and has real usage and a start time before the end.
  const run = readSceneLog(p, 'ch03/s02').runs[0]
  assert.deepEqual(JSON.parse(p.read(`log/packets/${run.packet}.json`)).map((m: { role: string }) => m.role), ['system', 'user'])
  assert.equal(run.usage?.calls, 2)
  const [plan, write] = readSceneLog(p, 'ch03/s02').runs
  assert.ok(Date.parse(plan.startedAt) + plan.durationMs <= Date.parse(write.startedAt) + 1)
  assert.equal(JSON.parse(p.read('log/usage.json')).calls, fake.requests.length)
})

test('fatal issues go to the writer as notes until fixed', async (t) => {
  const { fake, p, host } = await setup(t, { fatalRounds: 2 })
  const res = await runScene(p, 'ch03/s01', host)
  assert.deepEqual([res.fatal, res.rewrites], [0, 2])
  const rewrite = fake.requests.find((r) => r.messages[0].content?.includes('received notes'))
  assert.match(rewrite?.messages[1].content ?? '', /the fix[\s\S]*<draft/)
})

test('rewriting stops at its limit, and says what is still wrong', async (t) => {
  const { p, host } = await setup(t, { fatalRounds: 99 })
  p.config.rewrites = 2
  const res = await runScene(p, 'ch03/s01', host)
  assert.deepEqual([res.status, res.fatal, res.rewrites], ['done', 1, 2])
})

test('an unreadable check counts as fatal', async (t) => {
  const { p, host } = await setup(t, { reply: (r) => (r.messages[0].content?.startsWith('You are the continuity') ? 'looks fine!' : undefined) })
  p.config.rewrites = 1
  assert.equal((await runScene(p, 'ch03/s01', host)).fatal, 1)
})

test('the evaluator’s slot: its notes reach the writer, and it decides when to stop', async (t) => {
  const { fake, p, host } = await setup(t)
  const res = await runScene(p, 'ch03/s01', { ...host, evaluate: async (_d, round) => ({ accept: round === 1, notes: `note ${round}` }) })
  assert.equal(res.rewrites, 1)
  assert.ok(fake.requests.some((r) => r.messages[1].content?.includes('# Evaluator\nnote 0')))
})

test('a runaway agent stops at exactly the call limit, with usage and log saved', async (t) => {
  const { fake, p, host } = await setup(t, { mode: 'runaway', limits: { maxCalls: 12 } })
  await assert.rejects(runScene(p, 'ch03/s01', host), LimitError)
  assert.equal(fake.requests.length, 12)
  assert.equal(JSON.parse(p.read('log/usage.json')).calls, 12)
  assert.match(readSceneLog(p, 'ch03/s01').runs[0].result, /error: already made 12/)
})

test('a limit part-way keeps the work so far; an answer cut off is not accepted', async (t) => {
  const { p, host } = await setup(t, { limits: { maxCalls: 3 } })
  await assert.rejects(runScene(p, 'ch03/s01', host), LimitError)
  assert.equal(p.read('work/draft.md').trim(), PROSE)
  assert.ok(!p.exists('manuscript/ch03/s01.md'))

  const cut = await setup(t, { mode: 'cutoff' })
  await assert.rejects(runScene(cut.p, 'ch03/s01', cut.host), /planner did not complete \(length\)/)
})

test('a brief left from an earlier attempt does not pass for a new one', async (t) => {
  const { p, host } = await setup(t, { reply: () => 'I wrote it, honest.' })
  assert.ok(p.exists('work/brief.md'))
  await assert.rejects(runScene(p, 'ch03/s01', host), /without writing a brief/)
})

test('approval stops ask the user, and no means stop', async (t) => {
  const { fake, p, host } = await setup(t)
  p.config.approvals.brief = true
  const asked: string[] = []
  const res = await runScene(p, 'ch03/s01', { ...host, approve: async (what) => (asked.push(what), false) })
  assert.deepEqual([res.status, asked], ['declined', ['brief']])
  assert.ok(fake.requests.every((r) => r.messages[0].content?.startsWith('You are the planner')))
})

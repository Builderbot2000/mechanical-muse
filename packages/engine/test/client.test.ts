import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { DeepSeekClient, type ClientOptions } from '../src/client.ts'
import { Limiter, LimitError, type RunLimits } from '../src/limits.ts'
import { runAgent } from '../src/agent.ts'
import { fakeDeepSeek, type Reply } from './fake-deepseek.ts'

const KEY = 'sk-dummy-secret'
const limiter = (o: Partial<RunLimits> = {}) => new Limiter({ maxCalls: 12, deadlineMs: 20_000, maxTokensPerCall: 4000, ...o })
const client = (o: Partial<ClientOptions>) => new DeepSeekClient({ apiKey: KEY, limiter: limiter(), retryDelayMs: 1, ...o })
const ask = { model: 'deepseek-flash', effort: 'low', maxTokens: 500, messages: [{ role: 'user' as const, content: 'hi' }] }
const failure = (p: Promise<unknown>) => p.then(() => assert.fail('expected an error'), (e) => e as Error)

test('only DeepSeek or this computer may be called, and this computer never gets the key', async (t) => {
  for (const baseUrl of ['https://example.com', 'https://api.deepseek.com.evil.com', 'http://127.0.0.1:1@evil.com', 'http://localhost:80']) {
    assert.throws(() => client({ baseUrl }), /may only go to/)
  }
  const fake = await fakeDeepSeek()
  t.after(fake.close)
  await client({ baseUrl: fake.url }).chat(ask)
  assert.equal(fake.requests.length, 1)
  assert.ok(!JSON.stringify(fake.requests).includes(KEY))
})

test('real calls go to DeepSeek; the key never reaches errors or logs', async () => {
  const lines: string[] = []
  let url = ''
  const c = client({
    log: (l) => lines.push(l),
    retries: 1,
    fetch: async (u, init) => {
      url = String(u)
      return new Response(JSON.stringify(init?.headers), { status: 500 })
    },
  })
  const err = await failure(c.chat(ask))
  assert.equal(url, 'https://api.deepseek.com/chat/completions')
  assert.match(err.message, /500.*\[key\]/)
  const refused = await failure(client({ fetch: async () => new Response(`bad key ${KEY}`, { status: 401 }) }).chat(ask))
  const thrown = await failure(client({ retries: 0, fetch: async () => { throw new Error(`failed with ${KEY}`) } }).chat(ask))
  for (const s of [inspect([err, refused, thrown], { depth: 9 }), lines.join('\n'), inspect(c, { depth: 9 })]) assert.ok(!s.includes(KEY), s)
})

test('retries count toward the call limit; a wrong key is not retried', async (t) => {
  const fake = await fakeDeepSeek({ failures: 2 })
  t.after(fake.close)
  const c = client({ baseUrl: fake.url })
  const reply = await c.chat(ask)
  assert.deepEqual(reply.usage, { calls: 3, input: 60, output: 10, cacheRead: 40, reasoning: 3 })
  assert.deepEqual(c.limiter.total, reply.usage)

  const down = await fakeDeepSeek({ mode: 'errors' })
  t.after(down.close)
  assert.ok((await failure(client({ baseUrl: down.url, limiter: limiter({ maxCalls: 2 }) }).chat(ask))) instanceof LimitError)
  assert.equal(down.requests.length, 2)

  let n = 0
  assert.match((await failure(client({ fetch: async () => (n++, new Response('no', { status: 401 })) }).chat(ask))).message, /401/)
  assert.equal(n, 1)
})

test('a hanging call ends at the deadline; an oversized output cap is refused before sending', async (t) => {
  const fake = await fakeDeepSeek({ mode: 'hang' })
  t.after(fake.close)
  const e = await failure(client({ baseUrl: fake.url, limiter: limiter({ deadlineMs: 200 }) }).chat(ask))
  assert.ok(e instanceof LimitError && /deadline/.test(e.message), String(e))
  const sent = fake.requests.length
  assert.ok((await failure(client({ baseUrl: fake.url }).chat({ ...ask, maxTokens: 5000 }))) instanceof LimitError)
  assert.equal(fake.requests.length, sent)
})

test('agent: tool errors go back to the model, reasoning is replayed, a cut-off answer is not completed', async (t) => {
  const replies: Reply[] = [{ name: 'nope', args: {} }, { name: 'boom', args: {} }, 'fine']
  const fake = await fakeDeepSeek({ reply: () => replies.shift() })
  t.after(fake.close)
  const boom = { name: 'boom', description: '', parameters: {}, run: (): string => { throw new Error('try again') } }
  const res = await runAgent(client({ baseUrl: fake.url }), { ...ask, tools: [boom] })
  assert.deepEqual([res.text, res.stopReason, res.usage.calls], ['fine', 'completed', 3])
  assert.deepEqual(fake.requests[2].messages.filter((m) => m.role === 'tool').map((m) => m.content), ['Error: there is no tool "nope".', 'Error: try again'])

  const cut = await fakeDeepSeek({ mode: 'cutoff' })
  t.after(cut.close)
  assert.equal((await runAgent(client({ baseUrl: cut.url }), ask)).stopReason, 'length')
})

test('streaming: text arrives in pieces, tool calls are assembled, usage is counted; a broken stream is not retried', async (t) => {
  const fake = await fakeDeepSeek({ reply: () => 'Hello there, reader.' })
  t.after(fake.close)
  const pieces: string[] = []
  const reply = await client({ baseUrl: fake.url }).chat(ask, (p) => pieces.push(p))
  assert.equal(fake.requests[0].stream, true)
  assert.ok(pieces.length > 1)
  assert.equal(pieces.join(''), 'Hello there, reader.')
  assert.deepEqual([reply.message.content, reply.message.reasoning_content, reply.finishReason], ['Hello there, reader.', 'hm', 'stop'])
  assert.deepEqual(reply.usage, { calls: 1, input: 60, output: 10, cacheRead: 40, reasoning: 3 })

  const replies: Reply[] = [{ name: 'look', args: { q: 1 } }, 'done']
  const tools = await fakeDeepSeek({ reply: () => replies.shift() })
  t.after(tools.close)
  const look = { name: 'look', description: '', parameters: {}, run: (a: Record<string, unknown>) => `saw ${a.q}` }
  const res = await runAgent(client({ baseUrl: tools.url }), { ...ask, tools: [look], onText: () => {} })
  assert.equal(res.text, 'done')
  assert.equal(tools.requests[1].messages.find((m) => m.role === 'tool')?.content, 'saw 1')

  const broken = await fakeDeepSeek({ mode: 'broken-stream', reply: () => 'A long answer that breaks.' })
  t.after(broken.close)
  const err = await failure(client({ baseUrl: broken.url }).chat(ask, () => {}))
  assert.match(err.message, /broke off|unreadable|terminated/)
  assert.equal(broken.requests.length, 1)
})

test('the overall budget: nothing is spent without one, every call is charged, it warns and then stops', async (t) => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { Budget, BudgetError } = await import('../src/budget.ts')
  const warnings: string[] = []
  const budget = new Budget(join(mkdtempSync(join(tmpdir(), 'muse-b-')), 'budget.json'), (w) => warnings.push(w))
  const fake = await fakeDeepSeek()
  t.after(fake.close)
  const c = client({ baseUrl: fake.url, budget })
  assert.ok((await failure(c.chat(ask))) instanceof BudgetError)
  assert.equal(fake.requests.length, 0)
  budget.setPrices('deepseek-flash', { input: 1_000, cached: 0, output: 1_000 }) // $0.07 per fake call
  budget.setLimit(0.1)
  await c.chat(ask)
  assert.equal(budget.state().calls, 1)
  assert.ok(Math.abs(budget.state().spent - 0.07) < 1e-9)
  assert.equal(warnings.length, 0)
  await c.chat(ask)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /of the \$0.10 budget/)
  assert.ok((await failure(c.chat(ask))) instanceof BudgetError)
  assert.equal(fake.requests.length, 2)
})

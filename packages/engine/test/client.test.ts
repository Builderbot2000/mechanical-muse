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

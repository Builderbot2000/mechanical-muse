import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/** A local stand-in for DeepSeek's API. Records every request and answers each agent with a canned reply. */
export interface FakeRequest {
  auth: string
  model: string
  max_tokens: number
  reasoning_effort: string
  messages: { role: string; content: string | null; reasoning_content?: string }[]
  tools?: { function: { name: string } }[]
}
export type Reply = string | { name: string; args: unknown }

export interface FakeOptions {
  mode?: 'ok' | 'runaway' | 'hang' | 'cutoff' | 'errors'
  /** Answer 503 this many times first. */
  failures?: number
  /** The continuity checker finds a fatal issue this many times. */
  fatalRounds?: number
  /** Override the canned reply. */
  reply?: (r: FakeRequest) => Reply | undefined
}

export const PROSE = 'The prints smelled of dust. Haruki sneezed.\n\n"Bless you," said Rin from the doorway.'
const FATAL = '{"issues": [{"anchor": "x", "contradicts": "y", "severity": "fatal", "fix": "the fix"}]}'
const brief = (scene: string) => `# Brief: ${scene}\n\n## Purpose\nStub brief.\n\n## Beats\n1. A thing happens.\n\n## Modes: description-place, dialogue\n\n## Ends on\nThe end.\n`

export async function fakeDeepSeek(o: FakeOptions = {}) {
  const requests: FakeRequest[] = []
  let failures = o.failures ?? 0
  let fatal = o.fatalRounds ?? 0

  const answer = (r: FakeRequest): Reply => {
    const custom = o.reply?.(r)
    if (custom !== undefined) return custom
    const system = r.messages[0].content ?? ''
    const all = r.messages.map((m) => m.content ?? '').join('\n')
    const scene = all.match(/(?:brief for|updates for) (ch\d+\/s\d+)/)?.[1] ?? 'ch01/s01'
    const fresh = !r.messages.some((m) => m.role === 'tool')
    if (system.startsWith('You are the planner')) {
      if (o.mode === 'runaway') return { name: 'search_project', args: { pattern: 'photo' } }
      return fresh ? { name: 'write_brief', args: { content: brief(scene) } } : 'Done.'
    }
    if (/^You are the (updater|record keeper)/.test(system)) return fresh ? { name: 'append_timeline', args: { lines: [`- ${scene} | Day 1 | A thing happened.`] } } : 'Done.'
    if (system.startsWith('You are the continuity')) return fatal-- > 0 ? FATAL : '{"issues": []}'
    if (system.includes('"closer"')) return '{"closer": "A"}'
    if (system.startsWith('You are the evaluator')) return '{"accept": true, "notes": [], "guide": null}'
    return PROSE
  }

  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const r: FakeRequest = { ...JSON.parse(body), auth: req.headers.authorization ?? '' }
      requests.push(r)
      if (o.mode === 'hang') return
      if (o.mode === 'errors' || failures-- > 0) return void res.writeHead(503).end('overloaded')
      const thinks = r.reasoning_effort !== 'none'
      // Like DeepSeek: with tools and thinking, every earlier assistant message must carry its reasoning.
      if (r.tools && thinks && r.messages.some((m) => m.role === 'assistant' && !m.reasoning_content)) return void res.writeHead(400).end('reasoning_content missing')
      const a = answer(r)
      const message = {
        role: 'assistant',
        content: typeof a === 'string' ? a : null,
        ...(thinks ? { reasoning_content: 'hm' } : {}),
        ...(typeof a === 'string' ? {} : { tool_calls: [{ id: `call_${requests.length}`, type: 'function', function: { name: a.name, arguments: JSON.stringify(a.args) } }] }),
      }
      const finish_reason = o.mode === 'cutoff' ? 'length' : typeof a === 'string' ? 'stop' : 'tool_calls'
      const usage = { prompt_tokens: 100, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60, completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 3 } }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ index: 0, message, finish_reason }], usage }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

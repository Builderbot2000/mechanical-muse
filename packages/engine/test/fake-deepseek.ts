import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/** A local stand-in for DeepSeek's API. Records every request and answers each agent with a canned reply. */
export interface FakeRequest {
  auth: string
  model: string
  max_tokens: number
  reasoning_effort: string
  stream?: boolean
  messages: { role: string; content: string | null; reasoning_content?: string }[]
  tools?: { function: { name: string } }[]
}
export type Reply = string | { name: string; args: unknown }

export interface FakeOptions {
  mode?: 'ok' | 'hang' | 'cutoff' | 'errors' | 'broken-stream'
  /** Answer 503 this many times first. */
  failures?: number
  /** The continuity checker finds a fatal issue this many times. */
  fatalRounds?: number
  /** Override the canned reply. */
  reply?: (r: FakeRequest) => Reply | undefined
}

export const PROSE = 'The prints smelled of dust. Haruki sneezed.\n\n"Bless you," said Rin from the doorway.'

/** Which agent a request is for, from its prompt's first line. */
export function agentOf(r: FakeRequest): string {
  const system = r.messages[0].content ?? ''
  const names = ['writer', 'evaluator', 'comparer', 'describer', 'checker', 'scene-setter', 'planner', 'continuity checker', 'record keeper']
  return names.find((n) => system.startsWith(`You are the ${n}`)) ?? (system.startsWith('You set up a new story') ? 'story-setup' : 'unknown')
}
const textOf = (r: FakeRequest) => r.messages.map((m) => m.content ?? '').join('\n')
const task = (r: FakeRequest) => textOf(r).match(/<task>\n([\s\S]*?)\n<\/task>/)?.[1] ?? ''
const rules = (text: string) => [...text.matchAll(/<rule name="([\w-]+)">/g)].map((m) => m[1]).filter((n) => n !== 'minors')

export async function fakeDeepSeek(o: FakeOptions = {}) {
  const requests: FakeRequest[] = []
  let failures = o.failures ?? 0
  let fatal = o.fatalRounds ?? 0
  let drafts = 0

  const answer = (r: FakeRequest): Reply => {
    const custom = o.reply?.(r)
    if (custom !== undefined) return custom
    const all = textOf(r)
    const t = task(r)
    const fresh = !r.messages.some((m) => m.role === 'tool')
    switch (agentOf(r)) {
      case 'writer':
        // Each draft names the rules it was written with, so the comparer below can prefer more of them.
        return `${PROSE} Draft ${++drafts}.${rules(all).length ? `\n\nWritten with: ${rules(all).join(', ')}.` : ''}`
      case 'scene-setter': {
        const scenes = [...t.matchAll(/(near|medium|far): (\d+)/g)].flatMap(([, v, n]) => Array.from({ length: Number(n) }, (_, i) => ({ variation: v, prompt: `A ${v} scene number ${i + 1}: two strangers wait out a storm in a ${v}-off station and argue about a lost umbrella.` })))
        return JSON.stringify({ scenes })
      }
      case 'evaluator':
        if (t.includes('"matches"')) return '{"matches": true, "reworded": null}'
        if (t.includes('"accept"')) return '{"accept": true, "notes": ""}'
        return JSON.stringify({ question: null, faults: [{ what: 'Every line of dialogue gets a tag', scenes: ['p01'], quote: 'said Rin' }], edits: [{ op: 'set', name: 'dialogue-tags', text: 'Let most lines of dialogue stand without a tag when the speaker is clear.', why: 'tags everywhere', note: 'Cut the tags.' }] })
      case 'describer':
        return '{"differences": "Set B tags fewer lines of dialogue."}'
      case 'comparer': {
        const a = all.match(/<version-a[^>]*>([\s\S]*?)<\/version-a>/)?.[1] ?? ''
        const b = all.match(/<version-b[^>]*>([\s\S]*?)<\/version-b>/)?.[1] ?? ''
        const n = (s: string) => (s.match(/Written with: ([^.]*)/)?.[1].split(',').length ?? 0)
        return JSON.stringify({ closer: n(b) > n(a) ? 'B' : 'A' })
      }
      case 'checker':
        return '{"mannerisms": true, "borrowed": false, "why": "fine"}'
      case 'planner': {
        const scene = t.match(/brief for (ch\d+\/s\d+)/)?.[1] ?? 'ch01/s01'
        return fresh ? { name: 'write_brief', args: { content: `# Brief: ${scene}\n\n## Purpose\nStub brief.\n\n## Beats\n1. A thing happens.\n\n## Ends on\nThe end.\n` } } : 'Done.'
      }
      case 'record keeper': {
        const scene = t.match(/updates for (ch\d+\/s\d+)/)?.[1] ?? 'ch01/s01'
        return fresh ? { name: 'append_timeline', args: { lines: [`- ${scene} | Day 1 | A thing happened.`] } } : 'Done.'
      }
      case 'continuity checker':
        return fatal-- > 0 ? '{"issues": [{"anchor": "x", "contradicts": "y", "severity": "fatal", "fix": "z"}]}' : '{"issues": []}'
      default:
        return PROSE
    }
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
      const call = typeof a === 'string' ? undefined : { id: `call_${requests.length}`, type: 'function', function: { name: a.name, arguments: JSON.stringify(a.args) } }
      const finish_reason = o.mode === 'cutoff' ? 'length' : call ? 'tool_calls' : 'stop'
      const usage = { prompt_tokens: 100, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60, completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 3 } }
      if (r.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`)
        if (thinks) send({ choices: [{ index: 0, delta: { reasoning_content: 'hm' } }] })
        if (typeof a === 'string') {
          const half = Math.ceil(a.length / 2)
          send({ choices: [{ index: 0, delta: { content: a.slice(0, half) } }] })
          if (o.mode === 'broken-stream') return void setTimeout(() => res.destroy(), 50)
          send({ choices: [{ index: 0, delta: { content: a.slice(half) } }] })
        } else send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: call!.id, function: { name: call!.function.name, arguments: call!.function.arguments } }] } }] })
        send({ choices: [{ index: 0, delta: {}, finish_reason }] })
        send({ choices: [], usage })
        return void res.end('data: [DONE]\n\n')
      }
      const message = { role: 'assistant', content: typeof a === 'string' ? a : null, ...(thinks ? { reasoning_content: 'hm' } : {}), ...(call ? { tool_calls: [call] } : {}) }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ index: 0, message, finish_reason }], usage }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    /** Requests for one agent. */
    of: (agent: string) => requests.filter((r) => agentOf(r) === agent),
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

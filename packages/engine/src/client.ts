import { setTimeout as sleep } from 'node:timers/promises'
import type { Budget } from './budget.ts'
import { type Limiter, type Usage, addUsage, noUsage } from './limits.ts'

export const DEEPSEEK_URL = 'https://api.deepseek.com'

export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; reasoning_content?: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ChatRequest {
  model: string
  /** none, low, high or max. */
  effort: string
  maxTokens: number
  messages: ChatMessage[]
  tools?: ToolSpec[]
}

export interface ChatReply {
  message: Extract<ChatMessage, { role: 'assistant' }>
  finishReason: string
  /** `calls` includes failed attempts. */
  usage: Usage
}

export interface ClientOptions {
  apiKey: string
  limiter: Limiter
  /** The overall spending budget. Checked before every request and charged after. */
  budget?: Budget
  /** Tests only: a server on this computer. The API key is never sent to it. */
  baseUrl?: string
  retries?: number
  retryDelayMs?: number
  fetch?: typeof fetch
  log?: (line: string) => void
}

const RETRYABLE = new Set([429, 500, 503])

/** A problem that trying again will not fix. */
class FinalError extends Error {}

/** The only way the engine reaches a model: DeepSeek's own API, within the run's limits. */
export class DeepSeekClient {
  readonly limiter: Limiter
  readonly #key: string
  readonly #url: string
  readonly #options: ClientOptions

  constructor(options: ClientOptions) {
    const base = options.baseUrl ?? DEEPSEEK_URL
    const local = /^http:\/\/127\.0\.0\.1:\d+$/.test(base)
    if (base !== DEEPSEEK_URL && !local) throw new Error(`Model calls may only go to ${DEEPSEEK_URL}`)
    if (!local && !options.apiKey) throw new Error('The DeepSeek API key is missing')
    this.#key = local ? 'local-test' : options.apiKey
    this.#url = `${base}/chat/completions`
    this.#options = options
    this.limiter = options.limiter
  }

  /**
   * One request. With `onText`, the answer streams: each piece of visible text is
   * passed on as it arrives. A stream that breaks after text has arrived is not retried.
   */
  async chat(req: ChatRequest, onText?: (piece: string) => void): Promise<ChatReply> {
    const { retries = 2, retryDelayMs = 2000, log, budget } = this.#options
    const { limiter } = this
    const body = JSON.stringify({
      model: req.model,
      messages: req.messages,
      max_tokens: req.maxTokens,
      thinking: { type: req.effort === 'none' ? 'disabled' : 'enabled' },
      reasoning_effort: req.effort,
      stream: Boolean(onText),
      ...(onText ? { stream_options: { include_usage: true } } : {}),
      ...(req.tools?.length ? { tools: req.tools.map((t) => ({ type: 'function', function: t })) } : {}),
    })
    const usage = noUsage()
    for (let attempt = 0; ; attempt++) {
      budget?.check()
      limiter.take(req.maxTokens)
      usage.calls += 1
      log?.(`model call ${limiter.total.calls}/${limiter.limits.maxCalls} (${req.model}, max ${req.maxTokens} output tokens)`)
      let problem: string
      try {
        const res = await (this.#options.fetch ?? fetch)(this.#url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.#key}` },
          body,
          signal: limiter.signal,
          redirect: 'error',
        })
        if (res.ok && onText) return await this.#stream(res, usage, req.model, onText)
        const text = await res.text()
        if (res.ok) return this.#parse(text, usage, req.model)
        problem = `DeepSeek answered ${res.status}: ${text}`
        if (!RETRYABLE.has(res.status)) throw new FinalError(problem)
      } catch (e) {
        limiter.checkDeadline()
        // The original error is not attached as `cause`: it could hold the key.
        if (e instanceof FinalError) throw new Error(this.#clean(e.message))
        problem = `DeepSeek could not be reached: ${(e as Error).message}`
      }
      if (attempt >= retries) throw new Error(this.#clean(problem))
      log?.(`${this.#clean(problem)}; retrying`)
      await sleep(retryDelayMs * 2 ** attempt, undefined, { signal: limiter.signal }).catch(() => limiter.checkDeadline())
    }
  }

  /** Count what was spent, before judging whether the answer is usable. */
  #count(u: Record<string, any> | undefined, usage: Usage, model: string): void {
    const reported: Usage = {
      calls: 0,
      input: u?.prompt_cache_miss_tokens ?? u?.prompt_tokens ?? 0,
      output: u?.completion_tokens ?? 0,
      cacheRead: u?.prompt_cache_hit_tokens ?? 0,
      reasoning: u?.completion_tokens_details?.reasoning_tokens ?? 0,
    }
    this.limiter.report(reported)
    this.#options.budget?.charge(model, reported)
    addUsage(usage, reported)
  }

  async #stream(res: Response, usage: Usage, model: string, onText: (piece: string) => void): Promise<ChatReply> {
    if (!res.body) throw new FinalError('DeepSeek sent an empty stream')
    const decoder = new TextDecoder()
    let buffer = ''
    let content = ''
    let reasoning = ''
    let finish = 'unknown'
    let counted = false
    const calls: ToolCall[] = []
    const handle = (line: string) => {
      if (!line.startsWith('data:')) return
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') return
      let chunk
      try {
        chunk = JSON.parse(data)
      } catch {
        throw new FinalError('DeepSeek sent an unreadable piece of the stream')
      }
      if (chunk.usage) {
        this.#count(chunk.usage, usage, model)
        counted = true
      }
      const choice = chunk.choices?.[0]
      if (!choice) return
      const d = choice.delta ?? {}
      if (d.reasoning_content) reasoning += d.reasoning_content
      if (d.content) {
        content += d.content
        onText(d.content)
      }
      for (const t of d.tool_calls ?? []) {
        const c = (calls[t.index ?? 0] ??= { id: '', type: 'function', function: { name: '', arguments: '' } })
        if (t.id) c.id = t.id
        if (t.function?.name) c.function.name += t.function.name
        if (t.function?.arguments) c.function.arguments += t.function.arguments
      }
      if (choice.finish_reason) finish = String(choice.finish_reason)
    }
    try {
      for await (const bytes of res.body as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(bytes, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) handle(line.trim())
      }
      handle(buffer.trim())
    } catch (e) {
      if (e instanceof FinalError) throw e
      // Text may already be on the page; trying again would repeat it.
      throw new FinalError(`The stream broke off: ${(e as Error).message}`)
    }
    if (!counted) this.#count(undefined, usage, model)
    return {
      message: { role: 'assistant', content: content || null, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(calls.length ? { tool_calls: calls } : {}) },
      finishReason: finish,
      usage,
    }
  }

  #parse(text: string, usage: Usage, model: string): ChatReply {
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new FinalError('DeepSeek sent an unreadable answer')
    }
    this.#count(data.usage, usage, model)
    const choice = data.choices?.[0]
    if (!choice?.message) throw new FinalError('DeepSeek sent an answer with no message')
    const { content = null, reasoning_content, tool_calls } = choice.message
    return {
      // With tools, DeepSeek requires reasoning_content to be sent back in later requests.
      message: { role: 'assistant', content, ...(reasoning_content != null ? { reasoning_content } : {}), ...(tool_calls?.length ? { tool_calls } : {}) },
      finishReason: String(choice.finish_reason),
      usage,
    }
  }

  /** Redact before shortening, so a cut cannot leave part of the key. */
  #clean(s: string): string {
    return s.replaceAll(this.#key, '[key]').slice(0, 600)
  }
}

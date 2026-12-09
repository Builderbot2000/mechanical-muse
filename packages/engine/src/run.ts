import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AgentResult, type Tool, runAgent } from './agent.ts'
import type { DeepSeekClient } from './client.ts'
import type { Usage } from './limits.ts'
import { type Order, type Packet, buildPacket, renderPacket } from './packet.ts'

export interface Host {
  client: DeepSeekClient
  log(line: string): void
}

export type RunResult = AgentResult & { packet: Packet }

/** The agent's answer cannot be used. It may be asked again. */
export class AnswerError extends Error {
  override name = 'AnswerError'
}

export interface RunOptions {
  /** Where the packet and reply are logged: <logDir>/packets/. */
  logDir: string
  tools?: Tool[]
  onText?: (piece: string) => void
}

/** One logged model call, as the packet viewer shows it. */
export interface PacketLog {
  file: string
  at: string
  agent: string
  label: string
  id: string
  tokens: number
  limit: number
  included: Packet['included']
  omitted: Packet['omitted']
  notes: string[]
  messages: Packet['messages']
  model: string
  effort: string
  reply?: string
  result?: string
  usage?: Usage
  durationMs?: number
}

export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const raw = fenced ? fenced[1] : text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export function usageText(u: Usage): string {
  return `${u.input} in (+${u.cacheRead} cached) / ${u.output} out (${u.reasoning} reasoning) tokens in ${u.calls} call(s)`
}

let sequence = 0

/** Build the packet, log it, and run the agent on it. A refused order or an unfinished answer is an error. */
export async function run(host: Host, order: Order, o: RunOptions): Promise<RunResult> {
  const packet = buildPacket(order)
  if (!packet.ok) throw new Error(`Order refused: ${packet.reason}`)
  host.log(renderPacket(packet))
  const { model, effort, maxOutput } = order.settings.agents[order.agent]
  const dir = join(o.logDir, 'packets')
  mkdirSync(dir, { recursive: true })
  const at = new Date().toISOString()
  const name = `${at.replace(/[:.]/g, '-')}-${String(++sequence).padStart(4, '0')}-${order.agent}-${packet.id}.json`
  const entry: PacketLog = {
    file: name,
    at,
    agent: order.agent,
    label: order.label,
    id: packet.id,
    tokens: packet.tokens,
    limit: packet.limit,
    included: packet.included,
    omitted: packet.omitted,
    notes: packet.notes,
    messages: packet.messages,
    model,
    effort,
  }
  const save = () => writeFileSync(join(dir, name), JSON.stringify(entry, null, 2) + '\n')
  save()
  const started = Date.now()
  let res: AgentResult
  try {
    res = await runAgent(host.client, { model, effort, maxTokens: maxOutput, messages: packet.messages, tools: o.tools, onText: o.onText })
  } catch (e) {
    Object.assign(entry, { result: `error: ${(e as Error).message}`, durationMs: Date.now() - started })
    save()
    appendFileSync(join(dir, 'index.jsonl'), JSON.stringify(summary(entry)) + '\n')
    throw e
  }
  Object.assign(entry, { reply: res.text, result: res.stopReason, usage: res.usage, durationMs: res.durationMs })
  save()
  appendFileSync(join(dir, 'index.jsonl'), JSON.stringify(summary(entry)) + '\n')
  host.log(`  → ${order.agent}: ${res.stopReason}, ${res.text.length} chars, ${usageText(res.usage)}, ${(res.durationMs / 1000).toFixed(1)}s`)
  if (res.stopReason !== 'completed') throw new AnswerError(`${order.agent} did not complete (${res.stopReason})`)
  return { ...res, packet }
}

const summary = (e: PacketLog) => ({ file: e.file, at: e.at, agent: e.agent, label: e.label, id: e.id, tokens: e.tokens, result: e.result, omitted: e.omitted.length })

/** Run an order whose answer code must be able to use. The agent is told what was wrong and tries again, up to 3 attempts. */
export async function ask<T>(host: Host, order: Order, o: RunOptions, accept: (res: RunResult) => T): Promise<T> {
  let rejected: Order['rejected']
  for (let attempt = 0; attempt < 3; attempt++) {
    let answer = ''
    try {
      const res = await run(host, { ...order, rejected }, o)
      answer = res.text
      return accept(res)
    } catch (e) {
      if (!(e instanceof AnswerError)) throw e
      rejected = { answer, why: e.message }
      host.log(`  ${order.agent}'s answer was rejected: ${e.message}`)
    }
  }
  throw new AnswerError(`${order.agent} gave no usable answer: ${rejected?.why}`)
}

/** Logged calls under a folder, newest last. */
export function listPackets(logDir: string): ReturnType<typeof summary>[] {
  const file = join(logDir, 'packets', 'index.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

export function readPacket(logDir: string, file: string): PacketLog {
  if (!/^[\w.-]+\.json$/.test(file)) throw new Error('Not a packet file name')
  return JSON.parse(readFileSync(join(logDir, 'packets', file), 'utf8')) as PacketLog
}

export function nonEmpty(text: string): string {
  if (!text.trim()) throw new AnswerError('the answer was empty')
  return text.trim()
}

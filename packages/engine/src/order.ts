import { type Project, recordRun } from '../../core/src/index.ts'
import { type AgentResult, runAgent } from './agent.ts'
import type { DeepSeekClient } from './client.ts'
import type { Usage } from './limits.ts'
import { type Packet, type WorkOrder, buildPacket, renderPacket } from './packet.ts'
import { allTools } from './tools.ts'

export interface Host {
  client: DeepSeekClient
  /** Ask the user. Called only for approvals that are switched on. */
  approve(what: keyof Project['config']['approvals'], question: string, detail: string): Promise<boolean>
  log(line: string): void
}

export type OrderResult = AgentResult & { packet: Packet }

/** The agent's answer cannot be used. It may be asked again. */
export class AnswerError extends Error {
  override name = 'AnswerError'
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

/** Build the packet, log it, and run the agent on it. Refused orders and unfinished answers are errors. */
export async function runOrder(project: Project, order: WorkOrder, host: Host, round?: number): Promise<OrderResult> {
  const packet = buildPacket(project, order)
  if (!packet.ok) throw new Error(`Order refused: ${packet.reason}`)
  host.log(renderPacket(packet))
  project.write(`log/packets/${packet.id}.json`, JSON.stringify(packet.messages, null, 2) + '\n')
  const { model, effort, maxOutput, tools } = project.config.agents[order.agent]
  const available = allTools(project, order.scene)
  const started = Date.now()
  const record = (result: string, res?: AgentResult) =>
    recordRun(project, order.scene, {
      agent: order.agent,
      ...(round === undefined ? {} : { round }),
      packet: packet.id,
      included: packet.included,
      omitted: packet.omitted,
      tokens: packet.tokens,
      model,
      usage: res?.usage,
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      result,
    })
  let res: AgentResult
  try {
    const given = tools.map((name) => available.find((t) => t.name === name) ?? raise(`${order.agent} has an unknown tool "${name}"`))
    res = await runAgent(host.client, { model, effort, maxTokens: maxOutput, messages: packet.messages, tools: given })
  } catch (e) {
    record(`error: ${(e as Error).message}`)
    throw e
  }
  record(res.stopReason, res)
  project.write(`log/packets/${packet.id}.reply.md`, res.text + '\n')
  host.log(`  → ${order.agent}: ${res.stopReason}, ${res.text.length} chars, ${usageText(res.usage)}, ${(res.durationMs / 1000).toFixed(1)}s`)
  if (res.stopReason !== 'completed') throw new AnswerError(`${order.agent} did not complete (${res.stopReason})`)
  return { ...res, packet }
}

/** Run an order whose answer code must be able to use. The agent is told what was wrong and fixes it, up to 3 attempts. */
export async function ask<T>(project: Project, order: WorkOrder, host: Host, accept: (res: OrderResult) => T, round?: number): Promise<T> {
  let rejected: WorkOrder['rejected']
  for (let attempt = 0; attempt < 3; attempt++) {
    let answer = ''
    try {
      const res = await runOrder(project, { ...order, rejected }, host, round)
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

function raise(message: string): never {
  throw new Error(message)
}

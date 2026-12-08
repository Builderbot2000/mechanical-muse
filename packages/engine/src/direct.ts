import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROMPT_DIR } from '../../core/src/index.ts'
import { runAgent } from './agent.ts'
import type { DeepSeekClient } from './client.ts'
import { AnswerError } from './order.ts'

export interface ModelSettings {
  model: string
  effort: string
  maxTokens: number
}

/**
 * Ask an agent that works outside any project: the judge, and story setup. What
 * they read includes the benchmark chapter, so none of it may enter a project's
 * files or logs. `accept` throws AnswerError to have the agent try again, up to 3 attempts.
 */
export async function askDirect<T>(client: DeepSeekClient, o: ModelSettings, prompt: string, user: string, accept: (text: string) => T): Promise<T> {
  const system = readFileSync(join(PROMPT_DIR, `${prompt}.md`), 'utf8').replace(/\r\n/g, '\n').trim()
  let content = user
  let why = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await runAgent(client, { ...o, messages: [{ role: 'system', content: system }, { role: 'user', content }] })
    const done = res.stopReason === 'completed'
    try {
      if (!done) throw new AnswerError(`the answer did not complete (${res.stopReason})`)
      return accept(res.text.trim())
    } catch (e) {
      if (!(e instanceof AnswerError)) throw e
      why = e.message
      content = `${user}\n\n${done ? `<your-last-answer>\n${res.text.trim()}\n</your-last-answer>\n\n` : ''}Your last answer could not be used. Answer again in full, fixing this:\n${why}`
    }
  }
  throw new AnswerError(`${prompt} gave no usable answer: ${why}`)
}

export function nonEmpty(text: string): string {
  if (!text.trim()) throw new AnswerError('the answer was empty')
  return text.trim()
}

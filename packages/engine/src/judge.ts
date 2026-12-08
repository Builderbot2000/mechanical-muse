import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROMPT_DIR } from '../../core/src/index.ts'
import { runAgent } from './agent.ts'
import type { DeepSeekClient } from './client.ts'
import { extractJson } from './order.ts'
import type { Judge, Verdict } from './score.ts'

/** Same typography on both sides, so the judge cannot go by which quote marks were typed. */
export function plainTypography(text: string): string {
  return text
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[^\S\n]*(?:[–—―]|--+)[^\S\n]*/g, ' - ')
    .replace(/…/g, '...')
    .replace(/[^\S\n]+/g, ' ')
}

/**
 * The blind judge. It takes text, not a project, so the benchmark chapter never
 * enters a project's files or logs.
 */
export function deepSeekJudge(client: DeepSeekClient, o: { model: string; effort: string; maxTokens: number }): Judge {
  const system = readFileSync(join(PROMPT_DIR, 'judge.md'), 'utf8').replace(/\r\n/g, '\n').trim()
  return async (a, b, reference) => {
    const piece = (tag: string, text: string) => `<${tag}>\n${plainTypography(text).trim()}\n</${tag}>`
    const user = [piece('reference', reference), piece('passage-a', a), piece('passage-b', b)].join('\n\n')
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await runAgent(client, { ...o, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] })
      const v = res.stopReason === 'completed' ? (extractJson(res.text) as Partial<Verdict> | undefined) : undefined
      if (v?.author !== 'A' && v?.author !== 'B') continue
      return { author: v.author, richer: v.richer === 'A' || v.richer === 'B' ? v.richer : undefined, tells: Array.isArray(v.tells) ? v.tells : [] }
    }
    throw new Error('The judge gave no usable answer')
  }
}

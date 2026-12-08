import type { DeepSeekClient } from './client.ts'
import { type ModelSettings, askDirect, nonEmpty } from './direct.ts'
import { AnswerError, extractJson } from './order.ts'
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

const piece = (tag: string, text: string) => `<${tag}>\n${text.trim()}\n</${tag}>`

/** The blind judge. */
export function deepSeekJudge(client: DeepSeekClient, o: ModelSettings): Judge {
  return (a, b, reference) => {
    const user = [piece('reference', plainTypography(reference)), piece('passage-a', plainTypography(a)), piece('passage-b', plainTypography(b))].join('\n\n')
    return askDirect(client, o, 'judge', user, (text) => {
      const v = extractJson(text) as Partial<Verdict> | undefined
      if (v?.author !== 'A' && v?.author !== 'B') throw new AnswerError('the answer must be the JSON object, with "author" set to "A" or "B"')
      return { author: v.author, richer: v.richer === 'A' || v.richer === 'B' ? v.richer : undefined, tells: Array.isArray(v.tells) ? v.tells : [] }
    })
  }
}

/** The same model's own prose for a real passage's events, with no help. The judge must be able to tell it from the author. */
export async function plainProse(client: DeepSeekClient, o: ModelSettings, passage: string, words: number): Promise<string> {
  const events = await askDirect(client, o, 'note-taker', piece('real-passage', passage), nonEmpty)
  return askDirect(client, o, 'plain-writer', `${piece('events', events)}\n\nAbout ${words} words.`, nonEmpty)
}

/** Words that are only ever capitalized, also in mid-sentence. Masked on both sides, so the judge cannot go by them. */
export function properNames(book: string): string[] {
  const lower = new Set(book.match(/(?<![\p{L}'’])\p{Ll}+/gu) ?? [])
  const counts = new Map<string, number>()
  for (const m of book.matchAll(/(?<=[\p{Ll},] )\p{Lu}\p{Ll}{2,}(?!\p{L})/gu)) counts.set(m[0], (counts.get(m[0]) ?? 0) + 1)
  return [...counts].filter(([w, n]) => n >= 2 && !lower.has(w.toLowerCase())).map(([w]) => w)
}

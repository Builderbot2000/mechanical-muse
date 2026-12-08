import { type Project, capFor, checkWrite, findBeat, resource, slug } from '../../core/src/index.ts'
import type { DeepSeekClient } from './client.ts'
import { type ModelSettings, askDirect } from './direct.ts'
import { AnswerError } from './order.ts'

const ACT = 'outline/acts/act-1.md'
const ALLOWED = /^(outline\/book|outline\/acts\/act-1|records\/(characters|world)\/[a-z0-9-]+)\.md$/

/** `=== FILE path` blocks → files. */
export function parseFiles(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const part of text.split(/^=== FILE +/m).slice(1)) {
    const nl = part.indexOf('\n')
    if (nl > 0) out.set(part.slice(0, nl).replace(/[`=\s]+$/, ''), part.slice(nl + 1).replace(/\n```\s*$/, '').trim() + '\n')
  }
  return out
}

export const sceneIds = (count: number) => Array.from({ length: count }, (_, i) => `ch01/s${String(i + 1).padStart(2, '0')}`)

/**
 * Story setup: a book and a one-line premise in, outline and records out. The only
 * agent that reads the whole book.
 */
export async function setUpStory(project: Project, client: DeepSeekClient, o: ModelSettings, input: { book: string; premise: string; scenes: number; words: number }): Promise<void> {
  const ids = sceneIds(input.scenes)
  const cap = (path: string) => capFor(project, path)
  const user = [
    `<book>\n${input.book}\n</book>`,
    `<formats>\n${resource(project, 'templates/records.md').text}\n</formats>`,
    `<size-limits>\nIn tokens: outline/book.md ${cap('outline/book.md')}; ${ACT} ${cap(ACT)}; each character ${cap('records/characters/x.md')}; each place ${cap('records/world/x.md')}\n</size-limits>`,
    `<task>\nPremise: ${input.premise}\nWrite exactly ${input.scenes} scene${input.scenes === 1 ? '' : 's'}, about ${input.words} words in all.\n</task>`,
  ].join('\n\n')
  const files = await askDirect(client, o, 'story-setup', user, (text) => {
    const found = parseFiles(text)
    const problems = ['outline/book.md', ACT].filter((f) => !found.has(f)).map((f) => `missing file ${f}`)
    for (const [path, content] of found) {
      if (!ALLOWED.test(path)) problems.push(`unexpected file ${path}`)
      else problems.push(...checkWrite(project, path, content).filter((i) => i.severity === 'error').map((i) => `${path}: ${i.message}`))
    }
    project.write(ACT, found.get(ACT) ?? '')
    const missing = new Set<string>()
    for (const id of ids) {
      const beat = findBeat(project, id)
      if (!beat) problems.push(`${ACT} has no scene ${id}`)
      for (const c of beat?.tags.characters ?? []) if (!found.has(`records/characters/${slug(c)}.md`)) missing.add(`records/characters/${slug(c)}.md`)
      for (const p of beat?.tags.places ?? []) if (!found.has(`records/world/${p}.md`)) missing.add(`records/world/${p}.md`)
    }
    problems.push(...[...missing].map((f) => `a scene is tagged with ${f}, which is missing`))
    if (findBeat(project, sceneIds(input.scenes + 1).at(-1)!)) problems.push(`${ACT} has more than ${input.scenes} scene(s)`)
    if (problems.length) throw new AnswerError(problems.join('\n'))
    return found
  })
  for (const [path, content] of files) project.write(path, content)
  project.write('manuscript/order.md', `# Reading order\n\n${ids.map((id) => `- ${id}`).join('\n')}\n`)
}

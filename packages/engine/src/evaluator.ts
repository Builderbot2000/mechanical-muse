import { type Project, checkCap, findQuote, renderIssues } from '../../core/src/index.ts'
import { GUIDE_FILE, guideFile } from './cards.ts'
import { AnswerError, type Host, type OrderResult, ask, extractJson } from './order.ts'
import type { WorkOrder } from './packet.ts'

export interface Evaluation {
  accept: boolean
  /** For the writer. */
  notes: string
  /** The whole new style guide, if the evaluator changed it. */
  guide?: string
}

/** The text of every piece with this tag in what the agent was sent. */
function sent(res: OrderResult, tag: string): string {
  const all = res.packet.messages.map((m) => m.content).join('\n\n')
  return [...all.matchAll(new RegExp(`<${tag} source="[^\\n]*">\\n([\\s\\S]*?)\\n</${tag}>`, 'g'))].map((m) => m[1]).join('\n\n')
}

/** Ask the evaluator about the current draft. Code checks only form: quotes are real, the guide fits. */
export function evaluate(project: Project, order: WorkOrder, host: Host, round: number): Promise<Evaluation> {
  return ask(project, order, host, (res) => parseEvaluation(project, res, host), round)
}

function parseEvaluation(project: Project, res: OrderResult, host: Host): Evaluation {
  const v = extractJson(res.text) as { accept?: unknown; notes?: unknown; guide?: unknown } | undefined
  if (typeof v?.accept !== 'boolean') throw new AnswerError('the answer must be the JSON object, with "accept" set to true or false')
  const guide = typeof v.guide === 'string' && v.guide.trim() ? v.guide.trim() : undefined
  if (guide) {
    const problems = checkCap(project, GUIDE_FILE, guideFile(guide))
    if (problems.length) throw new AnswerError(`the guide does not fit. ${renderIssues(problems)}`)
  }
  const draft = sent(res, 'draft')
  const real = sent(res, 'real-passage')
  const isReal = (quote: unknown, source: string) => typeof quote === 'string' && findQuote(source, quote).match !== 'missing'
  const given = (Array.isArray(v.notes) ? v.notes : []) as { draft?: unknown; author?: unknown; change?: unknown }[]
  const usable = given.filter((n) => typeof n?.change === 'string' && n.change.trim() && isReal(n.draft, draft) && (n.author == null || n.author === '' || isReal(n.author, real)))
  if (usable.length < given.length) host.log(`  ${given.length - usable.length} evaluator note(s) dropped: incomplete, or a quote is not word for word`)
  if (!v.accept && !usable.length) throw new AnswerError('it asks for changes, but no note has a "change" and quotes copied word for word from the draft and the real passages')
  return { accept: v.accept, notes: usable.map((n) => `- "${n.draft}"${n.author ? `\n  The author: "${n.author}"` : ''}\n  ${n.change}`).join('\n'), guide }
}

/**
 * Is the new version closer to the author than the old one? Asked unlabeled, in
 * both orders; it must win both, so a model that favors one position cannot decide.
 */
export async function isCloser(project: Project, order: WorkOrder, host: Host, older: string, newer: string, round: number): Promise<boolean> {
  for (const newIs of ['A', 'B']) {
    project.write('work/version-a.md', newIs === 'A' ? newer : older)
    project.write('work/version-b.md', newIs === 'A' ? older : newer)
    const closer = await ask(
      project,
      order,
      host,
      (res) => {
        const c = (extractJson(res.text) as { closer?: unknown } | undefined)?.closer
        if (c !== 'A' && c !== 'B') throw new AnswerError('the answer must be the JSON object, with "closer" set to "A" or "B"')
        return c
      },
      round,
    )
    if (closer !== newIs) return false
  }
  return true
}

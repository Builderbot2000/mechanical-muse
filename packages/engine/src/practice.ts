import { type Project, sharedRuns } from '../../core/src/index.ts'
import { GUIDE_FILE, loadPassages, writeGuide } from './cards.ts'
import { evaluate, isCloser } from './evaluator.ts'
import { AnswerError, type Host, ask, usageText } from './order.ts'
import type { WorkOrder } from './packet.ts'
import { spread } from './score.ts'

/** Longest run of words the event notes may share with the passage they come from. */
const MAX_SHARED_RUN = 8

export interface PracticeResult {
  /** `problem`: why the passage was given up on. */
  passages: { source: string; guideChanges: number; problem?: string }[]
  why: string
}

/**
 * Learn the voice on real passages (SPEC §9). Each is reduced to plain events and
 * written again from them. The evaluator compares the attempt with the original
 * and edits the style guide; an edit stays only if a fresh attempt made with it is
 * closer to the original.
 */
export async function runPractice(project: Project, host: Host): Promise<PracticeResult> {
  const { passages: count, tries, patience } = project.config.practice
  const pools = loadPassages(project)
  const pieces = spread([...pools].flatMap(([kind, list]) => list.map((p) => ({ ...p, kind }))), count)
  if (!pieces.length) throw new Error('There are no real passages to practice on; add some with `muse passages <book>`')
  const result: PracticeResult = { passages: [], why: 'stopped early' }
  let stale = 0
  try {
    for (const [i, piece] of pieces.entries()) {
      let changes = 0
      let problem: string | undefined
      try {
        project.remove('work/practice')
        const base = { scene: `practice/p${String(i + 1).padStart(2, '0')}`, passage: piece.source, turn: i, kinds: piece.kind ? [piece.kind] : [] }
        const order = (agent: WorkOrder['agent']): WorkOrder => ({ ...base, agent })
        const attempt = (round: number) => ask(project, order('practice-writer'), host, (r) => r.text.trim() || reject('the answer was empty'), round)

        const events = await ask(project, order('note-taker'), host, (r) => {
          const copied = sharedRuns(r.text, piece.text, MAX_SHARED_RUN)
          if (copied.length) reject(`the notes copy the passage's wording. Say these another way: ${copied.map((c) => `"${c}"`).join('; ')}`)
          return r.text.trim() || reject('the answer was empty')
        })
        project.write('work/practice/events.md', events + '\n')

        let best = await attempt(0)
        for (let round = 1; round <= tries; round++) {
          project.write('work/practice/attempt.md', best + '\n')
          const verdict = await evaluate(project, order('practice-evaluator'), host, round)
          if (verdict.accept || !verdict.guide) break
          const before = project.exists(GUIDE_FILE) ? project.read(GUIDE_FILE) : undefined
          let keep = false
          try {
            writeGuide(project, verdict.guide)
            const next = await attempt(round)
            keep = await isCloser(project, order('practice-comparer'), host, best, next, round)
            if (keep) best = next
          } finally {
            // Also when a limit stops the run here: an unproven edit does not stay.
            if (!keep && before === undefined) project.remove(GUIDE_FILE)
            else if (!keep) project.write(GUIDE_FILE, before!)
          }
          if (keep) changes++
          const history = 'work/practice/evaluations.md'
          project.write(
            history,
            `${project.readOr(history)}## Round ${round}\n${verdict.notes}\n\nStyle guide you proposed:\n${verdict.guide}\n\nResult: a new attempt made with it was ${keep ? 'closer to the author. The guide was kept.' : 'no closer to the author. The guide was not kept.'}\n\n`,
          )
        }
      } catch (e) {
        // One bad passage must not end an unattended run.
        if (!(e instanceof AnswerError)) throw e
        problem = e.message
        host.log(`Passage given up on: ${problem}`)
      }
      result.passages.push({ source: piece.source, guideChanges: changes, ...(problem ? { problem } : {}) })
      host.log(`Practice ${i + 1} of ${pieces.length}: ${changes} guide change(s) kept`)
      stale = changes ? 0 : stale + 1
      if (stale >= patience) {
        result.why = `the guide did not improve on ${stale} passage(s) in a row`
        break
      }
    }
    if (stale < patience) result.why = 'every passage was practiced'
    project.remove('work/practice')
    for (const v of ['a', 'b']) project.remove(`work/version-${v}.md`)
    return result
  } finally {
    project.write('log/practice.json', JSON.stringify({ ...result, usage: host.client.limiter.total }, null, 2) + '\n')
    host.log(`Run so far: ${usageText(host.client.limiter.total)}`)
  }
}

function reject(why: string): never {
  throw new AnswerError(why)
}

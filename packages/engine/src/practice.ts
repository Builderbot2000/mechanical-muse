import { type Chapter, type Project, sharedRuns, splitPassages } from '../../core/src/index.ts'
import { GUIDE_FILE, loadPassages, writeGuide } from './cards.ts'
import { nonEmpty } from './direct.ts'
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

/** Add a book's chapters to the project as real passages. Returns how many. */
export function addPassages(project: Project, chapters: Chapter[]): number {
  let n = 0
  for (const c of chapters) {
    splitPassages(c.text, 300).forEach((text, i) => {
      n++
      project.write(`voice/passages/ch${String(c.number).padStart(2, '0')}-${String(i + 1).padStart(3, '0')}.md`, text + '\n')
    })
  }
  return n
}

/**
 * Learn the voice on real passages (SPEC §9). Each is reduced to plain events and
 * written again from them. The evaluator compares the attempt with the original
 * and edits the style guide. The edit is tested on the next passage: it stays only
 * if a fresh attempt made with it is closer to the author there.
 */
export async function runPractice(project: Project, host: Host): Promise<PracticeResult> {
  const { passages: count, tries, patience } = project.config.practice
  const pools = loadPassages(project)
  const pieces = spread([...pools].flatMap(([kind, list]) => list.map((p) => ({ ...p, kind }))), count)
  if (!pieces.length) throw new Error('There are no real passages to practice on; add some with `muse passages <book>`')

  const order = (i: number, agent: WorkOrder['agent']): WorkOrder => ({
    agent,
    scene: `practice/p${String(i + 1).padStart(2, '0')}`,
    passage: pieces[i].source,
    turn: i,
    kinds: pieces[i].kind ? [pieces[i].kind] : [],
  })
  const events = new Map<number, string>()
  /** Attempts made with the guide as it stands. */
  const attempts = new Map<number, string>()
  const write = async (i: number, round: number) => {
    if (!events.has(i)) {
      const notes = await ask(project, order(i, 'note-taker'), host, (r) => {
        const copied = sharedRuns(r.text, pieces[i].text, MAX_SHARED_RUN)
        if (copied.length) throw new AnswerError(`the notes copy the passage's wording. Say these another way: ${copied.map((c) => `"${c}"`).join('; ')}`)
        return nonEmpty(r.text)
      })
      events.set(i, notes)
    }
    project.write('work/practice/events.md', events.get(i)! + '\n')
    return ask(project, order(i, 'practice-writer'), host, (r) => nonEmpty(r.text), round)
  }
  const current = async (i: number, round: number) => {
    if (!attempts.has(i)) attempts.set(i, await write(i, round))
    return attempts.get(i)!
  }

  const practice = async (i: number): Promise<number> => {
    const next = (i + 1) % pieces.length
    const history = 'work/practice/evaluations.md'
    let changes = 0
    for (let round = 1; round <= tries; round++) {
      project.write('work/practice/attempt.md', (await current(i, round)) + '\n')
      const verdict = await evaluate(project, order(i, 'practice-evaluator'), host, round)
      if (verdict.accept || !verdict.guide) break
      const old = await current(next, round)
      const before = project.exists(GUIDE_FILE) ? project.read(GUIDE_FILE) : undefined
      let keep = false
      try {
        writeGuide(project, verdict.guide)
        const fresh = await write(next, round)
        keep = await isCloser(project, order(next, 'practice-comparer'), host, old, fresh, round)
        if (keep) {
          attempts.clear()
          attempts.set(next, fresh)
        }
      } finally {
        // Also when a limit stops the run here: an unproven edit does not stay.
        if (!keep && before === undefined) project.remove(GUIDE_FILE)
        else if (!keep) project.write(GUIDE_FILE, before!)
      }
      if (keep) changes++
      project.write(
        history,
        `${project.readOr(history)}## Round ${round}\n${verdict.notes}\n\nStyle guide you proposed:\n${verdict.guide}\n\nResult: on another passage, an attempt made with it was ${keep ? 'closer to the author. The guide was kept.' : 'no closer to the author. The guide was not kept.'}\n\n`,
      )
    }
    return changes
  }

  const result: PracticeResult = { passages: [], why: 'stopped early' }
  let stale = 0
  try {
    for (const [i, { source }] of pieces.entries()) {
      project.remove('work/practice')
      let changes = 0
      let problem: string | undefined
      try {
        changes = await practice(i)
      } catch (e) {
        // One bad passage must not end an unattended run.
        if (!(e instanceof AnswerError)) throw e
        problem = e.message
        host.log(`Passage given up on: ${problem}`)
      }
      result.passages.push({ source, guideChanges: changes, ...(problem ? { problem } : {}) })
      host.log(`Practice ${i + 1} of ${pieces.length}: ${changes} guide change(s) kept`)
      stale = changes ? 0 : stale + 1
      if (stale >= patience) break
    }
    result.why = stale >= patience ? `the guide did not improve on ${stale} passage(s) in a row` : 'every passage was practiced'
    project.remove('work/practice')
    for (const v of ['a', 'b']) project.remove(`work/version-${v}.md`)
    return result
  } finally {
    project.write('log/practice.json', JSON.stringify({ ...result, usage: host.client.limiter.total }, null, 2) + '\n')
    host.log(`Run so far: ${usageText(host.client.limiter.total)}`)
  }
}

import { execFileSync } from 'node:child_process'
import {
  type Project,
  SCENE_ID,
  applyProposals,
  archiveThreads,
  archiveTimeline,
  archiveWork,
  lintProject,
  listProposals,
  modesFromBrief,
  recordApproval,
  renderIssues,
  renderProposals,
} from '../../core/src/index.ts'
import type { AgentResult } from './agent.ts'
import { loadPassages, writeGuide } from './cards.ts'
import { evaluate, isCloser } from './evaluator.ts'
import type { Usage } from './limits.ts'
import { type Host, extractJson, runOrder, usageText } from './order.ts'

export const STAGES = ['planner', 'writer', 'scene', 'records'] as const
export type Stage = (typeof STAGES)[number]

export interface SceneResult {
  status: 'done' | 'stopped' | 'declined'
  /** Fatal continuity issues left in the final draft. */
  fatal: number
  rewrites: number
  usage: Usage
}

/**
 * One scene: planner → writer → check and rewrite → save → records. If it fails
 * or hits a limit, everything so far stays in work/ and log/.
 */
export async function runScene(project: Project, scene: string, host: Host, opts: { stopAfter?: Stage } = {}): Promise<SceneResult> {
  if (!new RegExp(`^${SCENE_ID.source}$`).test(scene)) throw new Error(`"${scene}" is not a scene id like ch01/s01`)
  let fatal = 0
  let rewrites = 0
  const finish = (status: SceneResult['status'], why: string): SceneResult => {
    host.log(why)
    return { status, fatal, rewrites, usage: { ...host.client.limiter.total } }
  }
  const approved = async (what: keyof Project['config']['approvals'], question: string, detail: string) => {
    if (!project.config.approvals[what]) return true
    const yes = await host.approve(what, question, detail)
    recordApproval(project, scene, what, yes ? 'approved' : 'declined')
    return yes
  }
  const prose = (res: AgentResult) => {
    if (!res.text.trim()) throw new Error('the writer gave an empty answer')
    project.write('work/draft.md', res.text.trim() + '\n')
  }

  try {
    // 1. Plan. Leftovers from an earlier attempt must not pass for this one's.
    for (const f of ['brief.md', 'notes.md', 'evaluations.md', 'proposed']) project.remove(`work/${f}`)
    await runOrder(project, { agent: 'planner', scene }, host)
    const brief = project.readOr('work/brief.md')
    if (!brief) throw new Error('The planner finished without writing a brief')
    if (!(await approved('brief', `Approve the brief for ${scene}?`, brief))) return finish('declined', 'Brief declined')
    if (opts.stopAfter === 'planner') return finish('stopped', 'Stopped after the planner')

    // 2. Write.
    const kinds = modesFromBrief(brief)
    prose(await runOrder(project, { agent: 'writer', scene, kinds }, host))
    if (opts.stopAfter === 'writer') return finish('stopped', 'Stopped after the writer')

    // 3. Check, and rewrite until nothing is wrong or the limit is reached. A rewrite replaces the draft only if it is better.
    const evaluating = project.config.evaluator && loadPassages(project).size > 0
    if (!evaluating) host.log(`WARNING: nothing checks style (${project.config.evaluator ? 'there are no real passages to compare with' : 'the evaluator is switched off'})`)
    let guide: string | undefined
    let best = await checkFacts(project, scene, host, 0)
    for (let round = 0; ; round++) {
      fatal = best.fatal
      const verdict = evaluating ? await evaluate(project, { agent: 'evaluator', scene, kinds }, host, round) : undefined
      guide = verdict?.guide ?? guide
      host.log(`  round ${round + 1}: ${fatal} fatal continuity issue(s)${verdict ? `; evaluator ${verdict.accept ? 'accepts' : 'wants changes'}` : ''}`)
      const notes = [best.notes && `# Continuity\n${best.notes}`, verdict?.notes && `# Evaluator\n${verdict.notes}`]
      project.write('work/notes.md', notes.filter(Boolean).join('\n\n') + '\n')
      if (fatal === 0 && (verdict?.accept ?? true)) break
      if (rewrites >= project.config.rewrites) break
      prose(await runOrder(project, { agent: 'rewriter', scene, kinds: [...kinds, 'rewrite'] }, host, round))
      rewrites++
      const next = await checkFacts(project, scene, host, round + 1)
      // Until the new version has won, the draft is the old one.
      project.write('work/draft.md', best.draft)
      const better = next.fatal !== fatal ? next.fatal < fatal : !evaluating || (await isCloser(project, { agent: 'comparer', scene, kinds }, host, best.draft, next.draft, round))
      const result = better ? 'kept' : `set aside: it ${next.fatal > fatal ? 'contradicts the story' : 'was no closer to the author'}. The draft is still the version these notes were about`
      host.log(`  rewrite ${rewrites}: ${result}`)
      project.write('work/evaluations.md', `${project.readOr('work/evaluations.md')}## Round ${round + 1}\n${verdict?.notes || '(no notes)'}\n\nThe rewrite was ${result}.\n\n`)
      if (better) {
        best = next
        project.write('work/draft.md', best.draft)
      }
    }
    if (fatal) host.log(`WARNING: ${fatal} fatal continuity issue(s) remain; see work/notes.md`)

    // 4. Save.
    if (!(await approved('scene', `Approve scene ${scene}?`, project.read('work/draft.md')))) return finish('declined', 'Scene declined')
    project.write(`manuscript/${scene}.md`, project.read('work/draft.md'))
    if (!project.order().includes(scene)) project.write('manuscript/order.md', project.readOr('manuscript/order.md').trimEnd() + `\n- ${scene}\n`)
    if (guide) writeGuide(project, guide)
    if (opts.stopAfter === 'scene') return finish('stopped', 'Scene saved; records not updated')

    // 5. Records.
    await runOrder(project, { agent: 'record-keeper', scene }, host)
    const proposals = listProposals(project)
    if (!(await approved('records', `Apply ${proposals.length} record change(s) for ${scene}?`, renderProposals(proposals)))) return finish('declined', 'Record changes declined; left in work/proposed/')
    host.log(`Applied: ${applyProposals(project).join(', ') || 'nothing'}`)
    const threads = archiveThreads(project)
    const timeline = archiveTimeline(project)
    if (threads.moved.length || timeline.moved) host.log(`Archived threads ${threads.moved.join(', ') || '-'}; ${timeline.moved} timeline line(s)`)
    const errors = lintProject(project).filter((i) => i.severity === 'error')
    if (errors.length) host.log(`Problems in the records:\n${renderIssues(errors)}`)
    archiveWork(project, scene)
    for (const f of project.list('work', '')) if (!f.endsWith('.gitkeep')) project.remove(f)
    project.remove('work/proposed')
    commit(project, `Scene ${scene}`, host)
    return finish('done', `Scene ${scene} is finished`)
  } finally {
    host.log(`Run so far: ${usageText(host.client.limiter.total)}`)
    project.write('log/usage.json', JSON.stringify(host.client.limiter.total, null, 2) + '\n')
  }
}

/** The current draft, and what the continuity checker says of it. */
async function checkFacts(project: Project, scene: string, host: Host, round: number): Promise<{ draft: string; fatal: number; notes: string }> {
  const text = (await runOrder(project, { agent: 'continuity', scene }, host, round)).text.trim()
  const draft = project.read('work/draft.md')
  const issues = (extractJson(text) as { issues?: { severity?: string }[] } | undefined)?.issues
  if (Array.isArray(issues)) return { draft, fatal: issues.filter((i) => i?.severity === 'fatal').length, notes: issues.length ? text : '' }
  // An unreadable check is not a clean one.
  host.log('  WARNING: the continuity check is not readable JSON; counted as a fatal issue')
  return { draft, fatal: 1, notes: text }
}

/** Version the scene, when the project folder is its own git repository. */
function commit(project: Project, message: string, host: Host): void {
  if (!project.exists('.git')) return
  try {
    execFileSync('git', ['-C', project.root, 'add', '-A'], { stdio: 'pipe' })
    execFileSync('git', ['-C', project.root, 'commit', '-m', message], { stdio: 'pipe' })
  } catch (e) {
    host.log(`git commit failed: ${(e as Error).message.split('\n')[0]}`)
  }
}

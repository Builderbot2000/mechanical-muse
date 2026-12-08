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
  recordRun,
  renderIssues,
  renderProposals,
} from '../../core/src/index.ts'
import { type AgentResult, runAgent } from './agent.ts'
import type { DeepSeekClient } from './client.ts'
import type { Usage } from './limits.ts'
import { type WorkOrder, buildPacket, renderPacket } from './packet.ts'
import { allTools } from './tools.ts'

export const STAGES = ['planner', 'writer', 'scene', 'records'] as const
export type Stage = (typeof STAGES)[number]

export interface SceneHost {
  client: DeepSeekClient
  /** Ask the user. Called only for approvals that are switched on. */
  approve(what: keyof Project['config']['approvals'], question: string, detail: string): Promise<boolean>
  log(line: string): void
  /** The evaluator's slot (SPEC §9). Its notes go straight to the writer. */
  evaluate?(draft: string, round: number): Promise<{ accept: boolean; notes: string }>
}

export interface SceneResult {
  status: 'done' | 'stopped' | 'declined'
  /** Fatal continuity issues left in the final draft. */
  fatal: number
  rewrites: number
  usage: Usage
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

function usageText(u: Usage): string {
  return `${u.input} in (+${u.cacheRead} cached) / ${u.output} out (${u.reasoning} reasoning) tokens in ${u.calls} call(s)`
}

/** Build the packet, log it, and run the agent on it. Refused orders and unfinished answers are errors. */
export async function runOrder(project: Project, order: WorkOrder, host: SceneHost, round?: number): Promise<AgentResult> {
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
  host.log(`  → ${order.agent}: ${res.stopReason}, ${res.text.length} chars, ${usageText(res.usage)}, ${(res.durationMs / 1000).toFixed(1)}s`)
  if (res.stopReason !== 'completed') throw new Error(`${order.agent} did not complete (${res.stopReason})`)
  return res
}

function raise(message: string): never {
  throw new Error(message)
}

/**
 * One scene: planner → writer → check and rewrite → save → records. If it fails
 * or hits a limit, everything so far stays in work/ and log/.
 */
export async function runScene(project: Project, scene: string, host: SceneHost, opts: { stopAfter?: Stage } = {}): Promise<SceneResult> {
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
    for (const f of ['brief.md', 'notes.md', 'proposed']) project.remove(`work/${f}`)
    await runOrder(project, { agent: 'planner', scene }, host)
    const brief = project.readOr('work/brief.md')
    if (!brief) throw new Error('The planner finished without writing a brief')
    if (!(await approved('brief', `Approve the brief for ${scene}?`, brief))) return finish('declined', 'Brief declined')
    if (opts.stopAfter === 'planner') return finish('stopped', 'Stopped after the planner')

    // 2. Write.
    const kinds = modesFromBrief(brief)
    prose(await runOrder(project, { agent: 'writer', scene, kinds }, host))
    if (opts.stopAfter === 'writer') return finish('stopped', 'Stopped after the writer')

    // 3. Check, and rewrite until nothing is wrong or the limit is reached.
    for (let round = 0; ; round++) {
      const [check, verdict] = await Promise.all([runOrder(project, { agent: 'continuity', scene }, host, round), host.evaluate?.(project.read('work/draft.md'), round)])
      const issues = (extractJson(check.text) as { issues?: { severity?: string }[] } | undefined)?.issues
      // An unreadable check is not a clean one.
      if (!Array.isArray(issues)) host.log('  WARNING: the continuity check is not readable JSON; counted as a fatal issue')
      fatal = Array.isArray(issues) ? issues.filter((i) => i?.severity === 'fatal').length : 1
      host.log(`  check ${round + 1}: ${fatal} fatal continuity issue(s)${verdict ? `; evaluator ${verdict.accept ? 'accepts' : 'wants changes'}` : ''}`)
      const notes = [...(!Array.isArray(issues) || issues.length ? [`# Continuity\n${check.text.trim()}`] : []), ...(verdict?.notes ? [`# Evaluator\n${verdict.notes.trim()}`] : [])]
      project.write('work/notes.md', notes.join('\n\n') + '\n')
      if (fatal === 0 && (verdict?.accept ?? true)) break
      if (rewrites >= project.config.rewrites) break
      prose(await runOrder(project, { agent: 'rewriter', scene, kinds: [...kinds, 'rewrite'] }, host, round))
      rewrites++
    }
    if (fatal) host.log(`WARNING: ${fatal} fatal continuity issue(s) remain; see work/notes.md`)

    // 4. Save.
    if (!(await approved('scene', `Approve scene ${scene}?`, project.read('work/draft.md')))) return finish('declined', 'Scene declined')
    project.write(`manuscript/${scene}.md`, project.read('work/draft.md'))
    if (!project.order().includes(scene)) project.write('manuscript/order.md', project.readOr('manuscript/order.md').trimEnd() + `\n- ${scene}\n`)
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

/** Version the scene, when the project folder is its own git repository. */
function commit(project: Project, message: string, host: SceneHost): void {
  if (!project.exists('.git')) return
  try {
    execFileSync('git', ['-C', project.root, 'add', '-A'], { stdio: 'pipe' })
    execFileSync('git', ['-C', project.root, 'commit', '-m', message], { stdio: 'pipe' })
  } catch (e) {
    host.log(`git commit failed: ${(e as Error).message.split('\n')[0]}`)
  }
}

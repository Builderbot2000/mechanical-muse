import {
  type Project,
  type Role,
  type RoleContext,
  buildContext,
  renderManifest,
  lintProject,
  renderIssues,
  parseBanned,
  runFilter,
  appendRun,
  recordGate,
  archiveWork,
  archiveThreads,
  archiveTimeline,
  listProposals,
  renderProposals,
  applyProposals,
} from '../../core/src/index.ts'

import { execFileSync } from 'node:child_process'

/** Commit the scene and its record changes when the novel folder is a git repository. */
function gitCommit(project: Project, message: string): string {
  if (!project.exists('.git')) return 'Not a git repository; skipped commit (run git init in the novel folder to version every scene).'
  try {
    execFileSync('git', ['-C', project.root, 'add', '-A'], { stdio: 'pipe' })
    execFileSync('git', ['-C', project.root, 'commit', '-m', message], { stdio: 'pipe' })
    return `Committed: ${message}`
  } catch (e) {
    return `git commit failed: ${(e as Error).message.split('\n')[0]}`
  }
}

/**
 * The per-scene loop (SPEC §7), independent of dsh: the dsh plugin supplies
 * `runRole` (start a fresh child agent for a role) and `gate` (ask the author).
 */
export type Stage = 'planner' | 'drafter' | 'critics' | 'reviser' | 'gateB' | 'updater' | 'commit'
export const STAGES: Stage[] = ['planner', 'drafter', 'critics', 'reviser', 'gateB', 'updater', 'commit']

/** Provider-reported tokens, summed over every model call the role made. */
export interface RoleUsage {
  calls: number
  input: number
  output: number
  cacheRead: number
  reasoning: number
}

export interface RoleCallResult {
  text: string
  childId?: string
  stopReason: string
  usage?: RoleUsage
  model?: string
  startedAt: string
  durationMs: number
}

export interface PipelineHost {
  /** Start a fresh, isolated child for the role with this task prompt. */
  runRole(role: string, messages: RoleContext['messages'], sceneId: string): Promise<RoleCallResult>
  /** Ask the author. Returns true to continue. */
  gate(gate: 'A' | 'B' | 'C', question: string, detail: string): Promise<boolean>
  log(line: string): void
}

export interface PipelineOptions {
  /** Stop after this stage (spend control and testing). */
  stopAfter?: Stage
  /** Blind evaluator. A draft it tells apart goes back to the reviser with its reasons. */
  evaluate?: (draft: string) => Promise<{ caught: boolean; tells: string }>
}

/** The role prompt lives in the preset persona; the task message is everything else, stable parts first. */
export function taskPrompt(ctx: RoleContext): string {
  return [...ctx.system.slice(1), ...ctx.user].map((p) => p.text).join('\n\n')
}

function usageText(u?: RoleUsage): string {
  if (!u) return 'token usage not reported'
  return `${u.input} in (+${u.cacheRead} cached) / ${u.output} out (${u.reasoning} reasoning) tokens in ${u.calls} call(s)`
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

interface ContinuityIssue {
  severity?: string
}

export async function runScene(project: Project, sceneId: string, host: PipelineHost, opts: PipelineOptions = {}): Promise<string> {
  const stopAt = opts.stopAfter ? STAGES.indexOf(opts.stopAfter) : STAGES.length - 1
  const done = (stage: Stage) => STAGES.indexOf(stage) >= stopAt
  const report: string[] = []
  const total: RoleUsage = { calls: 0, input: 0, output: 0, cacheRead: 0, reasoning: 0 }
  const note = (s: string) => {
    report.push(s)
    host.log(s)
  }

  const call = async (role: Role, extra: Record<string, unknown> = {}) => {
    const ctx = buildContext(project, role, sceneId)
    if (ctx.hardLimit && ctx.overBudget) throw new Error(`${role} context over its hard limit:\n${renderManifest(ctx)}`)
    note(renderManifest(ctx))
    const res = await host.runRole(role, ctx.messages, sceneId)
    appendRun(project, ctx, {
      model: res.model,
      usage: res.usage,
      startedAt: res.startedAt,
      durationMs: res.durationMs,
      result: { stopReason: res.stopReason, childId: res.childId, outputChars: res.text.length, ...extra },
    })
    note(`  → ${role}: ${res.stopReason}, ${res.text.length} chars, ${usageText(res.usage)}, ${(res.durationMs / 1000).toFixed(1)}s`)
    if (res.usage) {
      total.calls += res.usage.calls
      total.input += res.usage.input
      total.output += res.usage.output
      total.cacheRead += res.usage.cacheRead
      total.reasoning += res.usage.reasoning
    }
    if (res.stopReason !== 'completed') throw new Error(`${role} did not complete (${res.stopReason})`)
    return res
  }

  // 1. Planner → work/brief.md (written through the validated write_brief tool)
  const briefBefore = project.readOr('work/brief.md')
  await call('planner')
  const brief = project.readOr('work/brief.md')
  if (!brief || brief === briefBefore || !brief.includes(`Brief: ${sceneId}`)) throw new Error('Planner finished without writing a valid brief')
  if (!(await host.gate('A', `Approve the brief for ${sceneId}?`, brief))) return stop('Gate A declined')
  recordGate(project, sceneId, 'A', 'approved')
  if (done('planner')) return stop('Stopped after planner')

  // 2. Drafter → work/draft.md (the drafter has no tools; we write its output)
  const draft = await call('drafter')
  project.write('work/draft.md', draft.text.trim() + '\n')
  if (done('drafter')) return stop('Stopped after drafter')

  // 3–6. Critics in parallel, filter, revise (bounded rounds)
  const banned = parseBanned(project.readOr(project.config.filter.bannedPath))
  let fatal = 0
  for (let round = 0; ; round++) {
    const [cont, style, verdict] = await Promise.all([call('continuity', { round }), call('style', { round }), opts.evaluate?.(project.read('work/draft.md'))])
    project.write('work/continuity.md', cont.text.trim() + '\n')
    project.write('work/style.md', style.text.trim() + (verdict?.caught ? `\n\nA blind evaluator told this draft apart from the author's real prose by:\n${verdict.tells}` : '') + '\n')
    const parsed = extractJson(cont.text) as { issues?: ContinuityIssue[] } | undefined
    // An unreadable critique is not a clean one.
    if (!Array.isArray(parsed?.issues)) note('  WARNING: the continuity critique is not readable JSON; counted as a fatal issue')
    fatal = Array.isArray(parsed?.issues) ? parsed.issues.filter((i) => i.severity === 'fatal').length : 1
    const hits = runFilter(project.read('work/draft.md'), banned)
    project.write('work/filter.md', hits.length ? hits.map((h) => `- line ${h.line}: "${h.match}" (banned: ${h.pattern})`).join('\n') + '\n' : '')
    note(`  critics round ${round + 1}: ${fatal} fatal continuity issue(s), ${hits.length} banned-pattern hit(s)`)
    if (done('critics')) return stop('Stopped after critics')
    if (verdict) note(`  blind evaluator: ${verdict.caught ? 'told the draft apart' : 'did not tell the draft apart'}`)
    if (round >= project.config.revisionRounds) break
    if (verdict && !verdict.caught && fatal === 0 && hits.length === 0) break
    const revised = await call('reviser', { round })
    project.write('work/draft.md', revised.text.trim() + '\n')
    if (done('reviser')) return stop('Stopped after first revision')
    if (!verdict && fatal === 0 && runFilter(revised.text, banned).length === 0 && round >= 0) break
  }
  if (fatal > 0) note(`WARNING: ${fatal} fatal continuity issue(s) remain; see work/continuity.md`)

  // 7. Gate B → manuscript
  if (!(await host.gate('B', `Approve scene ${sceneId}?`, project.read('work/draft.md')))) return stop('Gate B declined')
  recordGate(project, sceneId, 'B', 'approved')
  project.write(`manuscript/${sceneId}.md`, project.read('work/draft.md'))
  if (!project.order().includes(sceneId)) project.write('manuscript/order.md', project.readOr('manuscript/order.md').trimEnd() + `\n- ${sceneId}\n`)
  if (done('gateB')) return stop('Scene saved; stopped before updater')

  // 8. Updater → staged proposals; Gate C applies them
  await call('updater')
  const proposals = listProposals(project)
  if (!(await host.gate('C', `Apply ${proposals.length} record change(s) for ${sceneId}?`, renderProposals(proposals)))) return stop('Gate C declined; proposals left in work/proposed/')
  recordGate(project, sceneId, 'C', 'approved')
  note(`Applied: ${applyProposals(project).join(', ') || 'nothing'}`)
  const t = archiveThreads(project)
  const tl = archiveTimeline(project)
  if (t.moved.length || tl.moved) note(`Archived threads ${t.moved.join(', ') || '-'}; ${tl.moved} timeline line(s)`)
  const errors = lintProject(project).filter((i) => i.severity === 'error')
  if (errors.length) note(`Lint after commit:\n${renderIssues(errors)}`)
  archiveWork(project, sceneId)
  for (const f of project.list('work', '')) if (!f.endsWith('.gitkeep')) project.remove(f)
  project.remove('work/proposed')
  note(gitCommit(project, `Scene ${sceneId}`))
  return stop(`Scene ${sceneId} committed`)

  function stop(reason: string) {
    note(`Total for all roles: ${usageText(total)}`)
    note(reason)
    return report.join('\n')
  }
}

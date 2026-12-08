import type { Project } from './project.ts'
import type { Role } from './config.ts'
import { resource } from './resources.ts'
import { scout, renderDossier, type Dossier } from './scout.ts'
import { modesFromBrief, techniques, selectExemplars, loadProfile } from './voice.ts'
import { extractAnchors, quoteWindow } from './anchors.ts'
import { compareToProfile, delta, renderBandReport } from './stylometry.ts'
import { parseThreads } from './threads.ts'

/**
 * One pure function per role: (project, scene) → exactly what that role sees.
 * Each builder IS that role's row of the context matrix. Stable material
 * (prompt, voice) goes in the system part; the task-specific material goes
 * last, in the user part.
 */
export interface ContextPart {
  source: string
  tokens: number
  text: string
}

export interface Message {
  role: 'system' | 'user'
  content: string
}

export interface RoleContext {
  role: Role
  sceneId: string
  system: ContextPart[]
  user: ContextPart[]
  totalTokens: number
  budget: number
  /** Drafter budget is a hard limit; the others are logged targets. */
  hardLimit: boolean
  overBudget: boolean
  messages: Message[]
}

class Builder {
  readonly system: ContextPart[] = []
  readonly user: ContextPart[] = []
  private readonly project: Project
  constructor(project: Project) {
    this.project = project
  }
  private make(source: string, text: string, tag?: string): ContextPart {
    const body = tag ? `<${tag} source="${source}">\n${text.trim()}\n</${tag}>` : text.trim()
    return { source, tokens: this.project.tokens(body), text: body }
  }
  sys(source: string, text: string, tag?: string) {
    if (text.trim()) this.system.push(this.make(source, text, tag))
  }
  usr(source: string, text: string, tag = 'file') {
    if (text.trim()) this.user.push(this.make(source, text, tag))
  }
  done(project: Project, role: Role, sceneId: string, hardLimit = false): RoleContext {
    const totalTokens = [...this.system, ...this.user].reduce((a, p) => a + p.tokens, 0)
    const budget = project.config.budgets[role]
    return {
      role,
      sceneId,
      system: this.system,
      user: this.user,
      totalTokens,
      budget,
      hardLimit,
      overBudget: totalTokens > budget,
      messages: [
        { role: 'system', content: this.system.map((p) => p.text).join('\n\n') },
        { role: 'user', content: this.user.map((p) => p.text).join('\n\n') },
      ],
    }
  }
}

function requireFile(project: Project, rel: string, why: string): string {
  if (!project.exists(rel)) throw new Error(`${rel} is missing (${why})`)
  return project.read(rel)
}

function briefFor(project: Project, sceneId: string): string {
  const brief = requireFile(project, 'work/brief.md', 'run the planner and approve the brief first')
  const header = brief.match(/^#\s*Brief:\s*(\S+)/m)?.[1]
  if (header && header !== sceneId) throw new Error(`work/brief.md is for ${header}, not ${sceneId}`)
  return brief
}

function addVoice(b: Builder, project: Project, brief: string, opts: { sensibility: boolean }) {
  b.sys('voice/rules.md', project.readOr('voice/rules.md'), 'voice-rules')
  if (opts.sensibility) b.sys('voice/sensibility.md', project.readOr('voice/sensibility.md'), 'voice-sensibility')
  const modes = modesFromBrief(brief)
  for (const t of techniques(project, modes)) b.sys(t.path, t.text, 'voice-technique')
  for (const e of selectExemplars(project, modes, project.config.drafter.maxExemplars)) b.sys(e.path, e.text, 'voice-exemplar')
}

function castAndSetting(b: Builder, d: Dossier) {
  for (const c of d.characters) b.usr(c.path, c.text, 'snapshot')
  for (const p of d.places) b.usr(p.path, p.text, 'world')
}

// ---- roles ---------------------------------------------------------------------------

export function plannerContext(project: Project, sceneId: string): RoleContext {
  const b = new Builder(project)
  const d = scout(project, sceneId)
  b.sys('preset/planner.md', resource(project, 'planner.md').text)
  b.usr('outline/book.md', project.readOr('outline/book.md'))
  b.usr(d.beat.actFile, project.read(d.beat.actFile))
  b.usr('records/threads.md', project.readOr('records/threads.md'))
  castAndSetting(b, d)
  b.usr(`dossier ${sceneId}`, renderDossier(d), 'dossier')
  const tpl = resource(project, 'templates/brief.md')
  b.usr(tpl.source, tpl.text, 'template')
  b.usr(
    'task',
    [
      `Write the brief for ${sceneId} ("${d.beat.title}") to work/brief.md with the write_brief tool.`,
      d.beat.previous ? `Previous beat:\n${d.beat.previous}` : 'This is the first beat of its act file.',
      d.beat.next.length ? `Upcoming beats (lookahead; set up, do not resolve):\n${d.beat.next.join('\n\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    'task',
  )
  return b.done(project, 'planner', sceneId)
}

export function drafterContext(project: Project, sceneId: string): RoleContext {
  const b = new Builder(project)
  const brief = briefFor(project, sceneId)
  b.sys('preset/drafter.md', resource(project, 'drafter.md').text)
  addVoice(b, project, brief, { sensibility: true })
  b.usr('work/brief.md', brief, 'brief')
  const tail = project.tail(sceneId, project.config.drafter.tailWords)
  if (tail.scene) b.usr(`tail of ${tail.scene}`, tail.text, 'previous-scene-tail')
  b.usr('task', `Write scene ${sceneId} now${project.config.drafter.targetWords ? `, about ${project.config.drafter.targetWords} words` : ''}. Output only the scene's prose.`, 'task')
  return b.done(project, 'drafter', sceneId, true)
}

function callbackPassages(project: Project, brief: string): { anchor: string; text: string }[] {
  const out: { anchor: string; text: string }[] = []
  for (const a of extractAnchors(brief)) {
    if (!a.quote) continue
    const canonical = project.resolveScene(a.id)
    if (!canonical) continue
    const w = quoteWindow(project.sceneText(canonical), a.quote, project.config.scout.windowWords)
    if (w) out.push({ anchor: `${a.id} "${a.quote}"`, text: w })
  }
  return out
}

export function continuityContext(project: Project, sceneId: string): RoleContext {
  const b = new Builder(project)
  const brief = briefFor(project, sceneId)
  const draft = requireFile(project, 'work/draft.md', 'the drafter has not run')
  const d = scout(project, sceneId)
  b.sys('preset/continuity.md', resource(project, 'continuity.md').text)
  castAndSetting(b, d)
  b.usr('records/timeline.md', project.readOr('records/timeline.md'))
  for (const p of callbackPassages(project, brief)) b.usr(p.anchor, p.text, 'source-passage')
  b.usr('work/brief.md', brief, 'brief')
  b.usr('work/draft.md', draft, 'draft')
  b.usr('task', `Check the draft of ${sceneId} for contradictions. Return the structured issue list.`, 'task')
  return b.done(project, 'continuity', sceneId)
}

export function styleContext(project: Project, sceneId: string): RoleContext {
  const b = new Builder(project)
  const brief = briefFor(project, sceneId)
  const draft = requireFile(project, 'work/draft.md', 'the drafter has not run')
  b.sys('preset/style.md', resource(project, 'style.md').text)
  addVoice(b, project, brief, { sensibility: false })
  const profile = loadProfile(project)
  if (profile) b.usr('metrics (computed)', renderBandReport(compareToProfile(draft, profile), delta(draft, profile)), 'metrics')
  b.usr('work/draft.md', draft, 'draft')
  b.usr('task', `Review the draft of ${sceneId} against the voice. Cite a rule or exemplar for every flag. Do not rewrite.`, 'task')
  return b.done(project, 'style', sceneId)
}

export function reviserContext(project: Project, sceneId: string): RoleContext {
  const b = new Builder(project)
  const brief = briefFor(project, sceneId)
  b.sys('preset/reviser.md', resource(project, 'reviser.md').text)
  addVoice(b, project, brief, { sensibility: true })
  b.usr('work/brief.md', brief, 'brief')
  b.usr('work/continuity.md', project.readOr('work/continuity.md'), 'critique')
  b.usr('work/style.md', project.readOr('work/style.md'), 'critique')
  b.usr('work/filter.md', project.readOr('work/filter.md'), 'critique')
  b.usr('work/draft.md', requireFile(project, 'work/draft.md', 'the drafter has not run'), 'draft')
  b.usr('task', `Revise the draft of ${sceneId}. Fix every fatal issue and the flags you agree with. Output the full revised scene only.`, 'task')
  return b.done(project, 'reviser', sceneId)
}

export function updaterContext(project: Project, sceneId: string): RoleContext {
  const b = new Builder(project)
  const scenePath = `manuscript/${sceneId}.md`
  const scene = requireFile(project, scenePath, 'the scene must be approved and saved (Gate B) before updating records')
  const brief = project.readOr('work/brief.md')
  const d = scout(project, sceneId)
  b.sys('preset/updater.md', resource(project, 'updater.md').text)
  const fmt = resource(project, 'templates/records.md')
  b.sys(fmt.source, fmt.text, 'formats')
  castAndSetting(b, d)
  const open = parseThreads(project.readOr('records/threads.md')).threads.filter((t) => d.beat.tags.threads.includes(t.id))
  for (const t of open) b.usr(`records/threads.md#${t.id}`, t.raw, 'thread')
  if (d.indexLines.length) b.usr('records/index.md (matching lines)', d.indexLines.join('\n'), 'index-lines')
  const timeline = project.readOr('records/timeline.md').split('\n').filter((l) => l.startsWith('- '))
  if (timeline.length) b.usr('records/timeline.md (last 10)', timeline.slice(-10).join('\n'), 'timeline-tail')
  if (brief) b.usr('work/brief.md', brief, 'brief')
  b.usr(scenePath, scene, 'approved-scene')
  b.usr('task', `Propose the record updates for ${sceneId}. Rewrite snapshots whole with as of: ${sceneId}.`, 'task')
  return b.done(project, 'updater', sceneId)
}

export function buildContext(project: Project, role: Role, sceneId: string): RoleContext {
  switch (role) {
    case 'planner':
      return plannerContext(project, sceneId)
    case 'drafter':
      return drafterContext(project, sceneId)
    case 'continuity':
      return continuityContext(project, sceneId)
    case 'style':
      return styleContext(project, sceneId)
    case 'reviser':
      return reviserContext(project, sceneId)
    case 'updater':
      return updaterContext(project, sceneId)
  }
}

/** Short manifest for logs and the CLI. */
export function renderManifest(ctx: RoleContext): string {
  const row = (p: ContextPart) => `  ${String(p.tokens).padStart(6)}  ${p.source}`
  return [
    `${ctx.role} · ${ctx.sceneId} · ~${ctx.totalTokens} tokens (budget ${ctx.budget}${ctx.hardLimit ? ', hard' : ', soft'})${ctx.overBudget ? '  ** OVER BUDGET **' : ''}`,
    ' system:',
    ...ctx.system.map(row),
    ' user:',
    ...ctx.user.map(row),
  ].join('\n')
}


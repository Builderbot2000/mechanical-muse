import type { Project } from './project.ts'

/** One agent's turn: what it saw, what was left out, and what came back. */
export interface AgentRun {
  agent: string
  round?: number
  /** Id of the exact packet, kept in log/packets/. */
  packet: string
  included: { source: string; tokens: number }[]
  omitted: { source: string; why: string }[]
  tokens: number
  model: string
  /** Reported by the provider. Missing when the call failed. */
  usage?: { calls: number; input: number; output: number; cacheRead: number; reasoning: number }
  startedAt: string
  durationMs: number
  /** `completed`, or what went wrong. */
  result: string
}

export interface SceneLog {
  sceneId: string
  runs: AgentRun[]
  approvals: { what: string; decision: string; at: string }[]
}

export function logPath(sceneId: string): string {
  return `log/${sceneId.replace('/', '-')}.json`
}

export function readSceneLog(project: Project, sceneId: string): SceneLog {
  const p = logPath(sceneId)
  return project.exists(p) ? (JSON.parse(project.read(p)) as SceneLog) : { sceneId, runs: [], approvals: [] }
}

function update(project: Project, sceneId: string, change: (log: SceneLog) => void): void {
  const log = readSceneLog(project, sceneId)
  change(log)
  project.write(logPath(sceneId), JSON.stringify(log, null, 2) + '\n')
}

export function recordRun(project: Project, sceneId: string, run: AgentRun): void {
  update(project, sceneId, (log) => log.runs.push(run))
}

export function recordApproval(project: Project, sceneId: string, what: string, decision: string): void {
  update(project, sceneId, (log) => log.approvals.push({ what, decision, at: new Date().toISOString() }))
}

/** Copy work/* into the scene's log folder instead of losing it when the scene is saved. */
export function archiveWork(project: Project, sceneId: string): void {
  const dir = `log/${sceneId.replace('/', '-')}`
  for (const f of project.list('work', '')) if (!f.endsWith('.gitkeep')) project.write(`${dir}/${f.slice('work/'.length)}`, project.read(f))
}

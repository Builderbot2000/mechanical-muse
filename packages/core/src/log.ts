import type { Project } from './project.ts'
import type { RoleContext } from './context.ts'
import type { Role } from './config.ts'

/** G8: one JSON log per scene, plus a copy of work/* when the scene is committed. */
export interface RoleRun {
  role: Role
  round?: number
  /** Manifest of what the role saw: source + estimated tokens. */
  input: { source: string; tokens: number }[]
  estimatedTokens: number
  /** Real usage reported by the provider, when available. */
  usage?: { calls?: number; input?: number; output?: number; cacheRead?: number; reasoning?: number }
  model?: string
  startedAt: string
  durationMs?: number
  result?: unknown
}

export interface SceneLog {
  sceneId: string
  runs: RoleRun[]
  gates: { gate: 'A' | 'B' | 'C'; decision: string; at: string }[]
  filterHits: number[]
  revisionRounds: number
}

export function logPath(sceneId: string): string {
  return `.longform/log/${sceneId.replace('/', '-')}.json`
}

export function readSceneLog(project: Project, sceneId: string): SceneLog {
  const p = logPath(sceneId)
  return project.exists(p) ? (JSON.parse(project.read(p)) as SceneLog) : { sceneId, runs: [], gates: [], filterHits: [], revisionRounds: 0 }
}

export function appendRun(project: Project, ctx: RoleContext, extra: Partial<RoleRun> = {}): SceneLog {
  const log = readSceneLog(project, ctx.sceneId)
  log.runs.push({
    role: ctx.role,
    input: [...ctx.system, ...ctx.user].map((p) => ({ source: p.source, tokens: p.tokens })),
    estimatedTokens: ctx.totalTokens,
    startedAt: new Date().toISOString(),
    ...extra,
  })
  project.write(logPath(ctx.sceneId), JSON.stringify(log, null, 2) + '\n')
  return log
}

export function recordGate(project: Project, sceneId: string, gate: 'A' | 'B' | 'C', decision: string): void {
  const log = readSceneLog(project, sceneId)
  log.gates.push({ gate, decision, at: new Date().toISOString() })
  project.write(logPath(sceneId), JSON.stringify(log, null, 2) + '\n')
}

/** Copy work/* into the scene's log folder instead of losing it on commit. */
export function archiveWork(project: Project, sceneId: string): string[] {
  const dir = `.longform/log/${sceneId.replace('/', '-')}`
  const copied: string[] = []
  for (const f of project.list('work')) {
    const dest = `${dir}/${f.slice('work/'.length)}`
    project.write(dest, project.read(f))
    copied.push(dest)
  }
  return copied
}

import type { Project } from './project.ts'
import type { Issue } from './anchors.ts'
import { validateAnchors } from './anchors.ts'
import { checkCap } from './caps.ts'
import { checkSnapshot, type SnapshotCheckOptions } from './snapshot.ts'
import { checkThreads } from './threads.ts'
import { matchGlob } from './glob.ts'

const ANCHORED = ['records/**', 'work/brief.md']

/**
 * Validate one write before it lands (G2 caps, G3 snapshot schema, G4 anchors,
 * thread format). This is what the dsh write_* tools call; errors go back to
 * the model as "rewrite to fit" messages.
 */
export function checkWrite(project: Project, relPath: string, content: string, opts: SnapshotCheckOptions = {}): Issue[] {
  const issues: Issue[] = [...checkCap(project, relPath, content)]
  if (ANCHORED.some((g) => matchGlob(g, relPath))) issues.push(...validateAnchors(project, content, relPath))
  const previous = opts.previous ?? (project.exists(relPath) ? project.read(relPath) : undefined)
  issues.push(...checkSnapshot(project, relPath, content, { ...opts, previous }))
  if (relPath === 'records/threads.md' || relPath === 'records/threads-archive.md') issues.push(...checkThreads(content, relPath))
  return issues
}

/** Whole-project lint: re-validates every anchor, so prose edits can't silently break records. */
export function lintProject(project: Project): Issue[] {
  const issues: Issue[] = []
  const files = [
    ...project.list('records'),
    ...project.list('outline'),
    ...project.list('voice').filter((p) => !p.startsWith('voice/exemplars/')),
    ...(project.exists('work/brief.md') ? ['work/brief.md'] : []),
  ]
  for (const f of files) {
    const content = project.read(f)
    issues.push(...checkCap(project, f, content))
    if (ANCHORED.some((g) => matchGlob(g, f))) issues.push(...validateAnchors(project, content, f))
    issues.push(...checkSnapshot(project, f, content))
    if (f === 'records/threads.md' || f === 'records/threads-archive.md') issues.push(...checkThreads(content, f))
  }
  const order = project.order()
  for (const id of order) {
    if (!project.resolveScene(id)) issues.push({ severity: 'warn', file: 'manuscript/order.md', message: `${id} is listed but has no scene file yet` })
  }
  const listed = new Set(order)
  for (const f of project.list('manuscript')) {
    const m = f.match(/^manuscript\/(ch\d{2,}\/s\d{2,}[a-z]?)\.md$/)
    if (m && !listed.has(m[1])) issues.push({ severity: 'warn', file: f, message: `${m[1]} is not in manuscript/order.md, so it has no place in reading order` })
  }
  return issues
}

export function renderIssues(issues: Issue[]): string {
  if (!issues.length) return 'No issues.'
  return issues
    .map((i) => `${i.severity === 'error' ? 'ERROR' : 'warn '} ${i.file ?? ''}${i.line ? `:${i.line}` : ''}  ${i.message}`)
    .join('\n')
}

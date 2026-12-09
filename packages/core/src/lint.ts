import type { Story } from './story.ts'
import type { Issue } from './anchors.ts'
import { validateAnchors } from './anchors.ts'
import { checkCap } from './caps.ts'
import { checkSnapshot, type SnapshotCheckOptions } from './snapshot.ts'
import { checkThreads } from './threads.ts'
import { matchGlob } from './glob.ts'

const ANCHORED = ['state/**', 'work/brief.md']

/**
 * Validate one write before it lands (G2 caps, G3 snapshot schema, G4 anchors,
 * thread format). This is what the agents' write tools call; errors go back to
 * the model as "rewrite to fit" messages.
 */
export function checkWrite(story: Story, relPath: string, content: string, opts: SnapshotCheckOptions = {}): Issue[] {
  const issues: Issue[] = [...checkCap(story, relPath, content)]
  if (ANCHORED.some((g) => matchGlob(g, relPath))) issues.push(...validateAnchors(story, content, relPath))
  const previous = opts.previous ?? (story.exists(relPath) ? story.read(relPath) : undefined)
  issues.push(...checkSnapshot(story, relPath, content, { ...opts, previous }))
  if (relPath === 'state/threads.md' || relPath === 'state/threads-archive.md') issues.push(...checkThreads(content, relPath))
  return issues
}

/** Whole-story lint: re-validates every anchor, so prose edits can't silently break the story state. */
export function lintProject(story: Story): Issue[] {
  const issues: Issue[] = []
  const files = [
    ...story.list('state'),
    ...story.list('outline'),
    ...(story.exists('work/brief.md') ? ['work/brief.md'] : []),
  ]
  for (const f of files) {
    const content = story.read(f)
    issues.push(...checkCap(story, f, content))
    if (ANCHORED.some((g) => matchGlob(g, f))) issues.push(...validateAnchors(story, content, f))
    issues.push(...checkSnapshot(story, f, content))
    if (f === 'state/threads.md' || f === 'state/threads-archive.md') issues.push(...checkThreads(content, f))
  }
  const order = story.order()
  for (const id of order) {
    if (!story.resolveScene(id)) issues.push({ severity: 'warn', file: 'manuscript/order.md', message: `${id} is listed but has no scene file yet` })
  }
  const listed = new Set(order)
  for (const f of story.list('manuscript')) {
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

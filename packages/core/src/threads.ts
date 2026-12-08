import type { Project } from './project.ts'
import type { Issue } from './anchors.ts'
import { SCENE_ID, SCENE_ID_G } from './project.ts'

export const THREAD_STATES = ['planted', 'building', 'paid', 'dropped'] as const
export type ThreadState = (typeof THREAD_STATES)[number]

export interface Thread {
  id: string
  title: string
  fields: Map<string, string>
  raw: string
}

export interface ParsedThreads {
  preamble: string
  threads: Thread[]
}

/** Parse `## T-014 Title` blocks followed by `key: value` lines. */
export function parseThreads(text: string): ParsedThreads {
  const parts = text.split(/^(?=## T-\d+)/m)
  const preamble = parts[0].startsWith('## T-') ? '' : parts.shift()!
  const threads = parts.map((raw) => {
    const [head, ...body] = raw.split('\n')
    const m = head.match(/^## (T-\d+)\s*(.*)$/)!
    const fields = new Map<string, string>()
    for (const line of body) {
      const f = line.match(/^([a-z][a-z ]*?):\s*(.*)$/i)
      if (f) fields.set(f[1].trim().toLowerCase(), f[2].trim())
    }
    return { id: m[1], title: m[2].trim(), fields, raw: raw.trimEnd() + '\n' }
  })
  return { preamble, threads }
}

export function checkThreads(text: string, file = 'records/threads.md'): Issue[] {
  const issues: Issue[] = []
  const seen = new Set<string>()
  for (const t of parseThreads(text).threads) {
    if (seen.has(t.id)) issues.push({ severity: 'error', file, message: `${t.id} appears twice` })
    seen.add(t.id)
    const state = t.fields.get('state')
    if (!state || !(THREAD_STATES as readonly string[]).includes(state)) {
      issues.push({ severity: 'error', file, message: `${t.id}: state must be one of ${THREAD_STATES.join(' | ')} (got "${state ?? ''}")` })
    }
    if (!t.fields.get('planted')?.match(SCENE_ID)) {
      issues.push({ severity: 'error', file, message: `${t.id}: needs "planted: chNN/sMM \"quote\""` })
    }
    if ((state === 'paid' || state === 'dropped') && file === 'records/threads.md') {
      issues.push({ severity: 'warn', file, message: `${t.id} is ${state}: run \`longform archive\` to move it to threads-archive.md` })
    }
  }
  return issues
}

/** G7: move paid/dropped threads from threads.md to threads-archive.md. */
export function archiveThreads(project: Project): { moved: string[] } {
  const parsed = parseThreads(project.readOr('records/threads.md'))
  const keep: Thread[] = []
  const move: Thread[] = []
  for (const t of parsed.threads) {
    const s = t.fields.get('state')
    ;(s === 'paid' || s === 'dropped' ? move : keep).push(t)
  }
  if (move.length === 0) return { moved: [] }
  const archive = project.readOr('records/threads-archive.md', '# Threads archive (paid or dropped; search only)\n\n')
  project.write('records/threads.md', parsed.preamble + keep.map((t) => t.raw).join('\n'))
  project.write('records/threads-archive.md', archive.trimEnd() + '\n\n' + move.map((t) => t.raw).join('\n'))
  return { moved: move.map((t) => t.id) }
}

// ---- timeline --------------------------------------------------------------------

/**
 * Timeline lines: `- ch03/s02 | Day 12, evening | Mara promises the house.`
 * Entries anchored before the window (last N scenes in reading order) move to
 * timeline-archive.md, so timeline.md stays under its cap as the book grows.
 */
export function archiveTimeline(project: Project): { moved: number } {
  const text = project.readOr('records/timeline.md')
  if (!text) return { moved: 0 }
  const order = project.order().filter((s) => project.resolveScene(s))
  const cutoff = order.length - project.config.timeline.windowScenes
  if (cutoff <= 0) return { moved: 0 }
  const keep: string[] = []
  const move: string[] = []
  for (const line of text.split('\n')) {
    const ids = line.startsWith('- ') ? line.match(SCENE_ID_G) : null
    if (!ids) {
      keep.push(line)
      continue
    }
    const newest = Math.max(...ids.map((id) => project.position(id)))
    ;(newest >= 0 && newest < cutoff ? move : keep).push(line)
  }
  if (move.length === 0) return { moved: 0 }
  const archive = project.readOr('records/timeline-archive.md', '# Timeline archive (search only)\n\n')
  project.write('records/timeline.md', keep.join('\n'))
  project.write('records/timeline-archive.md', archive.trimEnd() + '\n' + move.join('\n') + '\n')
  return { moved: move.length }
}

import type { Project } from './project.ts'
import type { Issue } from './anchors.ts'
import { SCENE_ID } from './project.ts'

/**
 * G3 (revised): snapshots describe the present. Instead of guessing whether a
 * write "only appends", we require a fixed field schema (one value per key) and
 * an `as of:` anchor that never moves backward in reading order.
 */
export const CHARACTER_FIELDS = [
  'as of',
  'where',
  'wants (now)',
  'knows',
  'does not know',
  'believes (wrongly)',
  'physical',
  'voice in dialogue',
  'relationships',
  'open threads',
] as const

export interface Snapshot {
  heading?: string
  fields: Map<string, string>
  duplicates: string[]
  stray: { line: number; text: string }[]
}

export function parseSnapshot(text: string): Snapshot {
  const fields = new Map<string, string>()
  const duplicates: string[] = []
  const stray: { line: number; text: string }[] = []
  let heading: string | undefined
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return
    const h = line.match(/^#\s+(.+)$/)
    if (h && heading === undefined) {
      heading = h[1].trim()
      return
    }
    const f = line.match(/^([a-z][a-z ()/-]*?):\s*(.*)$/i)
    if (f) {
      const key = f[1].trim().toLowerCase()
      if (fields.has(key)) duplicates.push(key)
      fields.set(key, f[2].trim())
    } else {
      stray.push({ line: i + 1, text: line })
    }
  })
  return { heading, fields, duplicates, stray }
}

export interface SnapshotCheckOptions {
  /** Content currently on disk (to stop `as of` moving backward). */
  previous?: string
  /** When the updater writes after a scene, `as of` must equal that scene. */
  currentScene?: string
}

export function checkSnapshot(project: Project, relPath: string, content: string, opts: SnapshotCheckOptions = {}): Issue[] {
  const isCharacter = relPath.startsWith('records/characters/')
  const isWorld = relPath.startsWith('records/world/')
  if (!isCharacter && !isWorld) return []
  const issues: Issue[] = []
  const err = (message: string, line?: number) => issues.push({ severity: 'error', file: relPath, line, message })
  const snap = parseSnapshot(content)

  if (!snap.heading) err('Snapshot needs a `# Name` heading on its first line')
  for (const d of snap.duplicates) err(`Field "${d}" appears more than once. A snapshot holds one current value per field: replace it, don't append`)

  const asOf = snap.fields.get('as of')
  const asOfId = asOf?.match(SCENE_ID)?.[0]
  if (asOf?.trim().toLowerCase() === 'start') {
    // Hand-written initial state, before any scene exists. Writes after a scene must name it.
    if (opts.currentScene) err(`as of: must be updated to ${opts.currentScene}`)
  } else if (!asOfId) err('Missing `as of: chNN/sMM` (or `as of: start` for the initial state)')
  else {
    if (!project.resolveScene(asOfId)) err(`as of: ${asOfId} does not resolve to a scene file`)
    if (opts.currentScene && asOfId !== opts.currentScene) err(`as of: must be updated to ${opts.currentScene}`)
    const prevId = opts.previous ? parseSnapshot(opts.previous).fields.get('as of')?.match(SCENE_ID)?.[0] : undefined
    if (prevId && project.position(prevId) > project.position(asOfId)) err(`as of: moved backward (${prevId} → ${asOfId})`)
  }

  if (isCharacter) {
    const allowed = new Set<string>(CHARACTER_FIELDS)
    for (const key of snap.fields.keys()) {
      if (!allowed.has(key)) err(`Unknown field "${key}". Allowed: ${CHARACTER_FIELDS.join(', ')}`)
    }
    for (const s of snap.stray) err(`Line is not a "field: value" entry. Snapshots hold current state, not narrative: "${s.text.slice(0, 60)}"`, s.line)
  }
  return issues
}

import type { Project } from './project.ts'
import type { VoiceProfile } from './stylometry.ts'

/**
 * The voice store, sliced so each role loads only what it needs:
 *   voice/rules.md               always loaded (drafter, style critic, reviser)
 *   voice/sensibility.md         drafter, reviser
 *   voice/techniques/<mode>.md   only for the scene's modes
 *   voice/exemplars/<mode>/*.md  2–3 real passages matched to the scene's modes
 *   voice/banned.md              filter (code) only
 *   voice/profile.json           style critic metrics report + evaluation (code) only
 *   voice/evidence.md            author review only, never loaded
 */
export const MODES = [
  'description-place',
  'description-person',
  'dialogue',
  'action',
  'interiority',
  'transition',
  'opening',
  'ending',
] as const

export interface VoiceFile {
  path: string
  text: string
}

/** Read modes from a brief: a `## Modes` section or a `Modes: a, b` line. */
export function modesFromBrief(brief: string): string[] {
  const inline = brief.match(/^#*\s*Modes:\s*(.+)$/im)
  let raw = inline?.[1]
  if (!raw) {
    const sec = brief.match(/^##\s*Modes\s*\n+([^#]+)/im)
    raw = sec?.[1]
  }
  if (!raw) return []
  return [...new Set(raw.split(/[,\n]/).map((s) => s.replace(/^[-*\s]+/, '').trim().toLowerCase()).filter(Boolean))]
}

export function techniques(project: Project, modes: string[]): VoiceFile[] {
  return modes
    .map((m) => `voice/techniques/${m}.md`)
    .filter((p) => project.exists(p))
    .map((path) => ({ path, text: project.read(path) }))
}

/** Round-robin across the scene's modes, deterministic (sorted file names). */
export function selectExemplars(project: Project, modes: string[], max: number): VoiceFile[] {
  const pools = modes.map((m) => project.list(`voice/exemplars/${m}`))
  if (pools.every((p) => p.length === 0)) {
    // Fall back to any exemplars so the drafter always sees real prose.
    pools.push(project.list('voice/exemplars'))
  }
  const picked: string[] = []
  for (let round = 0; picked.length < max && pools.some((p) => p.length > round); round++) {
    for (const pool of pools) {
      if (picked.length >= max) break
      const f = pool[round]
      if (f && !picked.includes(f)) picked.push(f)
    }
  }
  return picked.map((path) => ({ path, text: project.read(path) }))
}

export function loadProfile(project: Project): VoiceProfile | undefined {
  return project.exists('voice/profile.json') ? (JSON.parse(project.read('voice/profile.json')) as VoiceProfile) : undefined
}

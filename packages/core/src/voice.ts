import type { Project } from './project.ts'
import type { VoiceProfile } from './stylometry.ts'

/** Kinds of work, from a brief: a `## Modes` section or a `Modes: a, b` line. */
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

/**
 * Pick real passages from pools, one pool per kind of work, taking turns.
 * `turn` (the scene's place in the book) moves the starting point, so scenes of
 * the same kind get different passages. Same inputs, same choice.
 */
export function rotatePick<T>(pools: T[][], max: number, turn: number): T[] {
  const used = pools.filter((p) => p.length)
  if (!used.length || max <= 0) return []
  const perPool = Math.ceil(max / used.length)
  const rotated = used.map((p) => p.map((_, i) => p[(turn * perPool + i) % p.length]))
  const picked: T[] = []
  for (let round = 0; picked.length < max && rotated.some((p) => p.length > round); round++) {
    for (const pool of rotated) if (picked.length < max && round < pool.length && !picked.includes(pool[round])) picked.push(pool[round])
  }
  return picked
}

/** Style measurements. For scoring only; no agent sees them. */
export function loadProfile(project: Project): VoiceProfile | undefined {
  return project.exists('voice/profile.json') ? (JSON.parse(project.read('voice/profile.json')) as VoiceProfile) : undefined
}

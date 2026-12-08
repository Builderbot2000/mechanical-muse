import type { Project } from './project.ts'

/**
 * Act files carry scene beats with entity tags:
 *
 *   ## ch10 The Return
 *   ### s01 Night at the house  @Teo @Mara #T-014 %compass ~salt-house
 *   - Teo lets himself in with the old key.
 *
 * Tags: @character  #thread  %object/motif/term  ~place (world file).
 * Multi-word names use hyphens: @Mara-Velez → "Mara Velez".
 */
export interface Tags {
  characters: string[]
  threads: string[]
  terms: string[]
  places: string[]
}

export interface Beat {
  sceneId: string
  actFile: string
  chapterTitle: string
  title: string
  tags: Tags
  /** The scene's heading line and bullet beats, verbatim. */
  text: string
  /** Text of adjacent beats in the same act file, for lookahead. */
  previous?: string
  next: string[]
}

const TAG = /(^|\s)([@#%~])([\p{L}\p{N}][\p{L}\p{N}_'’-]*)/gu

export function parseTags(line: string): { tags: Tags; rest: string } {
  const tags: Tags = { characters: [], threads: [], terms: [], places: [] }
  for (const m of line.matchAll(TAG)) {
    const value = m[3]
    const human = value.replace(/-/g, ' ')
    if (m[2] === '@') tags.characters.push(human)
    else if (m[2] === '#') tags.threads.push(value.toUpperCase())
    else if (m[2] === '%') tags.terms.push(human)
    else tags.places.push(value.toLowerCase())
  }
  return { tags, rest: line.replace(TAG, '$1').replace(/\s+/g, ' ').trim() }
}

interface RawBeat {
  sceneId: string
  chapterTitle: string
  heading: string
  lines: string[]
}

function parseActFile(text: string): RawBeat[] {
  const beats: RawBeat[] = []
  let chapter: { id: string; title: string } | undefined
  let current: RawBeat | undefined
  for (const line of text.split('\n')) {
    const ch = line.match(/^##\s+(ch\d{2,})\b\s*(.*)$/)
    if (ch) {
      chapter = { id: ch[1], title: ch[2].trim() }
      current = undefined
      continue
    }
    const sc = line.match(/^###\s+(s\d{2,}[a-z]?)\b\s*(.*)$/)
    if (sc && chapter) {
      current = { sceneId: `${chapter.id}/${sc[1]}`, chapterTitle: chapter.title, heading: line, lines: [] }
      beats.push(current)
      continue
    }
    if (/^#{1,2}\s/.test(line)) current = undefined
    else if (current && line.trim()) current.lines.push(line)
  }
  return beats
}

export function findBeat(project: Project, sceneId: string, lookahead = 2): Beat | undefined {
  for (const actFile of project.list('outline/acts')) {
    const beats = parseActFile(project.read(actFile))
    const i = beats.findIndex((b) => b.sceneId === sceneId)
    if (i === -1) continue
    const b = beats[i]
    const headingRest = b.heading.replace(/^###\s+s\d{2,}[a-z]?\s*/, '')
    const { tags, rest } = parseTags(headingRest)
    // Tags may also appear on beat lines.
    for (const l of b.lines) {
      const t = parseTags(l).tags
      tags.characters.push(...t.characters)
      tags.threads.push(...t.threads)
      tags.terms.push(...t.terms)
      tags.places.push(...t.places)
    }
    const uniq = (a: string[]) => [...new Set(a)]
    const render = (rb: RawBeat) => [`${rb.sceneId}: ${rb.heading.replace(/^###\s+s\d{2,}[a-z]?\s*/, '')}`, ...rb.lines].join('\n')
    return {
      sceneId,
      actFile,
      chapterTitle: b.chapterTitle,
      title: rest,
      tags: { characters: uniq(tags.characters), threads: uniq(tags.threads), terms: uniq(tags.terms), places: uniq(tags.places) },
      text: render(b),
      previous: i > 0 ? render(beats[i - 1]) : undefined,
      next: beats.slice(i + 1, i + 1 + lookahead).map(render),
    }
  }
  return undefined
}

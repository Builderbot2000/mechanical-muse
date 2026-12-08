import type { Project } from './project.ts'
import { findBeat } from './outline.ts'

/**
 * Anchors (G4). Two written forms are recognised:
 *   pointer form:   ch03/s02 "You'll have the house"
 *   callback form:  > "You'll have the house." (ch03/s02)
 * A bare `ch03/s02` is an anchor without a quote.
 */
export interface Anchor {
  id: string
  quote?: string
  /** 1-based line number in the source text. */
  line: number
  raw: string
}

export type Severity = 'error' | 'warn'

export interface Issue {
  severity: Severity
  file?: string
  line?: number
  message: string
}

const ID = String.raw`ch\d{2,}\/s\d{2,}[a-z]?`
const Q_OPEN = `["“]`
const Q_CLOSE = `["”]`
const CALLBACK = new RegExp(`${Q_OPEN}([^"“”\\n]+)${Q_CLOSE}\\s*\\((${ID})\\)`, 'g')
const POINTER = new RegExp(`(?<![\\w/])(${ID})(?:\\s+${Q_OPEN}([^"“”\\n]+)${Q_CLOSE})?`, 'g')

export function extractAnchors(text: string): Anchor[] {
  const out: Anchor[] = []
  const lines = text.split('\n')
  lines.forEach((lineText, idx) => {
    const masked = lineText.split('')
    for (const m of lineText.matchAll(CALLBACK)) {
      out.push({ id: m[2], quote: m[1], line: idx + 1, raw: m[0] })
      for (let i = m.index!; i < m.index! + m[0].length; i++) masked[i] = ' '
    }
    const rest = masked.join('')
    for (const m of rest.matchAll(POINTER)) {
      out.push({ id: m[1], quote: m[2], line: idx + 1, raw: m[0] })
    }
  })
  return out
}

/** Normalise typography so straight/curly quotes, dashes and spacing don't break matches. */
export function normalizeForMatch(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[–—―‒]/g, '-')
    .replace(/…/g, '...')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Trailing/leading punctuation a quote may carry that the source sentence doesn't. */
function trimQuote(q: string): string {
  return q.replace(/^[\s.,;:!?'"-]+|[\s.,;:!?'"-]+$/g, '')
}

export type QuoteMatch = 'exact' | 'case-insensitive' | 'missing'

export function findQuote(source: string, quote: string): { match: QuoteMatch; index: number } {
  const src = normalizeForMatch(source)
  const q = trimQuote(normalizeForMatch(quote))
  if (!q) return { match: 'missing', index: -1 }
  let i = src.indexOf(q)
  if (i !== -1) return { match: 'exact', index: i }
  i = src.toLowerCase().indexOf(q.toLowerCase())
  if (i !== -1) return { match: 'case-insensitive', index: i }
  return { match: 'missing', index: -1 }
}

/** Return the passage around a verbatim quote, ±`words` words, for critics and dossiers. */
export function quoteWindow(source: string, quote: string, words: number): string | undefined {
  const body = source.replace(/^#.*$/gm, '')
  const norm = normalizeForMatch(body)
  const { index } = findQuote(body, quote)
  if (index < 0) return undefined
  const before = norm.slice(0, index).split(' ').filter(Boolean)
  const after = norm.slice(index).split(' ').filter(Boolean)
  const head = before.slice(Math.max(0, before.length - words))
  const tail = after.slice(0, words + trimQuote(normalizeForMatch(quote)).split(' ').length)
  return (before.length > words ? '…' : '') + [...head, ...tail].join(' ').trim() + (after.length > tail.length ? '…' : '')
}

/** Validate every anchor in `text`. Unresolved ids and missing quotes are errors. */
export function validateAnchors(project: Project, text: string, file?: string): Issue[] {
  const issues: Issue[] = []
  for (const a of extractAnchors(text)) {
    const canonical = project.resolveScene(a.id)
    if (!canonical) {
      // A forward reference (a planned scene in order.md, not yet written) is fine
      // as a bare id, e.g. "sets up ch03/s02". Quoting an unwritten scene is not.
      const planned = project.order().includes(a.id) || findBeat(project, a.id) !== undefined
      if (planned && a.quote === undefined) continue
      issues.push({
        severity: 'error',
        file,
        line: a.line,
        message: planned
          ? `Quote from ${a.id}, which is not written yet. Callbacks can only quote existing scenes`
          : `Anchor ${a.id} does not resolve to a scene file and is not a planned scene (order.md or outline beats)`,
      })
      continue
    }
    if (a.quote === undefined) continue
    const res = findQuote(project.sceneText(canonical), a.quote)
    if (res.match === 'missing') {
      issues.push({
        severity: 'error',
        file,
        line: a.line,
        message: `Quote "${a.quote}" not found verbatim in ${a.id}${canonical !== a.id ? ` (alias of ${canonical})` : ''}`,
      })
    } else if (res.match === 'case-insensitive') {
      issues.push({ severity: 'warn', file, line: a.line, message: `Quote "${a.quote}" matches ${a.id} only ignoring case` })
    }
  }
  return issues
}

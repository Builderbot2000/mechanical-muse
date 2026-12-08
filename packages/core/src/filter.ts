/**
 * G6: deterministic banned-pattern filter.
 * banned.md: one entry per bullet. `- phrase` matches case-insensitively on
 * word boundaries; `- /regex/flags` is a raw regex. Text after ` # ` is a comment.
 */
export interface BannedPattern {
  source: string
  re: RegExp
}

export interface FilterHit {
  pattern: string
  match: string
  index: number
  line: number
  column: number
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function parseBanned(text: string): BannedPattern[] {
  const out: BannedPattern[] = []
  for (const rawLine of text.split('\n')) {
    const m = rawLine.match(/^\s*[-*]\s+(.+?)\s*$/)
    if (!m) continue
    const entry = m[1].replace(/\s+#\s.*$/, '').trim()
    if (!entry) continue
    const rx = entry.match(/^\/(.+)\/([a-z]*)$/)
    if (rx) {
      const flags = rx[2].includes('g') ? rx[2] : rx[2] + 'g'
      out.push({ source: entry, re: new RegExp(rx[1], flags) })
    } else {
      const phrase = escapeRe(entry).replace(/\\?'/g, "['’]").replace(/\s+/g, '\\s+')
      out.push({ source: entry, re: new RegExp(`(?<![\\p{L}\\p{N}])${phrase}(?![\\p{L}\\p{N}])`, 'giu') })
    }
  }
  return out
}

export function runFilter(text: string, patterns: BannedPattern[]): FilterHit[] {
  const lineStarts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1)
  const locate = (index: number) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= index) lo = mid
      else hi = mid - 1
    }
    return { line: lo + 1, column: index - lineStarts[lo] + 1 }
  }
  const hits: FilterHit[] = []
  for (const p of patterns) {
    p.re.lastIndex = 0
    for (const m of text.matchAll(p.re)) {
      hits.push({ pattern: p.source, match: m[0], index: m.index!, ...locate(m.index!) })
    }
  }
  return hits.sort((a, b) => a.index - b.index)
}

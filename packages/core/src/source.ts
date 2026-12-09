
/**
 * Turn a plain-text book (hard-wrapped, a blank line after every line, as PDF
 * extraction leaves it) into chapters of clean paragraphs. A line holding only
 * a section number starts a section; number 1 starts a chapter.
 */
export interface Chapter {
  number: number
  text: string
}

const ENDS = /[.!?…—][”’")]*$/

export function joinLines(lines: string[]): string[] {
  const longest = Math.max(...lines.map((l) => l.trim().length), 1)
  const paragraphs: string[] = []
  let prev = ''
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    // A new paragraph needs a finished sentence, then an indent, a speech, or a short previous line.
    const fresh = !prev || (ENDS.test(prev) && (/^\s/.test(raw) || /^[“"]/.test(line) || prev.length < longest * 0.75))
    if (fresh) paragraphs.push(line)
    else paragraphs[paragraphs.length - 1] += ' ' + line
    prev = line
  }
  // Two speeches run together on one line are two paragraphs.
  return paragraphs.flatMap((p) => p.split(/(?<=”)\s*(?=“)|(?<=[.!?…])(?=“)/))
}

export function parseBook(raw: string): Chapter[] {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const back = lines.findLastIndex((l) => /^\s*Afterword\s*$/i.test(l))
  const body = back > lines.length / 2 ? lines.slice(0, back) : lines
  const chapters: string[][][] = []
  for (const l of body) {
    const n = l.match(/^\s*(\d{1,2})\s*$/)?.[1]
    const chapter = chapters.at(-1)
    if (n === '1') chapters.push([[]])
    else if (n && chapter && Number(n) === chapter.length + 1) chapter.push([])
    else chapter?.at(-1)!.push(l)
  }
  return chapters
    .map((sections, i) => ({ number: i + 1, text: sections.flatMap(joinLines).join('\n\n') }))
    .filter((c) => c.text)
}

/** Every run of more than `max` words the text shares with the source. */
export function sharedRuns(text: string, source: string, max: number): string[] {
  const a = tokenizeWords(text)
  const b = tokenizeWords(source)
  const n = max + 1
  const inSource = new Set(b.map((_, i) => b.slice(i, i + n).join(' ')))
  const runs: string[] = []
  let start = -1
  for (let i = 0; i <= a.length; i++) {
    const hit = i + n <= a.length && inSource.has(a.slice(i, i + n).join(' '))
    if (hit && start === -1) start = i
    else if (!hit && start !== -1) {
      runs.push(a.slice(start, i + n - 1).join(' '))
      start = -1
    }
  }
  return runs
}

/** Longest run of words the text shares with the source. */
export function longestSharedRun(text: string, source: string): { words: number; run: string } {
  const a = tokenizeWords(text)
  const b = tokenizeWords(source)
  const at = new Map<string, number[]>()
  b.forEach((w, i) => {
    const list = at.get(w)
    if (list) list.push(i)
    else at.set(w, [i])
  })
  let best = 0
  let end = 0
  let last = new Map<number, number>()
  a.forEach((w, i) => {
    const now = new Map<number, number>()
    for (const j of at.get(w) ?? []) {
      const n = (last.get(j - 1) ?? 0) + 1
      now.set(j, n)
      if (n > best) {
        best = n
        end = i + 1
      }
    }
    last = now
  })
  return { words: best, run: a.slice(end - best, end).join(' ') }
}

export function tokenizeWords(text: string): string[] {
  return text.toLowerCase().replace(/[’]/g, "'").match(/[\p{L}\p{N}]+(?:'[\p{L}]+)*/gu) ?? []
}

export function splitParagraphs(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^#.*$/gm, '').trim())
    .filter(Boolean)
}

/** Split text into passages of roughly `target` words on paragraph boundaries. */
export function splitPassages(text: string, target = 500): string[] {
  const out: string[] = []
  let buf: string[] = []
  let words = 0
  for (const p of splitParagraphs(text)) {
    buf.push(p)
    words += tokenizeWords(p).length
    if (words >= target) {
      out.push(buf.join('\n\n'))
      buf = []
      words = 0
    }
  }
  if (buf.length) {
    if (out.length && words < target / 3) out[out.length - 1] += '\n\n' + buf.join('\n\n')
    else out.push(buf.join('\n\n'))
  }
  return out
}

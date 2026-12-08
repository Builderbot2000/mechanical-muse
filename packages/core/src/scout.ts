import type { Project } from './project.ts'
import { slug } from './project.ts'
import { findBeat, type Beat } from './outline.ts'
import { extractAnchors, normalizeForMatch, quoteWindow } from './anchors.ts'
import { parseThreads } from './threads.ts'

/**
 * The Scout does retrieval in code, so the planner starts from a focused
 * dossier instead of wandering the archive. Deterministic: same files in, same
 * dossier out. Only scenes BEFORE the target scene in reading order are searched.
 */
export interface RecordFile {
  path: string
  text: string
}

export interface Passage {
  anchor: string
  reason: string
  text: string
}

export interface Dossier {
  sceneId: string
  beat: Beat
  characters: RecordFile[]
  places: RecordFile[]
  threads: { id: string; archived: boolean; text: string }[]
  indexLines: string[]
  passages: Passage[]
  /** Tags the scout could not resolve to a record (planner should check or create). */
  missing: string[]
  droppedForBudget: number
}

function findRecord(project: Project, dir: string, name: string): string | undefined {
  const s = slug(name)
  const exact = `${dir}/${s}.md`
  if (project.exists(exact)) return exact
  // "@Teo" → teo-almeida.md
  return project.list(dir).find((p) => p.slice(dir.length + 1).startsWith(s + '-'))
}

function wordRe(term: string): RegExp {
  const esc = normalizeForMatch(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')
  return new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'iu')
}

export function scout(project: Project, sceneId: string): Dossier {
  const beat = findBeat(project, sceneId)
  if (!beat) throw new Error(`No beat for ${sceneId} in outline/acts/*.md (expected "## chNN" then "### sMM" headings)`)
  const missing: string[] = []
  const cfg = project.config.scout

  const characters: RecordFile[] = []
  for (const c of beat.tags.characters) {
    const p = findRecord(project, 'records/characters', c)
    if (p) characters.push({ path: p, text: project.read(p) })
    else missing.push(`@${c} (no records/characters/${slug(c)}.md)`)
  }
  const places: RecordFile[] = []
  for (const pl of beat.tags.places) {
    const p = findRecord(project, 'records/world', pl)
    if (p) places.push({ path: p, text: project.read(p) })
    else missing.push(`~${pl} (no records/world/${slug(pl)}.md)`)
  }

  const open = parseThreads(project.readOr('records/threads.md')).threads
  const archived = parseThreads(project.readOr('records/threads-archive.md')).threads
  const threads: Dossier['threads'] = []
  for (const id of beat.tags.threads) {
    const t = open.find((x) => x.id === id)
    const a = archived.find((x) => x.id === id)
    if (t) threads.push({ id, archived: false, text: t.raw.trim() })
    else if (a) threads.push({ id, archived: true, text: a.raw.trim() })
    else missing.push(`#${id} (not in threads.md or threads-archive.md)`)
  }

  // Index lines mentioning any tagged entity.
  const searchTerms = [
    ...beat.tags.characters,
    ...beat.tags.characters.map((c) => c.split(' ')[0]),
    ...beat.tags.terms,
    ...beat.tags.places.map((p) => p.replace(/-/g, ' ')),
    ...beat.tags.threads,
  ]
  const termRes = [...new Set(searchTerms)].map(wordRe)
  const indexLines = project
    .readOr('records/index.md')
    .split('\n')
    .filter((l) => l.startsWith('- ') && termRes.some((re) => re.test(normalizeForMatch(l))))

  // Source passages: (1) around quotes cited by matching index lines and threads,
  // (2) most recent mentions of %terms in prior scenes.
  const prior = new Set(project.scenesBefore(sceneId))
  const ranked: { p: Passage; rank: number }[] = []
  const seen = new Set<string>()
  const add = (anchor: string, quote: string | undefined, reason: string, rank: number) => {
    const canonical = project.resolveScene(anchor)
    if (!canonical || !prior.has(canonical)) return
    const key = `${canonical}|${quote ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    const src = project.sceneText(canonical)
    const text = quote ? quoteWindow(src, quote, cfg.windowWords) : undefined
    if (quote && !text) return
    ranked.push({ p: { anchor: quote ? `${anchor} "${quote}"` : anchor, reason, text: text ?? '' }, rank })
  }
  const pos = (id: string) => project.position(id)
  for (const line of indexLines) {
    for (const a of extractAnchors(line)) if (a.quote) add(a.id, a.quote, `index: ${line.slice(2, 80)}`, 2000 + pos(a.id))
  }
  for (const t of threads) {
    for (const a of extractAnchors(t.text)) if (a.quote) add(a.id, a.quote, `thread ${t.id}`, 3000 + pos(a.id))
  }
  const priorList = project.scenesBefore(sceneId)
  for (const term of beat.tags.terms) {
    const re = wordRe(term)
    let hits = 0
    for (let i = priorList.length - 1; i >= 0 && hits < cfg.maxHitsPerTerm; i--) {
      const id = priorList[i]
      const src = normalizeForMatch(project.sceneText(id))
      const m = src.match(re)
      if (!m) continue
      hits++
      // A scene already in the dossier (via index/thread quote) already shows this mention.
      if (ranked.some((r) => r.p.anchor.startsWith(id + ' ') || r.p.anchor === id)) continue
      add(id, m[0], `mention of %${term}`, 1000 + i)
    }
    if (hits === 0) missing.push(`%${term} (no mention in prior scenes)`)
  }

  // Budget: keep highest-ranked passages (threads > index > term mentions, newer first).
  ranked.sort((a, b) => b.rank - a.rank)
  const passages: Passage[] = []
  let used = 0
  let dropped = 0
  for (const { p } of ranked) {
    const t = project.tokens(p.text) + 20
    if (used + t > cfg.maxDossierTokens) {
      dropped++
      continue
    }
    used += t
    passages.push(p)
  }

  return { sceneId, beat, characters, places, threads, indexLines, passages, missing, droppedForBudget: dropped }
}

export function renderDossier(d: Dossier): string {
  const out: string[] = [`# Dossier: ${d.sceneId}`, '', '## Beat', d.beat.text, '']
  if (d.threads.length) {
    out.push('## Threads touched')
    for (const t of d.threads) {
      const text = t.text.replace(/^## /, '### ')
      out.push(t.archived ? `(archived)\n${text}` : text, '')
    }
  }
  if (d.indexLines.length) out.push('## Index pointers', ...d.indexLines, '')
  if (d.passages.length) {
    out.push('## Source passages (verbatim, prior scenes only)')
    for (const p of d.passages) out.push(`### ${p.anchor}`, `_${p.reason}_`, '', p.text, '')
  }
  if (d.missing.length) out.push('## Not found (check, or create the record)', ...d.missing.map((m) => `- ${m}`), '')
  if (d.droppedForBudget) out.push(`_${d.droppedForBudget} lower-ranked passages dropped to fit the dossier budget._`, '')
  return out.join('\n')
}

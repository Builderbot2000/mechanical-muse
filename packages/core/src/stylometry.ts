/**
 * Deterministic stylometry: the measurable half of the voice profile. Used by
 * the voice builder (profile.json), the style critic (metrics report) and the
 * evaluation (Delta-style distance, drift over chapters).
 */

export const FUNCTION_WORDS = (
  'the and to of a i in was he that it his her you with she had as for at but on is not they be ' +
  'him my said all have this so from one me what were there we by up out would if no when or them ' +
  'into could then like an been their do your about down did back over now just only its which ' +
  'who can still before more again even through how than off too because after where away very ' +
  'some never us any while our here why once ever nothing against though until around upon such ' +
  'each much should might must shall yet also both these those whom'
).split(' ')

const CONJUNCTIONS = new Set(['and', 'but', 'or', 'so', 'yet', 'nor', 'for'])
const TAG_VERBS = /\b(said|says|asked|asks|replied|whispered|shouted|murmured|muttered|answered|called|cried|snapped|added|told|began|continued|breathed|hissed|sighed|laughed)\b/gi

export interface Metrics {
  words: number
  sentences: number
  paragraphs: number
  sentenceLength: { mean: number; p10: number; p50: number; p90: number; sd: number }
  paragraphLengthMean: number
  /** Share of words inside quotation marks. */
  dialogueShare: number
  /** Per 1,000 words. */
  per1k: {
    semicolon: number
    colon: number
    emDash: number
    ellipsis: number
    parenthesis: number
    exclamation: number
    question: number
    contraction: number
    lyAdverb: number
  }
  /** Share of sentences opening with a coordinating conjunction. */
  conjunctionOpenShare: number
  /** Share of sentences of ≤ 4 words (fragments, punches). */
  shortSentenceShare: number
  /** Among recognised dialogue-tag verbs, share that are "said/says". */
  saidShare: number | null
  /** Relative frequency (per word) of each function word. */
  functionWords: Record<string, number>
}

export function tokenizeWords(text: string): string[] {
  return (text.toLowerCase().replace(/[’]/g, "'").match(/[\p{L}\p{N}]+(?:'[\p{L}]+)*/gu) ?? [])
}

export function splitParagraphs(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^#.*$/gm, '').trim())
    .filter(Boolean)
}

export function splitSentences(text: string): string[] {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return []
  // Break after . ! ? … (optionally followed by closing quotes) when the next char starts a sentence.
  const parts = flat.split(/(?<=[.!?…]["”’)]?)\s+(?=["“‘(]?[\p{Lu}\p{N}])/u)
  return parts.map((s) => s.trim()).filter((s) => tokenizeWords(s).length > 0)
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
}

function sd(xs: number[]): number {
  if (xs.length < 2) return 0
  const m = mean(xs)
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1))
}

function count(text: string, re: RegExp): number {
  return (text.match(re) ?? []).length
}

export function measure(text: string): Metrics {
  const words = tokenizeWords(text)
  const n = Math.max(words.length, 1)
  const paragraphs = splitParagraphs(text)
  const sentences = paragraphs.flatMap(splitSentences)
  const lens = sentences.map((s) => tokenizeWords(s).length).sort((a, b) => a - b)
  const dialogue = (text.match(/"[^"]*"|“[^”]*”/g) ?? []).join(' ')
  const tagMatches = text.match(TAG_VERBS) ?? []
  const said = tagMatches.filter((t) => /^(said|says)$/i.test(t)).length
  const fw: Record<string, number> = {}
  const counts = new Map<string, number>()
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1)
  for (const f of FUNCTION_WORDS) fw[f] = (counts.get(f) ?? 0) / n
  const per = (c: number) => (c / n) * 1000
  return {
    words: words.length,
    sentences: sentences.length,
    paragraphs: paragraphs.length,
    sentenceLength: { mean: mean(lens), p10: quantile(lens, 0.1), p50: quantile(lens, 0.5), p90: quantile(lens, 0.9), sd: sd(lens) },
    paragraphLengthMean: mean(paragraphs.map((p) => tokenizeWords(p).length)),
    dialogueShare: tokenizeWords(dialogue).length / n,
    per1k: {
      semicolon: per(count(text, /;/g)),
      colon: per(count(text, /:/g)),
      emDash: per(count(text, /—|--/g)),
      ellipsis: per(count(text, /…|\.\.\./g)),
      parenthesis: per(count(text, /\(/g)),
      exclamation: per(count(text, /!/g)),
      question: per(count(text, /\?/g)),
      contraction: per(words.filter((w) => /'(s|t|re|ve|ll|d|m)$/.test(w)).length),
      lyAdverb: per(words.filter((w) => w.length > 4 && w.endsWith('ly')).length),
    },
    conjunctionOpenShare: sentences.length
      ? sentences.filter((s) => CONJUNCTIONS.has(tokenizeWords(s)[0] ?? '')).length / sentences.length
      : 0,
    shortSentenceShare: lens.length ? lens.filter((l) => l <= 4).length / lens.length : 0,
    saidShare: tagMatches.length ? said / tagMatches.length : null,
    functionWords: fw,
  }
}

/** Split a sample into passages of roughly `target` words on paragraph boundaries. */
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

// ---- profile -----------------------------------------------------------------------

export interface Band {
  p10: number
  p50: number
  p90: number
}

export interface VoiceProfile {
  version: 1
  passages: number
  words: number
  /** Scalar metrics as bands across passages (dot paths, e.g. "per1k.emDash"). */
  bands: Record<string, Band>
  /** Function-word mean/sd across passages, for Delta-style distance. */
  functionWords: Record<string, { mean: number; sd: number }>
}

function scalars(m: Metrics): Record<string, number> {
  const out: Record<string, number> = {
    'sentenceLength.mean': m.sentenceLength.mean,
    'sentenceLength.p90': m.sentenceLength.p90,
    'sentenceLength.sd': m.sentenceLength.sd,
    paragraphLengthMean: m.paragraphLengthMean,
    dialogueShare: m.dialogueShare,
    conjunctionOpenShare: m.conjunctionOpenShare,
    shortSentenceShare: m.shortSentenceShare,
  }
  for (const [k, v] of Object.entries(m.per1k)) out[`per1k.${k}`] = v
  if (m.saidShare !== null) out.saidShare = m.saidShare
  return out
}

export function buildProfile(passages: string[]): VoiceProfile {
  const ms = passages.map(measure)
  const keys = new Set(ms.flatMap((m) => Object.keys(scalars(m))))
  const bands: Record<string, Band> = {}
  for (const k of keys) {
    const vals = ms.map((m) => scalars(m)[k]).filter((v) => v !== undefined).sort((a, b) => a - b)
    bands[k] = { p10: quantile(vals, 0.1), p50: quantile(vals, 0.5), p90: quantile(vals, 0.9) }
  }
  const functionWords: VoiceProfile['functionWords'] = {}
  for (const f of FUNCTION_WORDS) {
    const vals = ms.map((m) => m.functionWords[f])
    functionWords[f] = { mean: mean(vals), sd: sd(vals) }
  }
  return { version: 1, passages: ms.length, words: ms.reduce((a, m) => a + m.words, 0), bands, functionWords }
}

/**
 * Delta-style distance of a text from the author's profile: mean absolute
 * z-score of function-word frequencies against the author's passage
 * distribution. Lower is closer. Compare against held-out real passages
 * to know what "close" means for this author.
 */
export function delta(text: string, profile: VoiceProfile, topN = 60): number {
  const m = measure(text)
  const fws = Object.entries(profile.functionWords)
    .filter(([, s]) => s.sd > 0)
    .sort((a, b) => b[1].mean - a[1].mean)
    .slice(0, topN)
  if (!fws.length) return 0
  return mean(fws.map(([f, s]) => Math.abs((m.functionWords[f] - s.mean) / s.sd)))
}

export interface BandCheck {
  metric: string
  value: number
  band: Band
  status: 'low' | 'ok' | 'high'
}

export function compareToProfile(text: string, profile: VoiceProfile): BandCheck[] {
  const s = scalars(measure(text))
  return Object.entries(profile.bands)
    .filter(([k]) => s[k] !== undefined)
    .map(([k, band]) => {
      const value = s[k]
      const status = value < band.p10 ? 'low' : value > band.p90 ? 'high' : 'ok'
      return { metric: k, value, band, status }
    })
}

export function renderBandReport(checks: BandCheck[], deltaValue?: number): string {
  const f = (x: number) => (Math.abs(x) >= 10 ? x.toFixed(1) : x.toFixed(3))
  const lines = ['| metric | draft | author p10–p90 | status |', '|---|---|---|---|']
  for (const c of checks) lines.push(`| ${c.metric} | ${f(c.value)} | ${f(c.band.p10)}–${f(c.band.p90)} | ${c.status === 'ok' ? 'ok' : `**${c.status}**`} |`)
  if (deltaValue !== undefined) lines.push('', `Delta-style distance from author: ${deltaValue.toFixed(2)} (compare with held-out real passages)`)
  return lines.join('\n')
}

// ---- lexicon: log-odds with informative Dirichlet prior (Monroe et al. 2008) -------

export interface LexiconEntry {
  word: string
  z: number
  author: number
  baseline: number
}

/**
 * Words the author uses more (positive z) or less (negative z) than the baseline,
 * e.g. the author's text vs its neutral twins.
 */
export function logOdds(authorText: string, baselineText: string, minCount = 3): LexiconEntry[] {
  const ca = new Map<string, number>()
  const cb = new Map<string, number>()
  for (const w of tokenizeWords(authorText)) ca.set(w, (ca.get(w) ?? 0) + 1)
  for (const w of tokenizeWords(baselineText)) cb.set(w, (cb.get(w) ?? 0) + 1)
  const na = [...ca.values()].reduce((a, b) => a + b, 0)
  const nb = [...cb.values()].reduce((a, b) => a + b, 0)
  const vocab = new Set([...ca.keys(), ...cb.keys()])
  const prior = new Map<string, number>()
  for (const w of vocab) prior.set(w, (ca.get(w) ?? 0) + (cb.get(w) ?? 0))
  const a0 = na + nb
  const out: LexiconEntry[] = []
  for (const w of vocab) {
    const ya = ca.get(w) ?? 0
    const yb = cb.get(w) ?? 0
    if (ya + yb < minCount) continue
    const aw = prior.get(w)!
    const la = Math.log((ya + aw) / (na + a0 - ya - aw))
    const lb = Math.log((yb + aw) / (nb + a0 - yb - aw))
    const variance = 1 / (ya + aw) + 1 / (yb + aw)
    out.push({ word: w, z: (la - lb) / Math.sqrt(variance), author: ya, baseline: yb })
  }
  return out.sort((x, y) => y.z - x.z)
}

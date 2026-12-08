import { buildProfile, compareToProfile, delta, longestSharedRun, splitPassages, tokenizeWords } from '../../core/src/index.ts'

/** Final scoring against the benchmark (GOAL.md). Nothing here reaches a writing agent. */
export interface Verdict {
  /** Which passage the judge thinks is the real author's. */
  author: 'A' | 'B'
  richer?: 'A' | 'B'
  tells: { quote?: string; why?: string }[]
}
export type Judge = (a: string, b: string, reference: string) => Promise<Verdict>

export interface Pair {
  real: string
  other: string
}
export interface PairResult {
  caught: boolean
  otherRicher: boolean
  saidA: boolean
  tells: Verdict['tells']
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const rate = (xs: boolean[]) => mean(xs.map(Number))
const quantile = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) * q)] ?? 0

/** At most n items, spread evenly over a list. */
export function spread<T>(items: T[], n: number): T[] {
  if (items.length <= n) return items
  return Array.from({ length: n }, (_, i) => items[Math.floor(((i + 0.5) * items.length) / n)])
}

/** Replace names, so the judge cannot go by who is in a passage. */
export function maskNames(text: string, names: string[]): string {
  return names.reduce((s, n, i) => s.replace(new RegExp(`(?<!\\p{L})${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\p{L})`, 'gu'), `Name${i + 1}`), text)
}

export function makePairs(reals: string[], others: string[], n: number): Pair[] {
  if (!reals.length || !others.length) throw new Error('Scoring needs real and other passages')
  const r = spread(reals, n)
  const o = spread(others, n)
  return Array.from({ length: n }, (_, i) => ({ real: r[i % r.length], other: o[i % o.length] }))
}

/** Judge every pair twice, once in each order, five at a time. */
export async function judgeBothOrders(judge: Judge, pairs: Pair[], reference: string, names: string[]): Promise<PairResult[]> {
  const mask = (t: string) => maskNames(t, names)
  const jobs = pairs.flatMap((p) => [{ p, realIs: 'A' as const }, { p, realIs: 'B' as const }])
  const one = async ({ p, realIs }: (typeof jobs)[number]): Promise<PairResult> => {
    const [a, b] = realIs === 'A' ? [p.real, p.other] : [p.other, p.real]
    const v = await judge(mask(a), mask(b), mask(reference))
    return { caught: v.author === realIs, otherRicher: v.richer !== undefined && v.richer !== realIs, saidA: v.author === 'A', tells: v.tells }
  }
  const out: PairResult[] = []
  for (let i = 0; i < jobs.length; i += 5) out.push(...(await Promise.all(jobs.slice(i, i + 5).map(one))))
  return out
}

export interface ScoreInput {
  chapter: string
  benchmark: string
  /** The author's other chapters, which the style measurements are taken from. */
  training: string[]
  fatalScenes: string[]
  /** Real benchmark passage against generated. */
  score: PairResult[]
  /** Real against plain prose by the same model. */
  plain: PairResult[]
  /** Real against real. */
  same: PairResult[]
  /** Q-02: whether measured style counts toward passing. Otherwise it is only recorded. */
  countMeasuredStyle: boolean
}

export function scoreChapter(s: ScoreInput) {
  const profile = buildProfile(s.training.flatMap((t) => splitPassages(t)))
  const real = splitPassages(s.benchmark)
  const generated = splitPassages(s.chapter)
  const inRange = (ts: string[]) => mean(ts.map((t) => rate(compareToProfile(t, profile).map((c) => c.status === 'ok'))))
  const deltas = (ts: string[]) => ts.map((t) => delta(t, profile))
  const numbers = {
    words: tokenizeWords(s.chapter).length,
    benchmarkWords: tokenizeWords(s.benchmark).length,
    caughtRate: rate(s.score.map((r) => r.caught)),
    generatedRicherRate: rate(s.score.map((r) => r.otherRicher)),
    calibration: {
      plainCaughtRate: rate(s.plain.map((r) => r.caught)),
      realVsRealRate: rate(s.same.map((r) => r.caught)),
      saidARate: rate([...s.score, ...s.plain, ...s.same].map((r) => r.saidA)),
    },
    delta: { generatedMedian: quantile(deltas(generated), 0.5), realMedian: quantile(deltas(real), 0.5), realP90: quantile(deltas(real), 0.9) },
    metricsInRange: { generated: inRange(generated), real: inRange(real) },
    longestSharedRun: longestSharedRun(s.chapter, [s.benchmark, ...s.training].join('\n\n')),
    fatalScenes: s.fatalScenes,
  }
  const judged = s.score.length > 0 && s.plain.length > 0 && s.same.length > 0
  const styleMeasured = numbers.delta.generatedMedian <= numbers.delta.realP90 && numbers.metricsInRange.generated >= numbers.metricsInRange.real - 0.1
  const checks = {
    judgeTrusted: judged && numbers.calibration.plainCaughtRate >= 0.8 && Math.abs(numbers.calibration.realVsRealRate - 0.5) <= 0.25,
    styleBlind: judged && numbers.caughtRate <= 0.6,
    richness: judged && numbers.generatedRicherRate >= 0.4,
    length: Math.abs(numbers.words / numbers.benchmarkWords - 1) <= 0.15,
    continuity: s.fatalScenes.length === 0,
    originality: numbers.longestSharedRun.words <= 8,
    ...(s.countMeasuredStyle ? { styleMeasured } : {}),
  }
  return { pass: Object.values(checks).every(Boolean), checks, styleMeasured, numbers, tells: s.score.filter((r) => r.caught).map((r) => r.tells) }
}

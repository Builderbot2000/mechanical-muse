import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parse } from 'yaml'
import {
  type Project, MODES, buildProfile, capFor, checkWrite, compareToProfile, delta, findBeat, lintProject, logOdds,
  longestSharedRun, parseBanned, parseBook, parseSnapshot, resource, splitPassages, tokenizeWords,
} from '../../core/src/index.ts'
import { extractJson, runScene, type PipelineHost, type RoleUsage } from './pipeline.ts'

/**
 * One unattended replicate: book + one-line premise in, chapter + score out.
 * Nothing here or in the role prompts may name a book, character or plot; the
 * input file is the only example-specific text any agent receives.
 *
 *   voice   (training chapters) -> voice/*       twin, analyst, composer
 *   canon   (whole book + premise) -> outline, records
 *   scenes  the normal pipeline, with the blind evaluator in its revision loop
 *   score   against the benchmark chapter, which no writing role but canon sees
 */
export interface ExperimentInput {
  /** Full text of the book. */
  source: string
  premise: string
  /** Chapter number the result is scored against. */
  benchmark: number
  sceneWords: number
  voicePassages: number
  /** Blind benchmark pairs; each is judged in both orders. */
  pairs: number
  calibrationPairs: number
  /** Test aid: cap the number of scenes. */
  maxScenes?: number
}

export function loadInput(file: string): ExperimentInput {
  const raw = parse(readFileSync(file, 'utf8')) as Partial<ExperimentInput>
  if (!raw.source || !raw.premise || !raw.benchmark) throw new Error(`${file} needs source, premise and benchmark`)
  const { source, premise, benchmark } = raw
  return { sceneWords: 1200, voicePassages: 12, pairs: 20, calibrationPairs: 8, ...raw, benchmark, premise, source: readFileSync(resolve(dirname(file), source), 'utf8') }
}

/** `=== FILE path` blocks -> files. */
export function parseFiles(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const part of text.split(/^=== FILE +/m).slice(1)) {
    const nl = part.indexOf('\n')
    if (nl > 0) out.set(part.slice(0, nl).replace(/[`=\s]+$/, ''), part.slice(nl + 1).trim() + '\n')
  }
  return out
}

/** At most n items, spread evenly over a list. */
export function spread<T>(items: T[], n: number): T[] {
  if (items.length <= n) return items
  return Array.from({ length: n }, (_, i) => items[Math.floor(((i + 0.5) * items.length) / n)])
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const rate = (xs: boolean[]) => mean(xs.map(Number))
const quantile = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) * q)] ?? 0

interface Verdict {
  author: 'A' | 'B'
  richer?: 'A' | 'B'
  tells: { quote?: string; why?: string }[]
}
interface Pair {
  real: string
  other: string
}

export async function runExperiment(project: Project, input: ExperimentInput, host: PipelineHost, setScene: (id: string | undefined) => void): Promise<void> {
  const usage: Record<string, RoleUsage> = {}
  const runRole: PipelineHost['runRole'] = async (role, prompt) => {
    const res = await host.runRole(role, prompt)
    const u = (usage[role] ??= { calls: 0, input: 0, output: 0, cacheRead: 0, reasoning: 0 })
    if (res.usage) for (const k of Object.keys(u) as (keyof RoleUsage)[]) u[k] += res.usage[k]
    project.write('.longform/usage.json', JSON.stringify(usage, null, 2) + '\n')
    return res
  }
  /** Scene roles get one retry when they do not complete. */
  const sceneHost: PipelineHost = {
    ...host,
    async runRole(role, prompt) {
      const first = await runRole(role, prompt)
      if (first.stopReason === 'completed') return first
      host.log(`${role} stopped (${first.stopReason}); trying once more`)
      if (role === 'updater') project.remove('work/proposed')
      return runRole(role, prompt)
    },
  }
  /** Ask a toolless role; code checks the answer, and the model fixes its own mistakes (3 attempts). */
  const ask = async <T>(role: string, prompt: string, accept: (text: string) => T): Promise<T> => {
    let problem = ''
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await runRole(role, problem ? `${prompt}\n\n<rejected>\nYour last answer was rejected by code. Answer again in full, fixing this:\n${problem}\n</rejected>` : prompt)
      try {
        if (res.stopReason !== 'completed') throw new Error(`the answer did not complete (${res.stopReason}); be briefer`)
        return accept(res.text)
      } catch (e) {
        problem = (e as Error).message
        host.log(`${role} answer rejected: ${problem}`)
      }
    }
    throw new Error(`${role} gave no acceptable answer: ${problem}`)
  }
  const acceptFiles = (allowed: RegExp, required: string[], check: (files: Map<string, string>) => string[]) => (text: string) => {
    const files = parseFiles(text)
    const problems = required.filter((r) => !files.has(r)).map((r) => `missing file ${r}`)
    for (const [path, content] of files) {
      if (!allowed.test(path)) problems.push(`unexpected file ${path}`)
      else problems.push(...checkWrite(project, path, content).filter((i) => i.severity === 'error').map((i) => `${path}: ${i.message}`))
    }
    problems.push(...check(files))
    if (problems.length) throw new Error(problems.join('\n'))
    return files
  }
  const writeAll = (files: Map<string, string>) => files.forEach((content, path) => project.write(path, content))
  const inBatches = async <A, B>(items: A[], f: (a: A, i: number) => Promise<B>) => {
    const out: B[] = []
    for (let i = 0; i < items.length; i += 5) out.push(...(await Promise.all(items.slice(i, i + 5).map((x, j) => f(x, i + j)))))
    return out
  }

  const chapters = parseBook(input.source)
  const benchmark = chapters.find((c) => c.number === input.benchmark)
  if (!benchmark || chapters.length < 2) throw new Error(`Found ${chapters.length} chapter(s); benchmark ${input.benchmark} must be one of at least 2`)
  const train = chapters.filter((c) => c !== benchmark)
  const book = chapters.map((c) => c.text).join('\n\n')

  // ---- voice, from the training chapters
  const profile = buildProfile(train.flatMap((c) => splitPassages(c.text)))
  project.write('voice/profile.json', JSON.stringify(profile, null, 2) + '\n')
  const picked = spread(train.flatMap((c) => splitPassages(c.text, 300)), input.voicePassages)
  const studied = await inBatches(picked, async (original, i) => {
    const twin = await ask('twin', `<passage>\n${original}\n</passage>`, (t) => {
      if (!t.trim()) throw new Error('the answer was empty')
      return t.trim()
    })
    const analysis = await ask('analyst', `<original>\n${original}\n</original>\n\n<neutral-twin>\n${twin}\n</neutral-twin>`, (t) => {
      const a = extractJson(t) as { mode?: string; observations?: unknown[] } | undefined
      if (!Array.isArray(a?.observations)) throw new Error('the answer must be the JSON object')
      return a
    })
    const mode = MODES.find((m) => m === analysis.mode) ?? 'interiority'
    project.write(`voice/exemplars/${mode}/p${String(i + 1).padStart(2, '0')}.md`, original + '\n')
    return { original, twin, observations: { passage: i + 1, mode, observations: analysis.observations } }
  })
  const lexicon = logOdds(studied.map((s) => s.original).join('\n'), studied.map((s) => s.twin).join('\n'))
  const words = (list: typeof lexicon) => list.map((e) => `${e.word} (${e.author} vs ${e.baseline})`).join(', ')
  writeAll(
    await ask(
      'composer',
      [
        `<observations>\n${JSON.stringify(studied.map((s) => s.observations))}\n</observations>`,
        `<profile>\n${JSON.stringify(profile.bands)}\n</profile>`,
        `<lexicon>\nFavoured: ${words(lexicon.slice(0, 25))}\nAvoided: ${words(lexicon.slice(-25))}\n</lexicon>`,
      ].join('\n\n'),
      acceptFiles(/^voice\/(rules|sensibility|banned|techniques\/[a-z-]+)\.md$/, ['voice/rules.md', 'voice/sensibility.md', 'voice/banned.md'], (files) => {
        try {
          parseBanned(files.get('voice/banned.md') ?? '')
          return []
        } catch (e) {
          return [`voice/banned.md: ${(e as Error).message}`]
        }
      }),
    ),
  )

  // ---- canon: the one role that reads the whole book
  const target = tokenizeWords(benchmark.text).length
  const count = Math.min(input.maxScenes ?? Infinity, Math.max(1, Math.round(target / input.sceneWords)))
  const sceneId = (n: number) => `ch01/s${String(n).padStart(2, '0')}`
  const ids = Array.from({ length: count }, (_, i) => sceneId(i + 1))
  writeAll(
    await ask(
      'canon',
      [
        `<book>\n${book}\n</book>`,
        `<formats>\n${resource(project, 'templates/records.md').text}\n</formats>`,
        `<size-limits>\nIn tokens: outline/book.md ${capFor(project, 'outline/book.md')}; outline/acts/act-1.md ${capFor(project, 'outline/acts/act-1.md')}; each character ${capFor(project, 'records/characters/x.md')}; each place ${capFor(project, 'records/world/x.md')}\n</size-limits>`,
        `<task>\nPremise: ${input.premise}\nWrite exactly ${count} scenes, about ${target} words in all.\n</task>`,
      ].join('\n\n'),
      acceptFiles(/^(outline\/book|outline\/acts\/act-1|records\/(characters|world)\/[a-z0-9-]+)\.md$/, ['outline/book.md', 'outline/acts/act-1.md'], (files) => {
        project.write('outline/acts/act-1.md', files.get('outline/acts/act-1.md') ?? '')
        const problems = ids.filter((id) => !findBeat(project, id)).map((id) => `act-1.md has no scene ${id}`)
        if (findBeat(project, sceneId(count + 1))) problems.push(`act-1.md has more than ${count} scenes`)
        return problems
      }),
    ),
  )
  project.write('manuscript/order.md', `# Reading order\n\n${ids.map((id) => `- ${id}`).join('\n')}\n`)

  // ---- blind judge
  const names = [...new Set(project.list('records/characters').flatMap((f) => (parseSnapshot(project.read(f)).heading ?? '').split(/\s+/)))].filter((n) => n.length > 2)
  const mask = (t: string) =>
    names.reduce((s, n, i) => s.replace(new RegExp(`(?<!\\p{L})${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\p{L})`, 'gu'), `Name${i + 1}`), t)
  const judge = async ({ real, other }: Pair, realFirst: boolean, reference: string) => {
    const [a, b] = realFirst ? [real, other] : [other, real]
    const realIs = realFirst ? 'A' : 'B'
    const v = await ask(
      'evaluator',
      `<reference>\n${mask(reference)}\n</reference>\n\n<passage-a>\n${mask(a)}\n</passage-a>\n\n<passage-b>\n${mask(b)}\n</passage-b>`,
      (t): Verdict => {
        const p = extractJson(t) as Verdict | undefined
        if (p?.author !== 'A' && p?.author !== 'B') throw new Error('the answer must be the JSON object, with "author" set to "A" or "B"')
        return { ...p, tells: Array.isArray(p.tells) ? p.tells : [] }
      },
    )
    return { caught: v.author === realIs, otherRicher: v.richer !== undefined && v.richer !== realIs, saidA: v.author === 'A', tells: v.tells }
  }

  // ---- scenes. In the loop the judge compares with training passages; the benchmark is kept for scoring.
  const loopPassages = train.flatMap((c) => splitPassages(c.text, 400))
  let judged = 0
  const evaluate = async (draft: string) => {
    const n = judged++
    const parts = splitPassages(draft, 400)
    const real = loopPassages[(n * 7) % loopPassages.length]
    const v = await judge({ real, other: parts[n % parts.length] ?? draft }, n % 2 === 0, loopPassages[(n * 7 + 3) % loopPassages.length])
    return { caught: v.caught, tells: v.tells.map((t) => `- "${t.quote ?? ''}": ${t.why ?? ''}`).join('\n') }
  }
  const sceneReports: string[] = []
  for (const id of ids) {
    setScene(id)
    try {
      const report = await runScene(project, id, sceneHost, { evaluate })
      sceneReports.push(report)
      project.write(`.longform/log/${id.replace('/', '-')}.txt`, report + '\n')
    } finally {
      setScene(undefined)
    }
    if (!project.exists(`manuscript/${id}.md`)) throw new Error(`${id} was not finished`)
  }
  const chapter = ids.map((id) => project.sceneText(id)).join('\n\n')
  project.write('chapter.md', chapter + '\n')

  // ---- score
  const reals = splitPassages(benchmark.text, 400)
  const pairWith = (others: string[], n: number): Pair[] => {
    const r = spread(reals, n)
    const o = spread(others, n)
    return Array.from({ length: n }, (_, i) => ({ real: r[i % r.length], other: o[i % o.length] }))
  }
  const judgeBothOrders = (pairs: Pair[]) => inBatches(pairs.flatMap((p) => [{ p, first: true }, { p, first: false }]), ({ p, first }) => judge(p, first, loopPassages[1]))
  const score = await judgeBothOrders(pairWith(splitPassages(chapter, 400), input.pairs))
  // Calibration: the judge must catch plain prose by the same model, and must not separate real from real.
  const plain = await judgeBothOrders(pairWith(studied.map((s) => s.twin), input.calibrationPairs))
  const same = await judgeBothOrders(pairWith(loopPassages.slice(2), input.calibrationPairs))

  // 500-word passages, like the profile's.
  const realChunks = splitPassages(benchmark.text)
  const newChunks = splitPassages(chapter)
  const inRange = (t: string) => rate(compareToProfile(t, profile).map((c) => c.status === 'ok'))
  const deltas = (ts: string[]) => ts.map((t) => delta(t, profile))
  const shared = longestSharedRun(chapter, book)
  const length = tokenizeWords(chapter).length
  const numbers = {
    words: length,
    benchmarkWords: target,
    caughtRate: rate(score.map((s) => s.caught)),
    generatedRicherRate: rate(score.map((s) => s.otherRicher)),
    calibration: {
      plainCaughtRate: rate(plain.map((s) => s.caught)),
      realVsRealRate: rate(same.map((s) => s.caught)),
      saidARate: rate([...score, ...plain, ...same].map((s) => s.saidA)),
    },
    delta: { generatedMedian: quantile(deltas(newChunks), 0.5), realMedian: quantile(deltas(realChunks), 0.5), realP90: quantile(deltas(realChunks), 0.9) },
    metricsInRange: { generated: mean(newChunks.map(inRange)), real: mean(realChunks.map(inRange)) },
    longestSharedRun: shared,
    scenesWithFatalIssues: ids.filter((_, i) => sceneReports[i].includes('fatal continuity issue(s) remain')),
    lintErrors: lintProject(project).filter((i) => i.severity === 'error').length,
  }
  const checks = {
    evaluatorTrusted: numbers.calibration.plainCaughtRate >= 0.8 && Math.abs(numbers.calibration.realVsRealRate - 0.5) <= 0.25,
    styleBlind: numbers.caughtRate <= 0.6,
    styleMeasured: numbers.delta.generatedMedian <= numbers.delta.realP90 && numbers.metricsInRange.generated >= numbers.metricsInRange.real - 0.1,
    richness: numbers.generatedRicherRate >= 0.4,
    length: Math.abs(length / target - 1) <= 0.15,
    continuity: numbers.scenesWithFatalIssues.length === 0,
    originality: shared.words <= 8,
  }
  const tells = score.filter((s) => s.caught).map((s) => s.tells)
  project.write('result.json', JSON.stringify({ pass: Object.values(checks).every(Boolean), checks, ...numbers, usage, tells }, null, 2) + '\n')
  host.log(`RESULT ${JSON.stringify(checks)}`)
}

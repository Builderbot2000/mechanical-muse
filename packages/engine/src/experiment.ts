import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { parse, stringify } from 'yaml'
import { Project, REPO_ROOT, TEMPLATE_DIR, parseBook, splitPassages, tokenizeWords } from '../../core/src/index.ts'
import type { DeepSeekClient } from './client.ts'
import type { ModelSettings } from './direct.ts'
import { deepSeekJudge, plainProse, properNames } from './judge.ts'
import { type Usage, LimitError, addUsage, noUsage } from './limits.ts'
import { runScene } from './pipeline.ts'
import { addPassages, runPractice } from './practice.ts'
import { type Pair, type PairResult, judgeBothOrders, makePairs, scoreChapter, spread } from './score.ts'
import { sceneIds, setUpStory } from './setup.ts'

/**
 * One unattended replicate (GOAL.md): a book and a one-line premise in, a chapter
 * and its score out. Nothing here may be specific to a book.
 *
 *   calibrate  can the judge tell the author from plain prose? Once per experiment
 *   setup      whole book + premise → outline and records
 *   practice   every chapter but the benchmark → style guide
 *   scenes     the normal scene loop
 *   score      the blind judge, against the benchmark
 */
export const EXPERIMENT_STAGES = ['calibrate', 'setup', 'practice', 'scenes', 'score'] as const
export type ExperimentStage = (typeof EXPERIMENT_STAGES)[number]

const DEFAULTS = { sceneWords: 1200, pairs: 20, calibrationPairs: 8, maxCalls: 600, minutes: 240, countMeasuredStyle: false, levers: {} as Record<string, unknown> }

export interface ExperimentInput {
  /** Full text of the book. */
  book: string
  premise: string
  /** The chapter the result is scored against. Only story setup and the judge see it. */
  benchmark: number
  sceneWords: number
  /** Benchmark pairs; each is judged in both orders. */
  pairs: number
  calibrationPairs: number
  /** Hard limits on one replicate, resumed runs included in the calls. */
  maxCalls: number
  minutes: number
  countMeasuredStyle: boolean
  /** Settings for the replicate's project. */
  levers: Record<string, unknown>
}

export function loadInput(file: string): ExperimentInput {
  const raw = parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  const { source, premise, benchmark, ...rest } = raw
  if (typeof source !== 'string' || typeof premise !== 'string' || typeof benchmark !== 'number') throw new Error(`${file} needs source, premise and benchmark`)
  const unknown = Object.keys(rest).find((k) => !Object.hasOwn(DEFAULTS, k))
  if (unknown) throw new Error(`${file}: there is no setting "${unknown}"`)
  return { ...DEFAULTS, ...rest, premise, benchmark, book: readFileSync(resolve(dirname(file), source), 'utf8') }
}

/** Identifies the exact harness and input. Replicates of one experiment must share it. */
export function fingerprint(input: ExperimentInput): string {
  const hash = createHash('sha256')
  const add = (path: string) => {
    if (statSync(path).isDirectory()) for (const f of readdirSync(path).sort()) add(join(path, f))
    else hash.update(relative(REPO_ROOT, path).replace(/\\/g, '/') + '\0' + readFileSync(path, 'utf8').replace(/\r\n/g, '\n') + '\0')
  }
  for (const p of ['packages/core/src', 'packages/engine/src', 'prompts', 'cards', 'templates', 'package-lock.json']) add(join(REPO_ROOT, p))
  return hash.update(JSON.stringify(input)).digest('hex').slice(0, 16)
}

interface State {
  usage: Usage
  done: ExperimentStage[]
  /** Fatal continuity issues left in each finished scene. */
  scenes: Record<string, number>
}

function readJson<T>(path: string): T | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : undefined
}
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')

/** Usage so far of a replicate that may be resumed. */
export function usedSoFar(dir: string): Usage {
  return readJson<State>(join(dir, 'state.json'))?.usage ?? noUsage()
}

export interface ExperimentHost {
  client: DeepSeekClient
  log(line: string): void
}

/** Run a replicate, or continue one that was stopped. `dir` is <experiment>/<replicate>; the writing agents see only dir/project. */
export async function runReplicate(dir: string, input: ExperimentInput, host: ExperimentHost, stopAfter?: ExperimentStage): Promise<string> {
  const chapters = parseBook(input.book)
  const benchmark = chapters.find((c) => c.number === input.benchmark)
  const training = chapters.filter((c) => c !== benchmark)
  if (!benchmark || !training.length) throw new Error(`Found ${chapters.length} chapter(s); benchmark ${input.benchmark} must be one of at least 2`)

  mkdirSync(dir, { recursive: true })
  const experiment = dirname(dir)
  const print = fingerprint(input)
  const printFile = join(experiment, 'fingerprint.json')
  const known = readJson<string>(printFile)
  if (known !== undefined && known !== print) throw new Error(`The harness or input has changed since this experiment began (${known} → ${print}). Start a new one with another name`)
  if (known === undefined) writeJson(printFile, print)

  const stateFile = join(dir, 'state.json')
  const state = readJson<State>(stateFile) ?? { usage: noUsage(), done: [], scenes: {} }
  const before = { ...state.usage }
  const save = () => {
    state.usage = { ...before }
    addUsage(state.usage, host.client.limiter.total)
    writeJson(stateFile, state)
  }

  const target = tokenizeWords(benchmark.text).length
  const ids = sceneIds(Math.max(1, Math.round(target / input.sceneWords)))
  const root = join(dir, 'project')
  if (!existsSync(root)) {
    cpSync(TEMPLATE_DIR, root, { recursive: true })
    const levers = { ...input.levers, approvals: { brief: false, scene: false, records: false }, targetWords: Math.round(target / ids.length) }
    writeFileSync(join(root, 'project.yml'), stringify({ title: 'Replicate', preset: 'default', levers }))
    addPassages(new Project(root), training)
  }
  const project = new Project(root)
  const { evaluator, writer } = project.config.agents
  const careful: ModelSettings = { model: evaluator.model, effort: 'high', maxTokens: project.config.limits.maxOutput }
  const asWriter: ModelSettings = { model: writer.model, effort: writer.effort, maxTokens: writer.maxOutput }
  const judge = deepSeekJudge(host.client, careful)
  // Scoring passages. The first training passage is the judge's example of the author.
  const [reference, ...others] = training.flatMap((c) => splitPassages(c.text, 400))
  const real = splitPassages(benchmark.text, 400)
  const names = properNames(input.book)
  const judgePairs = (pairs: Pair[]) => judgeBothOrders(judge, pairs, reference, names)
  const calibrationFile = join(experiment, 'calibration.json')
  type Calibration = { plain: PairResult[]; same: PairResult[] }

  const stages: Record<ExperimentStage, () => Promise<void>> = {
    async calibrate() {
      if (existsSync(calibrationFile)) return
      const n = input.calibrationPairs
      const plain = await Promise.all(spread(others, n).map((p) => plainProse(host.client, asWriter, p, tokenizeWords(p).length)))
      writeJson(calibrationFile, { plain: await judgePairs(makePairs(real, plain, n)), same: await judgePairs(makePairs(real, others, n)) })
    },
    async setup() {
      await setUpStory(project, host.client, careful, { book: chapters.map((c) => c.text).join('\n\n'), premise: input.premise, scenes: ids.length, words: target })
    },
    async practice() {
      await runPractice(project, { ...host, approve: unattended })
    },
    async scenes() {
      for (const id of ids) {
        if (id in state.scenes) continue
        for (let attempt = 1; ; attempt++) {
          try {
            state.scenes[id] = (await runScene(project, id, { ...host, approve: unattended })).fatal
            break
          } catch (e) {
            if (e instanceof LimitError || attempt === 2) throw e
            host.log(`${id} failed (${(e as Error).message}); trying once more`)
          }
        }
        save()
      }
    },
    async score() {
      const chapter = ids.map((id) => project.sceneText(id)).join('\n\n')
      writeFileSync(join(dir, 'chapter.md'), chapter + '\n')
      const calibration = readJson<Calibration>(calibrationFile)!
      const result = scoreChapter({
        chapter,
        benchmark: benchmark.text,
        training: training.map((c) => c.text),
        fatalScenes: ids.filter((id) => state.scenes[id]),
        score: await judgePairs(makePairs(real, splitPassages(chapter, 400), input.pairs)),
        ...calibration,
        countMeasuredStyle: input.countMeasuredStyle,
      })
      writeJson(join(dir, 'result.json'), { fingerprint: print, ...result })
    },
  }
  try {
    for (const stage of EXPERIMENT_STAGES) {
      if (!state.done.includes(stage)) {
        host.log(`Stage: ${stage}`)
        await stages[stage]()
        state.done.push(stage)
        save()
      }
      if (stage === stopAfter) break
    }
  } finally {
    save()
  }
  return report(dir)
}

const rate = (xs: boolean[]) => `${xs.filter(Boolean).length} of ${xs.length}`

/** What is known so far, in plain words. */
export function report(dir: string): string {
  const state = readJson<State>(join(dir, 'state.json'))
  const calibration = readJson<{ plain: PairResult[]; same: PairResult[] }>(join(dirname(dir), 'calibration.json'))
  const result = readJson<{ pass: boolean; checks: Record<string, boolean> }>(join(dir, 'result.json'))
  return [
    `Stages done: ${state?.done.join(', ') || 'none'}; scenes written: ${Object.keys(state?.scenes ?? {}).length}`,
    ...(state ? [`Usage: ${JSON.stringify(state.usage)}`] : []),
    ...(calibration ? [`Judge: told the author from plain prose ${rate(calibration.plain.map((r) => r.caught))} times; with both real, picked the benchmark ${rate(calibration.same.map((r) => r.caught))} times`] : []),
    ...(result ? [`${result.pass ? 'PASS' : 'FAIL'}: ${Object.entries(result.checks).map(([k, v]) => `${k} ${v ? 'ok' : 'FAILED'}`).join(', ')}`] : []),
  ].join('\n')
}

async function unattended(): Promise<boolean> {
  throw new Error('There is nobody to ask in an unattended run')
}

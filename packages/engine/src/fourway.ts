import { randomInt } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ContextSet } from './profiles.ts'
import type { ScenePrompt, Trainer } from './training.ts'

/** SPEC §5, the four-way test: the same new scenes, written four ways, read blind by the user. */
export const VERSIONS = ['rules', 'pairs', 'excerpts', 'passages'] as const
export type Version = (typeof VERSIONS)[number]

export const VERSION_MEANING: Record<Version, string> = {
  rules: 'Rules only. If it wins: distillation works; keep the reference hidden',
  pairs: 'Rules + before/after pairs. If it wins: examples help, but need not be the author\'s',
  excerpts: 'Rules + short real excerpts. If it wins: some of the style cannot be put into rules',
  passages: 'Full real passages, no rules. If it wins: training is not earning its cost',
}

export interface FourWayRun {
  n: number
  prompts: { id: string; text: string }[]
  /** Per scene: letter → version. Hidden from the user until every scene is picked. */
  key: Record<string, Record<string, Version>>
  picks: Record<string, string>
  at: string
}

const LETTERS = ['A', 'B', 'C', 'D']
const pad = (n: number) => String(n).padStart(2, '0')

/** The context set as each version gives it to the writer. */
export function versionContext(ctx: ContextSet, v: Version): ContextSet {
  const noExamples = ctx.items.map((i) => ({ ...i, examples: [] }))
  const s = (referenceForWriter: ContextSet['settings']['referenceForWriter']) => ({ ...ctx.settings, referenceForWriter })
  if (v === 'rules') return { ...ctx, settings: s('none'), items: noExamples }
  if (v === 'pairs') return { ...ctx, settings: s('none') }
  if (v === 'excerpts') return { ...ctx, settings: s('excerpts'), items: noExamples }
  return { ...ctx, settings: s('passages'), items: ctx.items.filter((i) => i.fixed) }
}

export class FourWayTest {
  readonly trainer: Trainer
  readonly dir: string

  constructor(trainer: Trainer) {
    this.trainer = trainer
    this.dir = join(trainer.dir, 'fourway')
  }

  runs(): FourWayRun[] {
    if (!existsSync(this.dir)) return []
    return readdirSync(this.dir).filter((d) => /^\d+$/.test(d)).sort().map((d) => this.run(Number(d)))
  }

  run(n: number): FourWayRun {
    const p = join(this.dir, pad(n), 'run.json')
    if (!existsSync(p)) throw new Error(`There is no four-way run ${n}`)
    return JSON.parse(readFileSync(p, 'utf8')) as FourWayRun
  }

  #save(r: FourWayRun): void {
    mkdirSync(join(this.dir, pad(r.n)), { recursive: true })
    writeFileSync(join(this.dir, pad(r.n), 'run.json'), JSON.stringify(r, null, 2) + '\n')
  }

  draft(n: number, scene: string, letter: string): string {
    const v = this.run(n).key[scene]?.[letter]
    if (!v) throw new Error(`No draft ${letter} for ${scene}`)
    return readFileSync(join(this.dir, pad(n), `${scene}.${v}.md`), 'utf8').trim()
  }

  /** New scenes (not the held-back ones, which must stay a fair test), each drafted four ways. */
  async start(scenes = 4): Promise<FourWayRun> {
    const t = this.trainer
    const ctx = t.context()
    const n = this.runs().length + 1
    const asked = await t.askScenePrompts(new Map([[ctx.settings.variation, scenes]]), t.session().prompts.map((p) => p.text), `four-way ${n} · prompts`)
    const prompts = asked.slice(0, scenes).map((x, i) => ({ id: `f${pad(i + 1)}`, text: x.prompt.trim() }))
    const run: FourWayRun = { n, prompts, key: {}, picks: {}, at: new Date().toISOString() }
    this.#save(run)
    for (const p of prompts) {
      const prompt: ScenePrompt = { id: p.id, variation: ctx.settings.variation, text: p.text, heldBack: false }
      for (const v of VERSIONS) {
        const text = await t.draftScene(versionContext(ctx, v), prompt, `four-way ${n} · ${p.id} · ${v}`, n)
        writeFileSync(join(this.dir, pad(n), `${p.id}.${v}.md`), text + '\n')
      }
      const order = [...VERSIONS]
      for (let i = order.length - 1; i > 0; i--) {
        const j = randomInt(i + 1)
        ;[order[i], order[j]] = [order[j], order[i]]
      }
      run.key[p.id] = Object.fromEntries(order.map((v, i) => [LETTERS[i], v]))
      this.#save(run)
    }
    return run
  }

  pick(n: number, scene: string, letter: string): FourWayRun {
    const r = this.run(n)
    if (!r.key[scene]?.[letter]) throw new Error(`No draft ${letter} for ${scene}`)
    r.picks[scene] = letter
    this.#save(r)
    return r
  }

  /** Revealed only once every scene has been picked. */
  results(n: number): { done: boolean; tally?: Record<Version, number> } {
    const r = this.run(n)
    if (!r.prompts.every((p) => r.picks[p.id])) return { done: false }
    const tally = Object.fromEntries(VERSIONS.map((v) => [v, 0])) as Record<Version, number>
    for (const p of r.prompts) tally[r.key[p.id][r.picks[p.id]]]++
    return { done: true, tally }
  }
}

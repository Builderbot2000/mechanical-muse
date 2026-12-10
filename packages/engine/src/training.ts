import { randomInt } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findQuote, sharedRuns } from '../../core/src/index.ts'
import { type Library, type Reference, fullText, referencePassages, spread } from './library.ts'
import type { Input, Order } from './packet.ts'
import { type ContextSet, type Edit, ITEM_NAME, type Item, describeEdit, parseItem, toRaw } from './profiles.ts'
import { AnswerError, type Host, ask, extractJson, nonEmpty } from './run.ts'
import { VARIATIONS, type Variation } from './settings.ts'

export interface ScenePrompt {
  id: string
  variation: Variation
  text: string
  /** Never used for edits; only to tell when training can end (SPEC §5). */
  heldBack: boolean
}

export interface Comment {
  scene: string
  /** Highlighted text, word for word from the draft. Empty: about the whole draft. */
  quote: string
  text: string
}

export interface Round {
  n: number
  mode: 'steered' | 'automatic'
  /** `edit`: try the evaluator's edits. `prune`: try the profile without one item. */
  kind: 'edit' | 'prune'
  state: 'review' | 'question' | 'proposed' | 'compare' | 'done'
  scenes: string[]
  comments: Comment[]
  question?: string
  answers: string[]
  faults: { what: string; scenes: string[]; quote?: string }[]
  /** What the evaluator proposed. */
  proposals: Edit[]
  /** What was tried: the proposals as approved, perhaps changed by the user. */
  tried: Edit[]
  /** Agreeing on terms: what each new rule made the writer do. */
  terms: { name: string; description: string; matched: boolean; reworded?: string }[]
  /** Which version is shown as A, per scene. Hidden from the user until the round is decided. */
  shownFirst: Record<string, 'before' | 'after'>
  /** The user's blind choices. */
  picks: Record<string, 'A' | 'B'>
  /** The comparer's choices in both orders. */
  votes: Record<string, { first: 'A' | 'B'; second: 'A' | 'B'; winner: 'before' | 'after' | 'split' }>
  result?: 'kept' | 'dropped'
  why?: string
  at: string
}

export interface HeldBackRun {
  afterRound: number
  results: { id: string; pass: boolean; why: string }[]
  passed: boolean
  at: string
}

export interface GlossaryEntry {
  name: string
  wording: string
  effect: string
  worked: boolean
  at: string
}

export interface Session {
  prompts: ScenePrompt[]
  rounds: number
  heldBack: HeldBackRun[]
}

const pad = (n: number) => String(n).padStart(2, '0')
const shuffle = <T>(list: T[]): T[] => {
  const a = [...list]
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/**
 * Training for one profile (SPEC §5). Everything lives in <profile>/training/: the
 * scene prompts, every round with every draft, held-back runs, the glossary, and
 * the log of every packet. Nothing is overwritten, so no good version is lost.
 */
export class Trainer {
  readonly lib: Library
  readonly ref: string
  readonly host: Host
  readonly dir: string
  /** Set by the app to stop an automatic run after the step in progress. */
  stopRequested = false

  constructor(lib: Library, ref: string, host: Host) {
    this.lib = lib
    this.ref = ref
    this.host = host
    this.dir = join(lib.profileDir(ref), 'training')
    lib.loadProfile(ref)
  }

  // ---- files ------------------------------------------------------------------------

  #read<T>(rel: string, fallback: T): T {
    const p = join(this.dir, rel)
    return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as T) : fallback
  }

  #put(rel: string, value: unknown): void {
    const p = join(this.dir, rel)
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  }

  session(): Session {
    return this.#read<Session>('session.json', { prompts: [], rounds: 0, heldBack: [] })
  }

  #saveSession(s: Session): void {
    this.#put('session.json', s)
  }

  round(n: number): Round {
    const r = this.#read<Round | undefined>(`rounds/${pad(n)}/round.json`, undefined)
    if (!r) throw new Error(`There is no round ${n}`)
    return r
  }

  #saveRound(r: Round): void {
    this.#put(`rounds/${pad(r.n)}/round.json`, r)
  }

  rounds(): Round[] {
    const dir = join(this.dir, 'rounds')
    if (!existsSync(dir)) return []
    return readdirSync(dir).filter((d) => /^\d+$/.test(d)).sort().map((d) => this.round(Number(d)))
  }

  draft(n: number, scene: string, which: 'before' | 'after'): string {
    const p = join(this.dir, 'rounds', pad(n), `${scene}.${which}.md`)
    return existsSync(p) ? readFileSync(p, 'utf8').trim() : ''
  }

  glossary(): GlossaryEntry[] {
    return this.#read<GlossaryEntry[]>('glossary.json', [])
  }

  get logDir(): string {
    return this.dir
  }

  // ---- context ----------------------------------------------------------------------

  context(overlay: Edit[] = []): ContextSet {
    return this.lib.resolve(this.ref, overlay)
  }

  reference(ctx = this.context()): Reference | undefined {
    return ctx.reference && this.lib.hasReference(ctx.reference) ? this.lib.reference(ctx.reference) : undefined
  }

  /** Passages for agents that read the reference: varied, from across the training chapters. */
  #readerInputs(ctx: ContextSet, turn: number, count = ctx.settings.training.readerPassages): Input[] {
    const ref = this.reference(ctx)
    if (!ref) return []
    return spread(referencePassages(ref), count, turn).map((text, i) => ({ name: 'reference', source: `${ref.name} ${ref.kind === 'guideline' ? 'guideline' : `passage ${i + 1}`}`, text }))
  }

  prompt(id: string): ScenePrompt {
    const p = this.session().prompts.find((x) => x.id === id)
    if (!p) throw new Error(`There is no scene prompt ${id}`)
    return p
  }

  // ---- scene prompts ----------------------------------------------------------------

  /** The user writes a prompt; needed when there is no reference or guideline. */
  addPrompt(text: string, o: { heldBack?: boolean; variation?: Variation } = {}): ScenePrompt {
    const s = this.session()
    const ctx = this.context()
    const p: ScenePrompt = { id: `p${pad(s.prompts.length + 1)}`, variation: o.variation ?? ctx.settings.variation, text: nonEmptyText(text), heldBack: o.heldBack ?? false }
    s.prompts.push(p)
    this.#saveSession(s)
    return p
  }

  /**
   * The scene-setter makes new scenes to practice on, never recreations: practice
   * prompts at the profile's variation, and held-back prompts at every level.
   */
  async makePrompts(): Promise<ScenePrompt[]> {
    const ctx = this.context()
    const t = ctx.settings.training
    const s = this.session()
    const want = new Map<Variation, { practice: number; heldBack: number }>(VARIATIONS.map((v) => [v, { practice: 0, heldBack: 0 }]))
    const practiceHave = s.prompts.filter((p) => !p.heldBack).length
    want.get(ctx.settings.variation)!.practice = Math.max(0, t.prompts - practiceHave)
    const heldHave = s.prompts.filter((p) => p.heldBack).length
    for (let i = heldHave; i < t.heldBack; i++) want.get(VARIATIONS[Math.min(i, VARIATIONS.length - 1)])!.heldBack++
    const total = [...want.values()].reduce((n, w) => n + w.practice + w.heldBack, 0)
    if (!total) return []
    const scenes = await this.askScenePrompts(new Map([...want].map(([v, w]) => [v, w.practice + w.heldBack])), s.prompts.map((p) => p.text), 'scene prompts')
    const added: ScenePrompt[] = []
    for (const lvl of VARIATIONS) {
      const list = scenes.filter((x) => x.variation === lvl)
      const w = want.get(lvl)!
      list.slice(0, w.practice + w.heldBack).forEach((x, i) => {
        added.push({ id: `p${pad(s.prompts.length + added.length + 1)}`, variation: lvl, text: x.prompt.trim(), heldBack: i >= w.practice })
      })
    }
    s.prompts.push(...added)
    this.#saveSession(s)
    return added
  }

  /** Ask the scene-setter for new prompts: `counts` per variation level. Code checks their number and that nothing is copied. */
  async askScenePrompts(counts: Map<Variation, number>, avoid: string[], label: string): Promise<{ variation: Variation; prompt: string }[]> {
    const ctx = this.context()
    const ref = this.reference(ctx)
    if (!ref) throw new Error(`Profile ${this.ref} has no reference or guideline, so scene prompts must be written by hand`)
    const total = [...counts.values()].reduce((a, b) => a + b, 0)
    return ask(
      this.host,
      {
        agent: 'scene-setter',
        label,
        task: `Write ${total} new scene prompts. How many at each variation level: ${VARIATIONS.map((v) => `${v}: ${counts.get(v) ?? 0}`).join(', ')}.\nReturn only JSON: {"scenes": [{"variation": "far", "prompt": "..."}]}`,
        settings: ctx.settings,
        items: ctx.items,
        inputs: [...this.#readerInputs(ctx, 0, ctx.settings.training.readerPassages * 2), ...(avoid.length ? [{ name: 'avoid', source: 'prompts so far', text: avoid.map((p) => `- ${p}`).join('\n') }] : [])],
      },
      { logDir: this.logDir },
      (res) => {
        const v = extractJson(res.text) as { scenes?: { variation?: unknown; prompt?: unknown }[] } | undefined
        if (!Array.isArray(v?.scenes)) throw new AnswerError('the answer must be the JSON object with a "scenes" list')
        const got = v.scenes.filter((x) => VARIATIONS.includes(x?.variation as Variation) && typeof x.prompt === 'string' && x.prompt.trim()) as { variation: Variation; prompt: string }[]
        for (const lvl of VARIATIONS) {
          const n = counts.get(lvl) ?? 0
          if (got.filter((x) => x.variation === lvl).length < n) throw new AnswerError(`it needs ${n} prompt(s) at "${lvl}"`)
        }
        const copied = got.flatMap((x) => sharedRuns(x.prompt, fullText(ref), ctx.settings.maxSharedRun))
        if (copied.length) throw new AnswerError(`the prompts copy the reference's wording; say these another way: ${copied.map((c) => `"${c}"`).join('; ')}`)
        return got
      },
    )
  }

  // ---- writing ----------------------------------------------------------------------

  #writerOrder(ctx: ContextSet, prompt: ScenePrompt, label: string, turn: number, notes?: string): Order {
    const ref = this.reference(ctx)
    const passages = ctx.settings.referenceForWriter === 'passages' && ref ? spread(referencePassages(ref), ctx.settings.training.writerPassages, turn) : []
    return {
      agent: 'writer',
      label,
      task: `Write this scene, about ${ctx.settings.training.sceneWords} words. Output only the scene's prose.`,
      settings: ctx.settings,
      items: ctx.items,
      referenceText: ref ? fullText(ref) : undefined,
      inputs: [
        ...passages.map((text, i) => ({ name: 'reference', source: `${ref!.name} passage ${i + 1}`, text })),
        { name: 'scene', source: `scene prompt ${prompt.id}`, text: prompt.text },
        ...(notes ? [{ name: 'notes', source: 'evaluator notes for this draft', text: notes }] : []),
      ],
    }
  }

  /** One draft of one scene prompt with the given context set. */
  async draftScene(ctx: ContextSet, prompt: ScenePrompt, label: string, turn: number, notes?: string): Promise<string> {
    return ask(this.host, this.#writerOrder(ctx, prompt, label, turn, notes), { logDir: this.logDir }, (r) => nonEmpty(r.text))
  }

  /** Before/after pairs the writer borrowed from (SPEC §5): the names of items whose examples it copied. */
  #borrowed(ctx: ContextSet, drafts: string[]): string[] {
    const max = ctx.settings.maxSharedRun
    return ctx.items.filter((i) => i.examples.some((e) => drafts.some((d) => sharedRuns(d, e.after, max).length || sharedRuns(d, e.before, max).length))).map((i) => i.name)
  }

  // ---- rounds -----------------------------------------------------------------------

  /** Practice prompts for round n: they rotate, so every prompt gets used. */
  #scenesFor(n: number): string[] {
    const ctx = this.context()
    const practice = this.session().prompts.filter((p) => !p.heldBack)
    const k = Math.min(ctx.settings.training.scenes, practice.length)
    if (!k) throw new Error('There are no practice prompts yet')
    return Array.from({ length: k }, (_, i) => practice[((n - 1) * k + i) % practice.length].id)
  }

  /** Step 1: the writer drafts the round's scenes with the current context set. */
  async startRound(mode: Round['mode'], kind: Round['kind'] = 'edit', pruneItem?: string): Promise<Round> {
    const open = this.rounds().find((r) => r.state !== 'done')
    if (open) throw new Error(`Round ${open.n} is not finished`)
    const s = this.session()
    const n = s.rounds + 1
    const r: Round = { n, mode, kind, state: 'review', scenes: this.#scenesFor(n), comments: [], answers: [], faults: [], proposals: [], tried: [], terms: [], shownFirst: {}, picks: {}, votes: {}, at: new Date().toISOString() }
    s.rounds = n
    this.#saveSession(s)
    this.#saveRound(r)
    const ctx = this.context()
    for (const id of r.scenes) this.#saveDraft(r, id, 'before', await this.draftScene(ctx, this.prompt(id), `round ${n} · ${id} · before`, n))
    this.#dropBorrowedExamples(ctx, r.scenes.map((id) => this.draft(n, id, 'before')))
    if (kind === 'prune') {
      if (!pruneItem) throw new Error('A prune round needs an item')
      const own = this.lib.loadProfile(this.ref).items[pruneItem]
      r.tried = [{ op: own && !('off' in own) ? 'remove' : 'off', name: pruneItem, why: 'Is the writing worse without it?' }]
      r.state = 'proposed'
      this.#saveRound(r)
      return this.redraft(n)
    }
    return r
  }

  #saveDraft(r: Round, scene: string, which: 'before' | 'after', text: string): void {
    this.#put(`rounds/${pad(r.n)}/${scene}.${which}.md`, text + '\n')
  }

  #dropBorrowedExamples(ctx: ContextSet, drafts: string[]): void {
    const own = this.lib.loadProfile(this.ref).items
    for (const name of this.#borrowed(ctx, drafts)) {
      const e = own[name]
      if (!e || 'off' in e) continue
      this.lib.editProfile(this.ref, [{ op: 'set', name, item: { ...e, examples: [] } }], `removed the examples of ${name}: the writer borrowed from them`)
      this.host.log(`Removed the examples of ${name}: the writer borrowed their wording`)
    }
  }

  /** Steered: the user highlights text in a draft and says what is wrong. */
  comment(n: number, c: Comment): Round {
    const r = this.round(n)
    if (r.state !== 'review') throw new Error(`Round ${n} is not taking comments`)
    if (!r.scenes.includes(c.scene)) throw new Error(`Scene ${c.scene} is not in round ${n}`)
    if (c.quote && findQuote(this.draft(n, c.scene, 'before'), c.quote).match === 'missing') throw new Error('The highlighted text is not in the draft')
    r.comments.push({ scene: c.scene, quote: c.quote.trim(), text: nonEmptyText(c.text) })
    this.#saveRound(r)
    return r
  }

  removeComment(n: number, index: number): Round {
    const r = this.round(n)
    if (r.state !== 'review') throw new Error(`Round ${n} is not taking comments`)
    r.comments.splice(index, 1)
    this.#saveRound(r)
    return r
  }

  #renderContextSet(ctx: ContextSet): string {
    const own = ctx.items.filter((i) => !i.fixed)
    const lines = own.map((i) => {
      const from = i.from === this.ref ? 'this profile' : `inherited from ${i.from}`
      const extra = [i.nearTask ? 'sits next to the task' : '', i.required ? 'required' : '', i.priority ? `priority ${i.priority}` : ''].filter(Boolean).join(', ')
      return [`## ${i.name} (${from}${extra ? `; ${extra}` : ''})`, i.text, ...(i.excerpt ? [`excerpt: ${i.excerpt}`] : []), ...i.examples.map((e) => `example before: ${e.before}\nexample after: ${e.after}`)].join('\n')
    })
    return [
      `The writer sees the reference: ${ctx.settings.referenceForWriter}.`,
      own.length ? lines.join('\n\n') : '(no rules yet: the writer is using its own habits)',
      ...(ctx.off.length ? [`Switched off: ${ctx.off.map((o) => `${o.name} (by ${o.by})`).join(', ')}`] : []),
    ].join('\n\n')
  }

  #history(): string {
    const lines: string[] = []
    for (const r of this.rounds().filter((x) => x.state === 'done').slice(-8)) {
      lines.push(`Round ${r.n}${r.kind === 'prune' ? ' (removal test)' : ''}: tried ${r.tried.map(describeEdit).join('; ') || 'nothing'} → ${r.result}${r.why ? ` (${r.why})` : ''}`)
    }
    // Held-back scenes stay a fair test: only whether they passed.
    for (const h of this.session().heldBack.slice(-4)) lines.push(`Held-back check after round ${h.afterRound}: ${h.passed ? 'passed' : 'failed'}`)
    return lines.join('\n')
  }

  #glossaryText(): string {
    return this.glossary().map((g) => `- ${g.name}: "${g.wording}" → ${g.worked ? 'made the writer' : 'did NOT work; it made the writer'}: ${g.effect}`).join('\n')
  }

  /**
   * Steps 2-3: the evaluator finds faults (automatic) or turns the user's comments
   * into edits (steered), and proposes one to three edits to single items.
   */
  async propose(n: number): Promise<Round> {
    const r = this.round(n)
    if (r.state !== 'review' && r.state !== 'question') throw new Error(`Round ${n} is not waiting for proposals`)
    if (r.mode === 'steered' && !r.comments.length) throw new Error('Comment on the drafts first')
    const ctx = this.context()
    const max = ctx.settings.training.maxEdits
    const drafts = r.scenes.map((id) => ({ id, text: this.draft(n, id, 'before') }))
    const steered = r.mode === 'steered'
    const task = [
      steered
        ? `The user commented on these drafts. Turn the comments into edits to the context set. If a comment is unclear, ask one question instead.`
        : `Find what separates these drafts from the author. Faults that recur across scenes matter most; ignore what the writer already does well.`,
      `Propose 1 to ${max} edits, each to a single item. "set" adds or replaces an item (an inherited item is replaced in this profile only); "off" switches an inherited item off; "remove" deletes this profile's own entry.`,
      `Return only JSON: {"question": null, "faults": [{"what": "...", "scenes": ["${drafts[0]?.id ?? 'p01'}"], "quote": "exact words from a draft"}], "edits": [{"op": "set", "name": "lower-case-name", "text": "...", "near_task": false, "priority": 0, "excerpt": null, "examples": [], "why": "...", "note": "..."}]}`,
    ].join('\n\n')
    const res = await ask(
      this.host,
      {
        agent: 'evaluator',
        label: `round ${n} · proposals`,
        task,
        settings: ctx.settings,
        inputs: [
          ...this.#readerInputs(ctx, n),
          { name: 'glossary', source: 'glossary', text: this.#glossaryText() },
          { name: 'context-set', source: `context set of ${this.ref}`, text: this.#renderContextSet(ctx) },
          { name: 'history', source: 'earlier rounds', text: this.#history() },
          ...(steered ? [{ name: 'comments', source: 'user comments', text: r.comments.map((c) => `- ${c.scene}${c.quote ? ` "${c.quote}"` : ''}: ${c.text}`).join('\n') }] : []),
          ...(r.question ? [{ name: 'answers', source: 'user answers', text: `You asked: ${r.question}\n${r.answers.map((a) => `The user answered: ${a}`).join('\n')}` }] : []),
          ...drafts.map((d) => ({ name: 'drafts', source: `draft ${d.id}`, text: `Scene prompt: ${this.prompt(d.id).text}\n\n${d.text}` })),
        ],
      },
      { logDir: this.logDir },
      (res) => this.#parseProposals(res.text, ctx, drafts.map((d) => d.text), steered, max),
    )
    if ('question' in res) {
      r.state = 'question'
      r.question = res.question
    } else {
      r.state = 'proposed'
      r.faults = res.faults
      r.proposals = res.edits
      delete r.question
    }
    this.#saveRound(r)
    return r
  }

  #parseProposals(text: string, ctx: ContextSet, drafts: string[], steered: boolean, max: number): { question: string } | { faults: Round['faults']; edits: Edit[] } {
    const v = extractJson(text) as { question?: unknown; faults?: unknown; edits?: unknown } | undefined
    if (!v || typeof v !== 'object') throw new AnswerError('the answer must be the JSON object')
    if (steered && typeof v.question === 'string' && v.question.trim()) return { question: v.question.trim() }
    const faults = (Array.isArray(v.faults) ? v.faults : [])
      .filter((f) => typeof f?.what === 'string')
      .map((f) => ({ what: String(f.what), scenes: Array.isArray(f.scenes) ? f.scenes.map(String) : [], ...(typeof f.quote === 'string' && f.quote ? { quote: f.quote } : {}) }))
      .filter((f) => !f.quote || drafts.some((d) => findQuote(d, f.quote!).match !== 'missing'))
    if (!Array.isArray(v.edits) || !v.edits.length) throw new AnswerError('"edits" must list at least one edit')
    if (v.edits.length > max) throw new AnswerError(`propose at most ${max} edits`)
    const edits: Edit[] = v.edits.map((e: Record<string, unknown>) => {
      const name = String(e?.name ?? '')
      if (!ITEM_NAME.test(name)) throw new AnswerError(`item name "${name}" must be lower-case letters, digits and hyphens`)
      const why = typeof e.why === 'string' ? e.why : undefined
      const note = typeof e.note === 'string' && e.note.trim() ? e.note.trim() : undefined
      if (e.op === 'off' || e.op === 'remove') return { op: e.op, name, why, note } as Edit
      if (e.op !== 'set') throw new AnswerError(`op must be set, off or remove (got ${JSON.stringify(e.op)})`)
      const examples = Array.isArray(e.examples) ? (e.examples as { before?: unknown; after?: unknown }[]) : []
      for (const ex of examples) {
        if (typeof ex?.before !== 'string' || typeof ex.after !== 'string') throw new AnswerError('each example needs "before" and "after"')
        if (!drafts.some((d) => findQuote(d, ex.before as string).match !== 'missing')) throw new AnswerError(`an example's "before" must be copied word for word from the writer's drafts: "${ex.before}"`)
      }
      let item: Item
      try {
        item = parseItem(name, toRaw({ text: String(e.text ?? ''), nearTask: e.near_task === true, priority: typeof e.priority === 'number' ? e.priority : 0, ...(typeof e.excerpt === 'string' && e.excerpt ? { excerpt: e.excerpt } : {}), examples: examples as Item['examples'] })) as Item
      } catch (err) {
        throw new AnswerError((err as Error).message)
      }
      return { op: 'set', name, item, why, note }
    })
    try {
      this.lib.checkCopying(this.context(edits))
    } catch (err) {
      throw new AnswerError(`${(err as Error).message}. Rules must say it in other words`)
    }
    return { faults, edits }
  }

  /** Steered: answer the evaluator's question; it then proposes again. */
  async answer(n: number, text: string): Promise<Round> {
    const r = this.round(n)
    if (r.state !== 'question') throw new Error(`Round ${n} has no open question`)
    r.answers.push(nonEmptyText(text))
    this.#saveRound(r)
    return this.propose(n)
  }

  /**
   * Agreeing on terms (SPEC §5): draft unrelated scenes with and without the rule,
   * have the blind describer say what changed, and reword if that is not what was meant.
   */
  async checkTerm(n: number, edit: Extract<Edit, { op: 'set' }>): Promise<{ edit: Extract<Edit, { op: 'set' }>; matched: boolean; description: string }> {
    const round = this.round(n)
    const practice = this.session().prompts.filter((p) => !p.heldBack && !round.scenes.includes(p.id))
    const prompts = spread(practice.length ? practice : this.session().prompts.filter((p) => !p.heldBack), 2, n)
    let current = edit
    let description = ''
    const tries = this.context().settings.training.rewordings + 1
    for (let attempt = 0; attempt < tries; attempt++) {
      const without = this.context()
      const withIt = this.context([current])
      const a: string[] = []
      const b: string[] = []
      for (const p of prompts) {
        a.push(await this.draftScene(without, p, `round ${n} · term ${current.name} · without`, n + attempt))
        b.push(await this.draftScene(withIt, p, `round ${n} · term ${current.name} · with`, n + attempt))
      }
      const ruleIsA = randomInt(2) === 0
      const set = (list: string[]) => list.map((d, i) => `### Scene ${i + 1}\n${d}`).join('\n\n')
      description = await ask(
        this.host,
        {
          agent: 'describer',
          label: `round ${n} · term ${current.name}`,
          task: 'Each set holds drafts of the same scenes, in the same order. Say how the writing in set A differs from set B, and how B differs from A. Return only JSON: {"differences": "..."}',
          settings: without.settings,
          inputs: [
            { name: 'set-a', source: 'set A', text: set(ruleIsA ? b : a) },
            { name: 'set-b', source: 'set B', text: set(ruleIsA ? a : b) },
          ],
        },
        { logDir: this.logDir },
        (res) => {
          const d = (extractJson(res.text) as { differences?: unknown } | undefined)?.differences
          if (typeof d !== 'string' || !d.trim()) throw new AnswerError('the answer must be the JSON object with "differences"')
          return d.trim()
        },
      )
      const verdict = await ask(
        this.host,
        {
          agent: 'evaluator',
          label: `round ${n} · term ${current.name} · verdict`,
          task: `Set ${ruleIsA ? 'A' : 'B'} was written with the rule below; the other set without it. Did the rule make the writer do what you meant? If not, reword it so the writer will take it as meant.\nReturn only JSON: {"why": "what the sets show", "matches": true or false, "reworded": null or "the rule in new words"}`,
          settings: without.settings,
          inputs: [
            { name: 'glossary', source: 'glossary', text: this.#glossaryText() },
            { name: 'context-set', source: `context set of ${this.ref}`, text: this.#renderContextSet(without) },
            { name: 'rule', source: `rule ${current.name}`, text: `${current.item.text}${current.why ? `\n\nWhat it is meant to do: ${current.why}` : ''}` },
            { name: 'description', source: 'what the blind describer saw', text: description },
          ],
        },
        { logDir: this.logDir },
        (res) => {
          const v = extractJson(res.text) as { matches?: unknown; reworded?: unknown } | undefined
          if (typeof v?.matches !== 'boolean') throw new AnswerError('the answer must be the JSON object with "matches" true or false')
          const reworded = typeof v.reworded === 'string' && v.reworded.trim() ? v.reworded.trim() : undefined
          if (reworded) {
            try {
              this.lib.checkCopying(this.context([{ ...current, item: { ...current.item, text: reworded } }]))
            } catch (err) {
              throw new AnswerError(`${(err as Error).message}. Say it in other words`)
            }
          }
          return { matches: v.matches, reworded }
        },
      )
      this.#addGlossary({ name: current.name, wording: current.item.text, effect: description, worked: verdict.matches, at: new Date().toISOString() })
      if (verdict.matches) return { edit: current, matched: true, description }
      if (!verdict.reworded) break
      current = { ...current, item: { ...current.item, text: verdict.reworded } }
    }
    return { edit: current, matched: false, description }
  }

  #addGlossary(e: GlossaryEntry): void {
    this.#put('glossary.json', [...this.glossary(), e])
  }

  /** Step 4: approve edits (steered, perhaps changed) and have the writer redo the scenes with them. */
  async approve(n: number, edits?: Edit[]): Promise<Round> {
    const r = this.round(n)
    if (r.state !== 'proposed') throw new Error(`Round ${n} has no proposals to approve`)
    r.tried = edits ?? r.proposals
    if (!r.tried.length) throw new Error('Approve at least one edit, or discard the round')
    this.lib.checkCopying(this.context(r.tried))
    this.#saveRound(r)
    return this.redraft(n)
  }

  async redraft(n: number): Promise<Round> {
    const r = this.round(n)
    const ctx = this.context(r.tried)
    const notes = ctx.settings.training.notesToWriter ? r.tried.map((e) => e.note).filter(Boolean).join('\n') : ''
    for (const id of r.scenes) this.#saveDraft(r, id, 'after', await this.draftScene(ctx, this.prompt(id), `round ${n} · ${id} · after`, n, notes || undefined))
    // A pair the writer copied from comes off the edit before it can be kept.
    const borrowed = this.#borrowed(ctx, r.scenes.map((id) => this.draft(n, id, 'after')))
    r.tried = r.tried.map((e) => (e.op === 'set' && borrowed.includes(e.name) && e.item.examples.length ? { ...e, item: { ...e.item, examples: [] } } : e))
    r.state = 'compare'
    r.shownFirst = Object.fromEntries(r.scenes.map((id) => [id, randomInt(2) === 0 ? 'before' : 'after']))
    this.#saveRound(r)
    return r
  }

  /** Steered step 5: the user picks the better version of each scene, without knowing which is new. */
  pick(n: number, scene: string, choice: 'A' | 'B'): Round {
    const r = this.round(n)
    if (r.state !== 'compare' || r.mode !== 'steered') throw new Error(`Round ${n} is not waiting for your choice`)
    if (!r.scenes.includes(scene)) throw new Error(`Scene ${scene} is not in round ${n}`)
    r.picks[scene] = choice
    this.#saveRound(r)
    if (r.scenes.every((id) => r.picks[id])) {
      const preferred = (id: string) => (r.picks[id] === 'A' ? r.shownFirst[id] : other(r.shownFirst[id]))
      return this.#decide(r, r.scenes.filter((id) => preferred(id) === 'after').length, r.scenes.filter((id) => preferred(id) === 'before').length)
    }
    return r
  }

  /** Automatic step 5: the comparer, unlabeled, in both orders. */
  async compare(n: number): Promise<Round> {
    const r = this.round(n)
    if (r.state !== 'compare') throw new Error(`Round ${n} is not ready to compare`)
    for (const id of r.scenes) {
      if (r.votes[id]) continue // decided before a stop
      r.votes[id] = await this.#judgePair(n, id, `round ${n} · ${id}`)
      this.#saveRound(r)
    }
    const wins = (w: 'before' | 'after') => r.scenes.filter((id) => r.votes[id].winner === w).length
    return this.#decide(r, wins('after'), wins('before'))
  }

  /**
   * Judge a finished round again with the comparer as it is set now, to see how far
   * its verdicts can be trusted: whether it agrees with itself across the two orders
   * and with the round's own votes. The round is not changed; the votes are kept beside it.
   */
  async recompare(n: number): Promise<{ model: string; votes: Round['votes']; consistent: number; agreesWithRound: number; firstA: number; secondA: number }> {
    const r = this.round(n)
    if (r.state !== 'done' || !r.scenes.every((id) => this.draft(n, id, 'after'))) throw new Error(`Round ${n} has no finished pairs to judge again`)
    const model = this.context().settings.agents.comparer.model
    const votes: Round['votes'] = {}
    for (const id of r.scenes) votes[id] = await this.#judgePair(n, id, `recompare ${n} · ${id}`)
    const list = Object.entries(votes)
    const out = {
      model,
      votes,
      consistent: list.filter(([, v]) => v.winner !== 'split').length,
      agreesWithRound: list.filter(([id, v]) => r.votes[id] && v.winner === r.votes[id].winner).length,
      firstA: list.filter(([, v]) => v.first === 'A').length,
      secondA: list.filter(([, v]) => v.second === 'A').length,
    }
    const prior = this.#read<unknown[]>(`rounds/${pad(n)}/recompare.json`, [])
    this.#put(`rounds/${pad(n)}/recompare.json`, [...prior, { ...out, at: new Date().toISOString() }])
    return out
  }

  /** One before/after pair, judged in both orders. */
  async #judgePair(n: number, id: string, label: string): Promise<Round['votes'][string]> {
    const ctx = this.context()
    const before = this.draft(n, id, 'before')
    const after = this.draft(n, id, 'after')
    const vote = (aIs: 'before' | 'after') =>
      ask(
        this.host,
        {
          agent: 'comparer',
          label: `${label} · ${aIs === 'before' ? 'first' : 'second'} order`,
          task: 'Which version is closer to how the author writes? Return only JSON: {"why": "one or two sentences", "closer": "A" or "B"}',
          settings: ctx.settings,
          inputs: [...this.#readerInputs(ctx, n), { name: 'version-a', source: 'version A', text: aIs === 'before' ? before : after }, { name: 'version-b', source: 'version B', text: aIs === 'before' ? after : before }],
        },
        { logDir: this.logDir },
        (res) => {
          const c = (extractJson(res.text) as { closer?: unknown } | undefined)?.closer
          if (c !== 'A' && c !== 'B') throw new AnswerError('the answer must be the JSON object with "closer" set to "A" or "B"')
          return c
        },
      )
    const first = await vote('before')
    const second = await vote('after')
    const pickFirst = first === 'A' ? 'before' : 'after'
    const pickSecond = second === 'A' ? 'after' : 'before'
    return { first, second, winner: pickFirst === pickSecond ? pickFirst : 'split' }
  }

  /**
   * An edit stays if the new version wins enough scenes. A removal (prune) goes
   * through unless the version with the item wins enough: if the writing is no worse
   * without it, it is deleted (SPEC §5, earning a place).
   */
  #decide(r: Round, afterWins: number, beforeWins: number): Round {
    const need = Math.min(this.context().settings.training.winsNeeded, r.scenes.length)
    const keep = r.kind === 'prune' ? beforeWins < need : afterWins >= need
    if (keep) this.lib.editProfile(this.ref, r.tried, `round ${r.n}: ${r.tried.map(describeEdit).join('; ')}`)
    r.result = keep ? 'kept' : 'dropped'
    r.why = r.kind === 'prune' ? `with the item won ${beforeWins} of ${r.scenes.length}; needed ${need} to stay` : `the new version won ${afterWins} of ${r.scenes.length}; needed ${need}`
    r.state = 'done'
    this.#saveRound(r)
    this.host.log(`Round ${r.n}: ${r.result} (${r.why})`)
    return r
  }

  /** Give up on an open round; its drafts stay. */
  discard(n: number): Round {
    const r = this.round(n)
    if (r.state === 'done') throw new Error(`Round ${n} is already finished`)
    r.state = 'done'
    r.result = 'dropped'
    r.why = 'discarded'
    this.#saveRound(r)
    return r
  }

  // ---- held-back check --------------------------------------------------------------

  /**
   * Fresh drafts of every held-back prompt. A draft passes only if the author's
   * mannerisms appear and nothing is borrowed: code checks wording, the checker plot and imagery.
   */
  async heldBackCheck(): Promise<HeldBackRun> {
    const ctx = this.context()
    const ref = this.reference(ctx)
    if (!ref) throw new Error('The held-back check needs a reference or guideline')
    const s = this.session()
    const prompts = s.prompts.filter((p) => p.heldBack)
    if (!prompts.length) throw new Error('There are no held-back prompts')
    const k = s.heldBack.length + 1
    const results: HeldBackRun['results'] = []
    for (const p of prompts) {
      const draft = await this.draftScene(ctx, p, `held-back ${k} · ${p.id}`, k)
      this.#put(`heldback/${pad(k)}/${p.id}.md`, draft + '\n')
      const copied = sharedRuns(draft, fullText(ref), ctx.settings.maxSharedRun)
      const v = await ask(
        this.host,
        {
          agent: 'checker',
          label: `held-back ${k} · ${p.id}`,
          task: 'Does the draft show the author\'s mannerisms? Does it borrow the reference\'s plot, situations or imagery? Return only JSON: {"why": "...", "mannerisms": true or false, "borrowed": true or false}',
          settings: ctx.settings,
          inputs: [...this.#readerInputs(ctx, k), { name: 'scene', source: `scene prompt ${p.id}`, text: p.text }, { name: 'draft', source: `draft ${p.id}`, text: draft }],
        },
        { logDir: this.logDir },
        (res) => {
          const x = extractJson(res.text) as { mannerisms?: unknown; borrowed?: unknown; why?: unknown } | undefined
          if (typeof x?.mannerisms !== 'boolean' || typeof x.borrowed !== 'boolean') throw new AnswerError('the answer must be the JSON object with "mannerisms" and "borrowed" true or false')
          return { mannerisms: x.mannerisms, borrowed: x.borrowed, why: typeof x.why === 'string' ? x.why : '' }
        },
      )
      const pass = v.mannerisms && !v.borrowed && !copied.length
      results.push({ id: p.id, pass, why: copied.length ? `copies the reference: "${copied[0]}"` : v.why })
    }
    const run: HeldBackRun = { afterRound: s.rounds, results, passed: results.every((x) => x.pass), at: new Date().toISOString() }
    s.heldBack.push(run)
    this.#saveSession(s)
    this.host.log(`Held-back check ${k}: ${run.passed ? 'passed' : 'failed'} (${results.filter((x) => x.pass).length} of ${results.length})`)
    return run
  }

  /** Training ends when fresh drafts of every held-back scene pass this many times in a row. */
  finished(): boolean {
    const need = this.context().settings.training.passesToEnd
    const runs = this.session().heldBack
    return runs.length >= need && runs.slice(-need).every((r) => r.passed)
  }

  // ---- automatic --------------------------------------------------------------------

  /**
   * One unattended round: drafts, faults and edits, term checks, redrafts, comparison.
   * A round left open by a limit or a stop is picked up where it was, not started again.
   */
  async automaticRound(): Promise<Round> {
    const open = this.rounds().find((x) => x.state !== 'done')
    if (open && (open.mode !== 'automatic' || open.kind !== 'edit')) throw new Error(`Round ${open.n} is not finished`)
    let r = open ?? (await this.startRound('automatic'))
    if (r.state === 'review') {
      for (const id of r.scenes) if (!this.draft(r.n, id, 'before')) this.#saveDraft(r, id, 'before', await this.draftScene(this.context(), this.prompt(id), `round ${r.n} · ${id} · before`, r.n))
      r = await this.propose(r.n)
    }
    if (r.state === 'question') throw new Error(`Round ${r.n} is waiting for an answer`)
    if (r.state === 'compare') return this.compare(r.n)
    const ctx = this.context()
    if (ctx.settings.training.checkTerms) {
      const kept: Edit[] = []
      for (const e of r.proposals) {
        if (e.op !== 'set' || this.stopRequested) {
          kept.push(e)
          continue
        }
        const done = r.terms.find((x) => x.name === e.name)
        if (done) {
          if (done.matched) kept.push({ ...e, item: { ...e.item, text: done.reworded ?? e.item.text } })
          continue
        }
        const t = await this.checkTerm(r.n, e)
        r = this.round(r.n)
        r.terms.push({ name: e.name, description: t.description, matched: t.matched, ...(t.edit.item.text !== e.item.text ? { reworded: t.edit.item.text } : {}) })
        if (t.matched) kept.push(t.edit)
        this.#saveRound(r)
      }
      if (!kept.length) {
        r.tried = r.proposals
        r.state = 'done'
        r.result = 'dropped'
        r.why = 'no proposed rule made the writer do what was meant'
        this.#saveRound(r)
        return r
      }
      r.proposals = kept
      this.#saveRound(r)
    }
    await this.approve(r.n)
    return this.compare(r.n)
  }

  /**
   * Automatic training: rounds until the held-back scenes pass enough times in a row,
   * `maxRounds` is reached, or the user stops it. Limits and the budget stop it too.
   */
  async train(maxRounds: number): Promise<string> {
    if (!this.session().prompts.some((p) => !p.heldBack) || !this.session().prompts.some((p) => p.heldBack)) await this.makePrompts()
    for (let i = 0; i < maxRounds; i++) {
      if (this.stopRequested) return 'stopped by the user'
      const r = await this.automaticRound()
      if (r.result === 'kept' && !this.stopRequested) {
        await this.heldBackCheck()
        if (this.finished()) return 'the held-back scenes passed'
      }
    }
    return `${maxRounds} round(s) done`
  }

  /** Before training ends: try the profile without each of its own items in turn (SPEC §5, earning a place). */
  async prune(mode: Round['mode']): Promise<Round[]> {
    const own = Object.entries(this.lib.loadProfile(this.ref).items).filter(([, e]) => !('off' in e)).map(([name]) => name)
    const out: Round[] = []
    for (const name of own) {
      if (this.stopRequested) break
      const r = await this.startRound(mode, 'prune', name)
      out.push(mode === 'automatic' ? await this.compare(r.n) : r)
      if (mode === 'steered') break // The user judges one at a time.
    }
    return out
  }
}

const other = (w: 'before' | 'after') => (w === 'before' ? 'after' : 'before')

function nonEmptyText(text: string): string {
  if (!text.trim()) throw new Error('The text is empty')
  return text.trim()
}

import { createHash } from 'node:crypto'
import { cpSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  SCENE_ID,
  type Story,
  applyProposals,
  archiveThreads,
  archiveTimeline,
  capFor,
  checkWrite,
  extractAnchors,
  findBeat,
  findQuote,
  listProposals,
  quoteWindow,
  renderDossier,
  renderIssues,
  resource,
  scout,
  sharedRuns,
  slug,
} from '../../core/src/index.ts'
import { type Library, type Reference, fullText, referencePassages, spread } from './library.ts'
import type { Input } from './packet.ts'
import type { ContextSet } from './profiles.ts'
import { AnswerError, type Host, ask, extractJson, nonEmpty, run } from './run.ts'
import { keeperTools, loreList, plannerTools } from './tools.ts'

export interface Take {
  n: number
  text: string
}

export interface Flag {
  scene: string
  what: string
  at: string
}

/** `=== FILE path` blocks → files. */
export function parseFiles(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const part of text.split(/^=== FILE +/m).slice(1)) {
    const nl = part.indexOf('\n')
    if (nl > 0) out.set(part.slice(0, nl).replace(/[`=\s]+$/, ''), part.slice(nl + 1).replace(/\n```\s*$/, '').trim() + '\n')
  }
  return out
}

const dash = (scene: string) => scene.replace('/', '-')
const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16)
const SCENE = new RegExp(`^${SCENE_ID.source}$`)

/**
 * Inference for one work (SPEC §6-7). Continue: the planner writes a brief, the
 * writer writes, and nothing else stands in the way of reading. After a scene is
 * kept, the continuity check and the state update run in the background.
 */
export class Reader {
  readonly lib: Library
  readonly work: string
  host: Host
  readonly story: Story
  readonly ref: string
  /** Work started after a scene was kept. The app awaits it before the next Continue. */
  background: Promise<void> = Promise.resolve()

  constructor(lib: Library, work: string, host: Host) {
    this.lib = lib
    this.work = work
    this.host = host
    this.story = lib.story(work)
    this.ref = `works/${work}`
  }

  get logDir(): string {
    return join(this.story.root, 'log')
  }

  context(): ContextSet {
    return this.lib.resolve(this.ref)
  }

  reference(ctx = this.context()): Reference | undefined {
    return ctx.reference && this.lib.hasReference(ctx.reference) ? this.lib.reference(ctx.reference) : undefined
  }

  // ---- reading ----------------------------------------------------------------------

  scenes(): string[] {
    return this.story.order().filter((id) => this.story.resolveScene(id))
  }

  chapters(): { chapter: string; scenes: { id: string; text: string }[] }[] {
    const out: { chapter: string; scenes: { id: string; text: string }[] }[] = []
    for (const id of this.scenes()) {
      const chapter = id.split('/')[0]
      if (out.at(-1)?.chapter !== chapter) out.push({ chapter, scenes: [] })
      out.at(-1)!.scenes.push({ id, text: this.story.sceneText(id) })
    }
    return out
  }

  nextScene(newChapter = false): string {
    const last = this.scenes().at(-1)
    if (!last) return 'ch01/s01'
    const [, ch, s] = last.match(/^ch(\d+)\/s(\d+)/)!
    const p2 = (n: number) => String(n).padStart(2, '0')
    return newChapter ? `ch${p2(Number(ch) + 1)}/s01` : `ch${ch}/s${p2(Number(s) + 1)}`
  }

  takes(scene: string): Take[] {
    const dir = join(this.story.root, 'takes', dash(scene))
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((f) => /^\d+\.md$/.test(f))
      .sort()
      .map((f) => ({ n: Number(f.slice(0, -3)), text: readFileSync(join(dir, f), 'utf8').trim() }))
  }

  flags(): Flag[] {
    return this.story.exists('log/flags.json') ? (JSON.parse(this.story.read('log/flags.json')) as Flag[]) : []
  }

  #flag(scene: string, what: string): void {
    this.story.write('log/flags.json', JSON.stringify([...this.flags(), { scene, what, at: new Date().toISOString() }], null, 2) + '\n')
    this.host.log(`FLAG ${scene}: ${what}`)
  }

  clearFlags(scene?: string): void {
    this.story.write('log/flags.json', JSON.stringify(scene ? this.flags().filter((f) => f.scene !== scene) : [], null, 2) + '\n')
  }

  // ---- context for the planner and writer -------------------------------------------

  /** The last `words` words of story text before a scene, across scene breaks. Does not grow with the book. */
  recent(scene: string, words: number): string {
    if (words <= 0) return ''
    const before = this.story.scenesBefore(scene)
    const parts: string[] = []
    let count = 0
    for (let i = before.length - 1; i >= 0 && count < words; i--) {
      const text = this.story.sceneText(before[i])
      const w = text.split(/\s+/)
      const take = w.slice(Math.max(0, w.length - (words - count)))
      parts.unshift(take.join(' '))
      count += take.length
    }
    return parts.join('\n\n* * *\n\n')
  }

  /**
   * Lore for the writer (SPEC §7): key facts always; the entries the planner chose;
   * entries whose names appear in the brief or direction, which catch what it missed.
   * Within the lore limit, keyword matches go first.
   */
  lore(brief: string, direction = ''): Input[] {
    const s = this.story
    const limit = this.context().settings.inference.loreTokens
    const chosen = loreList(brief).filter((p) => s.exists(p))
    const text = `${brief}\n${direction}`.toLowerCase()
    const named = [...s.list('state/characters'), ...s.list('state/world')].filter((p) => {
      const base = p.split('/').pop()!.slice(0, -3)
      const heading = s.read(p).match(/^#\s+(.+)$/m)?.[1] ?? ''
      return [base.replace(/-/g, ' '), heading.toLowerCase(), heading.split(' ')[0]?.toLowerCase()].some((n) => n && n.length > 2 && text.includes(n))
    })
    const out: Input[] = []
    let used = 0
    const add = (p: string, why: string, force = false) => {
      if (out.some((i) => i.source.startsWith(p))) return
      const t = s.read(p)
      const n = s.tokens(t)
      if (!force && used + n > limit) return
      used += n
      out.push({ name: 'lore', source: `${p} (${why})`, text: t })
    }
    if (s.exists('state/key-facts.md') && s.read('state/key-facts.md').trim()) add('state/key-facts.md', 'key facts', true)
    for (const p of chosen) add(p, 'chosen by the planner')
    for (const p of named) add(p, 'named in the brief')
    return out
  }

  // ---- Continue ---------------------------------------------------------------------

  /** The planner chooses what matters and writes a brief. */
  async plan(scene: string, direction = ''): Promise<string> {
    const s = this.story
    const ctx = this.context()
    s.remove('work/brief.md')
    s.remove('work/proposed')
    // The scene being planned is a planned scene: briefs may name it, and only it, before it exists.
    if (!s.order().includes(scene)) s.write('manuscript/order.md', s.readOr('manuscript/order.md').trimEnd() + `\n- ${scene}\n`)
    const outline = [...['outline/book.md'], ...s.list('outline/acts')].filter((p) => s.exists(p) && s.read(p).trim())
    const stateFiles = ['state/key-facts.md', 'state/threads.md'].filter((p) => s.exists(p) && s.read(p).trim())
    const listing = [...s.list('state/characters'), ...s.list('state/world')]
    const hasBeat = Boolean(findBeat(s, scene))
    await run(
      this.host,
      {
        agent: 'planner',
        label: `${scene} · brief`,
        task: [
          `Write the brief for ${scene} with the write_brief tool.`,
          direction ? `The reader wants this to happen next: ${direction}` : 'The reader gave no direction: follow the outline.',
          listing.length ? `State files you may list under "## Lore" for the writer: ${listing.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
        settings: ctx.settings,
        items: ctx.items,
        inputs: [
          ...outline.map((p) => ({ name: 'outline', source: p, text: s.read(p) })),
          ...stateFiles.map((p) => ({ name: 'state', source: p, text: s.read(p) })),
          ...(hasBeat ? [{ name: 'dossier', source: `dossier ${scene}`, text: renderDossier(scout(s, scene)) }] : []),
          { name: 'recent', source: 'recent story text', text: this.recent(scene, ctx.settings.inference.recentWords) },
          ...(direction ? [{ name: 'direction', source: 'the reader', text: direction }] : []),
          { name: 'template', source: 'brief template', text: resource('templates/brief.md').text },
        ],
      },
      { logDir: this.logDir, tools: plannerTools(s, scene) },
    )
    const brief = s.readOr('work/brief.md')
    if (!brief) throw new Error('The planner finished without writing a brief')
    s.write(`takes/${dash(scene)}/brief.md`, brief)
    return brief
  }

  #writerInputs(ctx: ContextSet, scene: string, brief: string, direction: string): Input[] {
    const ref = this.reference(ctx)
    const passages = ctx.settings.referenceForWriter === 'passages' && ref ? spread(referencePassages(ref), ctx.settings.training.writerPassages, this.scenes().length) : []
    return [
      ...passages.map((text, i) => ({ name: 'reference', source: `${ref!.name} passage ${i + 1}`, text })),
      ...this.lore(brief, direction),
      { name: 'recent', source: 'recent story text', text: this.recent(scene, ctx.settings.inference.recentWords) },
      { name: 'brief', source: `brief ${scene}`, text: brief },
    ]
  }

  #saveTake(scene: string, text: string): Take {
    const n = (this.takes(scene).at(-1)?.n ?? 0) + 1
    this.story.write(`takes/${dash(scene)}/${String(n).padStart(2, '0')}.md`, text + '\n')
    return { n, text }
  }

  /** The writer writes the scene from its brief. The text streams to `onText`. Every take is kept. */
  async write(scene: string, o: { direction?: string; onText?: (piece: string) => void } = {}): Promise<Take> {
    const ctx = this.context()
    const brief = this.story.readOr(`takes/${dash(scene)}/brief.md`)
    if (!brief) throw new Error(`${scene} has no brief yet`)
    const words = ctx.settings.inference.sceneWords
    const ref = this.reference(ctx)
    const res = await run(
      this.host,
      {
        agent: 'writer',
        label: `${scene} · take ${(this.takes(scene).at(-1)?.n ?? 0) + 1}`,
        task: `Write scene ${scene}${words ? `, about ${words} words` : ''}. Output only the scene's prose.`,
        settings: ctx.settings,
        items: ctx.items,
        referenceText: ref ? fullText(ref) : undefined,
        inputs: this.#writerInputs(ctx, scene, brief, o.direction ?? ''),
      },
      { logDir: this.logDir, onText: o.onText },
    )
    const take = this.#saveTake(scene, nonEmpty(res.text))
    this.#checkCopying(scene, take.text, ctx)
    return take
  }

  /** The writer's output is always checked for copied wording (SPEC §4). */
  #checkCopying(scene: string, text: string, ctx: ContextSet): void {
    const ref = this.reference(ctx)
    const copied = ref ? sharedRuns(text, fullText(ref), ctx.settings.maxSharedRun) : []
    if (copied.length) this.#flag(scene, `copies the reference's wording: ${copied.map((c) => `"${c}"`).join('; ')}`)
  }

  /** Continue: plan the next scene and write it. The take is shown to keep, retry or edit. */
  async continue(o: { direction?: string; newChapter?: boolean; onText?: (piece: string) => void } = {}): Promise<{ scene: string; take: Take }> {
    await this.background
    const scene = this.nextScene(o.newChapter)
    await this.plan(scene, o.direction)
    return { scene, take: await this.write(scene, o) }
  }

  /** Another take of the same scene, from the same brief. */
  async retry(scene: string, o: { onText?: (piece: string) => void } = {}): Promise<Take> {
    return this.write(scene, o)
  }

  /** Keep a take: it joins the manuscript; the continuity check and state update follow in the background. */
  keep(scene: string, takeN: number, text?: string): void {
    if (!SCENE.test(scene)) throw new Error(`"${scene}" is not a scene id like ch01/s01`)
    const take = this.takes(scene).find((t) => t.n === takeN)
    if (!take) throw new Error(`${scene} has no take ${takeN}`)
    const s = this.story
    const final = (text ?? take.text).trim()
    s.write(`manuscript/${scene}.md`, final + '\n')
    if (!s.order().includes(scene)) s.write('manuscript/order.md', s.readOr('manuscript/order.md').trimEnd() + `\n- ${scene}\n`)
    this.background = this.background.then(() => this.afterKeep(scene)).catch((e) => this.#flag(scene, `the background update failed: ${(e as Error).message}`))
  }

  /**
   * After a scene is kept: check it for contradictions, then bring the state up to
   * date. Hand edits win: a state file the user edited is never overwritten.
   */
  async afterKeep(scene: string): Promise<void> {
    const s = this.story
    const ctx = this.context()
    const brief = s.readOr(`takes/${dash(scene)}/brief.md`)
    const text = s.sceneText(scene)
    const relevant = this.lore(brief)
    const quoted = extractAnchors(brief).flatMap((a) => {
      const id = a.quote && s.resolveScene(a.id)
      const w = id && quoteWindow(s.sceneText(id), a.quote!, s.config.scout.windowWords)
      return w ? [{ name: 'quoted', source: `${a.id} "${a.quote}"`, text: w }] : []
    })
    const issues = await ask(
      this.host,
      {
        agent: 'continuity',
        label: `${scene} · continuity`,
        task: `Check ${scene} for contradictions with the story so far. Return only JSON: {"issues": [{"anchor": "...", "contradicts": "...", "severity": "fatal" or "minor", "fix": "..."}]}`,
        settings: ctx.settings,
        inputs: [...relevant.map((i) => ({ ...i, name: 'state' })), ...(s.exists('state/timeline.md') ? [{ name: 'state', source: 'state/timeline.md', text: s.read('state/timeline.md') }] : []), ...quoted, { name: 'brief', source: `brief ${scene}`, text: brief }, { name: 'draft', source: `manuscript/${scene}.md`, text }],
      },
      { logDir: this.logDir },
      (res) => {
        const v = (extractJson(res.text) as { issues?: { severity?: string; anchor?: string; contradicts?: string }[] } | undefined)?.issues
        if (!Array.isArray(v)) throw new AnswerError('the answer must be the JSON object with an "issues" list')
        return v
      },
    )
    for (const i of issues.filter((x) => x?.severity === 'fatal')) this.#flag(scene, `contradiction: "${i.anchor ?? ''}" vs ${i.contradicts ?? '?'}`)
    await this.#keepRecords(scene, brief, ctx)
  }

  async #keepRecords(scene: string, brief: string, ctx: ContextSet): Promise<void> {
    const s = this.story
    s.remove('work/proposed')
    const threads = s.exists('state/threads.md') ? [{ name: 'state', source: 'state/threads.md', text: s.read('state/threads.md') }] : []
    const tail = s.readOr('state/timeline.md').split('\n').filter((l) => l.startsWith('- ')).slice(-10).join('\n')
    await run(
      this.host,
      {
        agent: 'record-keeper',
        label: `${scene} · state`,
        task: `Propose the state updates for ${scene}. Rewrite snapshots whole with as of: ${scene}.`,
        settings: ctx.settings,
        inputs: [
          { name: 'formats', source: 'state formats', text: resource('templates/state.md').text },
          ...this.lore(brief).map((i) => ({ ...i, name: 'state' })),
          ...threads,
          ...(tail ? [{ name: 'state', source: 'state/timeline.md (last 10)', text: tail }] : []),
          { name: 'brief', source: `brief ${scene}`, text: brief },
          { name: 'scene', source: `manuscript/${scene}.md`, text: s.sceneText(scene) },
        ],
      },
      { logDir: this.logDir, tools: keeperTools(s, scene) },
    )
    const hand = this.handEdits()
    for (const p of listProposals(s)) {
      if (p.kind === 'replace' && hand[p.target] && hand[p.target] === hash(s.readOr(p.target))) {
        this.#flag(scene, `${p.target} was edited by hand, so the record keeper's update was not applied`)
        s.remove(`work/proposed/${p.target}`)
      }
    }
    applyProposals(s)
    s.remove('work/proposed')
    archiveThreads(s)
    archiveTimeline(s)
    // Each scene saves the state as it stood, for forks and for revising old scenes.
    const snap = join(s.root, 'history', dash(scene), 'state')
    rmSync(snap, { recursive: true, force: true })
    cpSync(join(s.root, 'state'), snap, { recursive: true })
  }

  // ---- Revise, Edit, state ----------------------------------------------------------

  /** Revise: the writer rewrites the selected text as asked. The new version is offered in place. */
  async revise(scene: string, selection: string, instruction: string, o: { onText?: (piece: string) => void } = {}): Promise<string> {
    const s = this.story
    const text = s.sceneText(scene)
    if (findQuote(text, selection).match === 'missing') throw new Error('The selected text is not in the scene')
    const ctx = this.context()
    const brief = s.readOr(`takes/${dash(scene)}/brief.md`)
    const ref = this.reference(ctx)
    const res = await run(
      this.host,
      {
        agent: 'writer',
        label: `${scene} · revise`,
        task: 'Rewrite only the selected passage, as the reader asks. It must fit the text around it. Output only the new passage.',
        settings: ctx.settings,
        items: ctx.items,
        referenceText: ref ? fullText(ref) : undefined,
        inputs: [...this.lore(brief, instruction), ...(brief ? [{ name: 'brief', source: `brief ${scene}`, text: brief }] : []), { name: 'draft', source: `manuscript/${scene}.md`, text }, { name: 'selection', source: 'selected text', text: selection }, { name: 'instruction', source: 'the reader', text: instruction }],
      },
      { logDir: this.logDir, onText: o.onText },
    )
    return nonEmpty(res.text)
  }

  /** Accept a revision or a direct edit: the scene changes; later scenes may now conflict, so they are flagged. */
  replace(scene: string, selection: string, replacement: string): void {
    const text = this.story.sceneText(scene)
    const at = text.indexOf(selection)
    if (at === -1) throw new Error('The selected text is not in the scene')
    this.edit(scene, text.slice(0, at) + replacement + text.slice(at + selection.length))
  }

  edit(scene: string, text: string): void {
    if (!this.story.resolveScene(scene)) throw new Error(`There is no scene ${scene}`)
    this.story.write(`manuscript/${scene}.md`, text.trim() + '\n')
    const later = this.scenes().slice(this.scenes().indexOf(scene) + 1)
    for (const id of later) this.#flag(id, `${scene} was changed; this scene may now conflict with it`)
  }

  /**
   * Recalculate the state from a revised scene: restore the state as it stood before
   * it, and bring it up to date scene by scene. Later scenes are flagged, never rewritten.
   */
  async recalculate(scene: string): Promise<void> {
    const s = this.story
    const all = this.scenes()
    const from = all.indexOf(scene)
    if (from === -1) throw new Error(`There is no scene ${scene}`)
    const prev = all[from - 1]
    const snap = prev ? join(s.root, 'history', dash(prev), 'state') : undefined
    if (prev && !existsSync(snap!)) throw new Error(`No saved state for ${prev}`)
    rmSync(join(s.root, 'state'), { recursive: true, force: true })
    if (snap) cpSync(snap, join(s.root, 'state'), { recursive: true })
    else cpSync(join(s.root, 'history', 'start', 'state'), join(s.root, 'state'), { recursive: true })
    for (const id of all.slice(from)) await this.#keepRecords(id, s.readOr(`takes/${dash(id)}/brief.md`), this.context())
  }

  handEdits(): Record<string, string> {
    return this.story.exists('log/hand-edits.json') ? (JSON.parse(this.story.read('log/hand-edits.json')) as Record<string, string>) : {}
  }

  /** The user edits lore, characters or other state. Checked like any write; the record keeper will not overwrite it. */
  editState(path: string, content: string): void {
    const rel = path.replace(/\\/g, '/')
    if (!/^state\/[\w./-]+\.md$/.test(rel) || rel.includes('..')) throw new Error('Only files under state/ can be edited here')
    const errors = checkWrite(this.story, rel, content.replace(/\r\n/g, '\n')).filter((i) => i.severity === 'error')
    if (errors.length) throw new Error(renderIssues(errors))
    this.story.write(rel, content.replace(/\r\n/g, '\n'))
    this.story.write('log/hand-edits.json', JSON.stringify({ ...this.handEdits(), [rel]: hash(this.story.read(rel)) }, null, 2) + '\n')
  }

  /** Let the record keeper update a hand-edited file again. */
  releaseHandEdit(path: string): void {
    const h = this.handEdits()
    delete h[path]
    this.story.write('log/hand-edits.json', JSON.stringify(h, null, 2) + '\n')
  }

  /** Fork the story at a scene: a new work with the manuscript up to it and the state as it stood. */
  fork(scene: string, name: string): Reader {
    const all = this.scenes()
    const at = all.indexOf(scene)
    if (at === -1) throw new Error(`There is no scene ${scene}`)
    const snap = join(this.story.root, 'history', dash(scene), 'state')
    if (!existsSync(snap)) throw new Error(`No saved state for ${scene}; wait for its update to finish`)
    const dir = this.lib.workDir(name)
    if (existsSync(dir)) throw new Error(`Work "${name}" already exists`)
    cpSync(this.story.root, dir, { recursive: true })
    const forked = new Reader(this.lib, name, this.host)
    for (const id of all.slice(at + 1)) forked.story.remove(`manuscript/${id}.md`)
    forked.story.write('manuscript/order.md', `# Reading order\n\n${all.slice(0, at + 1).map((id) => `- ${id}`).join('\n')}\n`)
    rmSync(join(dir, 'state'), { recursive: true, force: true })
    cpSync(snap, join(dir, 'state'), { recursive: true })
    forked.clearFlags()
    return forked
  }

  // ---- Write a chapter --------------------------------------------------------------

  /** Several scenes unattended, with the evaluator's revision loop on (SPEC §6). */
  async writeChapter(o: { scenes: number; direction?: string; newChapter?: boolean }): Promise<string[]> {
    const done: string[] = []
    for (let i = 0; i < o.scenes; i++) {
      await this.background
      const scene = this.nextScene(i === 0 && o.newChapter)
      await this.plan(scene, i === 0 ? o.direction : '')
      let best = await this.write(scene)
      const ctx = this.context()
      for (let r = 0; r < ctx.settings.inference.rewrites; r++) {
        const notes = await this.#evaluate(scene, best.text, ctx, r)
        if (!notes) break
        const next = await this.#rewrite(scene, best.text, notes, ctx)
        if (await this.#closer(scene, best.text, next.text, ctx, r)) best = next
        else break
      }
      this.keep(scene, best.n)
      await this.background
      done.push(scene)
    }
    return done
  }

  #readerInputs(ctx: ContextSet, turn: number): Input[] {
    const ref = this.reference(ctx)
    return ref ? spread(referencePassages(ref), ctx.settings.training.readerPassages, turn).map((text, i) => ({ name: 'reference', source: `${ref.name} passage ${i + 1}`, text })) : []
  }

  async #evaluate(scene: string, draft: string, ctx: ContextSet, round: number): Promise<string | undefined> {
    const items = ctx.items.filter((i) => !i.fixed).map((i) => `## ${i.name}\n${i.text}`).join('\n\n')
    const v = await ask(
      this.host,
      {
        agent: 'evaluator',
        label: `${scene} · notes ${round + 1}`,
        task: 'Would you believe the author wrote this draft? If not, write notes for the writer: what to change, most important first. Do not write the prose. Return only JSON: {"accept": true or false, "notes": null or "what to change"}',
        settings: ctx.settings,
        inputs: [...this.#readerInputs(ctx, round), { name: 'context-set', source: `context set of ${this.ref}`, text: items || '(no rules)' }, { name: 'drafts', source: `draft ${scene}`, text: draft }],
      },
      { logDir: this.logDir },
      (res) => {
        const x = extractJson(res.text) as { accept?: unknown; notes?: unknown } | undefined
        if (typeof x?.accept !== 'boolean') throw new AnswerError('the answer must be the JSON object with "accept" true or false')
        if (!x.accept && (typeof x.notes !== 'string' || !x.notes.trim())) throw new AnswerError('notes are needed when the draft is not accepted')
        return x.accept ? undefined : String(x.notes)
      },
    )
    return v
  }

  async #rewrite(scene: string, draft: string, notes: string, ctx: ContextSet): Promise<Take> {
    const brief = this.story.read(`takes/${dash(scene)}/brief.md`)
    const ref = this.reference(ctx)
    const res = await run(
      this.host,
      {
        agent: 'writer',
        label: `${scene} · rewrite`,
        task: `Write the next version of scene ${scene}. Output only the complete scene.`,
        settings: ctx.settings,
        items: ctx.items,
        referenceText: ref ? fullText(ref) : undefined,
        inputs: [...this.#writerInputs(ctx, scene, brief, ''), { name: 'draft', source: 'your last draft', text: draft }, { name: 'notes', source: 'evaluator notes', text: notes }],
      },
      { logDir: this.logDir },
    )
    const take = this.#saveTake(scene, nonEmpty(res.text))
    this.#checkCopying(scene, take.text, ctx)
    return take
  }

  /** Closer to the author in both orders, unlabeled. */
  async #closer(scene: string, older: string, newer: string, ctx: ContextSet, round: number): Promise<boolean> {
    for (const newIs of ['A', 'B'] as const) {
      const c = await ask(
        this.host,
        {
          agent: 'comparer',
          label: `${scene} · compare ${round + 1}${newIs}`,
          task: 'Which version is closer to how the author writes? Return only JSON: {"why": "one or two sentences", "closer": "A" or "B"}',
          settings: ctx.settings,
          inputs: [...this.#readerInputs(ctx, round), { name: 'version-a', source: 'version A', text: newIs === 'A' ? newer : older }, { name: 'version-b', source: 'version B', text: newIs === 'A' ? older : newer }],
        },
        { logDir: this.logDir },
        (res) => {
          const x = (extractJson(res.text) as { closer?: unknown } | undefined)?.closer
          if (x !== 'A' && x !== 'B') throw new AnswerError('the answer must be the JSON object with "closer" set to "A" or "B"')
          return x
        },
      )
      if (c !== newIs) return false
    }
    return true
  }
}

/**
 * Story setup: a reference book and a premise in, outline and state out. The only
 * agent that may read the whole book, benchmark chapters included. Facts may come
 * from the book; prose may not (SPEC §3).
 */
export async function setUpStory(lib: Library, work: string, host: Host, input: { premise: string; scenes: number; words: number }): Promise<void> {
  const reader = new Reader(lib, work, host)
  const s = reader.story
  const ctx = reader.context()
  const ref = reader.reference(ctx)
  if (!ref) throw new Error(`Work ${work} has no reference to set the story up from`)
  const act = 'outline/acts/act-1.md'
  const ids = Array.from({ length: input.scenes }, (_, i) => `ch01/s${String(i + 1).padStart(2, '0')}`)
  const allowed = /^(outline\/book|outline\/acts\/act-1|state\/key-facts|state\/(characters|world)\/[a-z0-9-]+)\.md$/
  const files = await ask(
    host,
    {
      agent: 'story-setup',
      label: 'story setup',
      task: `Premise: ${input.premise}\nWrite exactly ${input.scenes} scene${input.scenes === 1 ? '' : 's'}, about ${input.words} words in all.`,
      settings: ctx.settings,
      items: ctx.items,
      inputs: [
        { name: 'book', source: `${ref.name} (whole)`, text: fullText(ref) },
        { name: 'formats', source: 'state formats', text: resource('templates/state.md').text },
        { name: 'limits', source: 'size limits', text: `In tokens: outline/book.md ${capFor(s, 'outline/book.md')}; ${act} ${capFor(s, act)}; state/key-facts.md ${capFor(s, 'state/key-facts.md')}; each character ${capFor(s, 'state/characters/x.md')}; each place ${capFor(s, 'state/world/x.md')}` },
      ],
    },
    { logDir: reader.logDir },
    (res) => {
      const found = parseFiles(res.text)
      const problems = ['outline/book.md', act].filter((f) => !found.has(f)).map((f) => `missing file ${f}`)
      for (const [path, content] of found) {
        if (!allowed.test(path)) problems.push(`unexpected file ${path}`)
        else problems.push(...checkWrite(s, path, content).filter((i) => i.severity === 'error').map((i) => `${path}: ${i.message}`))
        const copied = sharedRuns(content, fullText(ref), ctx.settings.maxSharedRun)
        if (copied.length) problems.push(`${path} copies the book's prose; state facts in your own words: ${copied.slice(0, 3).map((c) => `"${c}"`).join('; ')}`)
      }
      const before = s.readOr(act)
      s.write(act, found.get(act) ?? '')
      const missing = new Set<string>()
      for (const id of ids) {
        const beat = findBeat(s, id)
        if (!beat) problems.push(`${act} has no scene ${id}`)
        for (const c of beat?.tags.characters ?? []) if (!found.has(`state/characters/${slug(c)}.md`)) missing.add(`state/characters/${slug(c)}.md`)
        for (const p of beat?.tags.places ?? []) if (!found.has(`state/world/${p}.md`)) missing.add(`state/world/${p}.md`)
      }
      problems.push(...[...missing].map((f) => `a scene is tagged with ${f}, which is missing`))
      if (problems.length) {
        s.write(act, before)
        throw new AnswerError(problems.join('\n'))
      }
      return found
    },
  )
  for (const [path, content] of files) s.write(path, content)
  s.write('manuscript/order.md', '# Reading order\n')
  rmSync(join(s.root, 'history', 'start'), { recursive: true, force: true })
  cpSync(join(s.root, 'state'), join(s.root, 'history', 'start', 'state'), { recursive: true })
}

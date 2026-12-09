import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parse, stringify } from 'yaml'
import { DEFAULT_STORY_CONFIG, Story, TEMPLATE_DIR, checkName, parseBook, sharedRuns, splitPassages, findQuote } from '../../core/src/index.ts'
import { type ContextSet, type Edit, type Profile, applyEdits, parseProfile, resolveProfile, stringifyProfile } from './profiles.ts'

/** A reference text, or a written guideline, in the style being learned (SPEC §3). */
export interface Reference {
  name: string
  kind: 'text' | 'guideline'
  /** Left out of training: a benchmark, for example. Story setup may still read them. */
  exclude: number[]
  chapters: { number: number; text: string }[]
}

/** Text of the chapters training may use. */
export const trainingText = (r: Reference) => r.chapters.filter((c) => !r.exclude.includes(c.number)).map((c) => c.text).join('\n\n')
/** Every chapter, for copy checks and story setup. */
export const fullText = (r: Reference) => r.chapters.map((c) => c.text).join('\n\n')

/** Passages from across the training chapters, about `words` long each. A guideline is one passage. */
export function referencePassages(r: Reference, words = 350): string[] {
  if (r.kind === 'guideline') return [fullText(r)]
  return r.chapters.filter((c) => !r.exclude.includes(c.number)).flatMap((c) => splitPassages(c.text, words))
}

/** `n` items spread evenly across the list; `turn` shifts which ones, so later calls see others. */
export function spread<T>(list: T[], n: number, turn = 0): T[] {
  if (n <= 0 || !list.length) return []
  if (n >= list.length) return [...list]
  const step = list.length / n
  const offset = turn * Math.max(1, Math.floor(step / 2))
  return Array.from({ length: n }, (_, i) => list[(Math.floor(i * step) + offset) % list.length])
}

export interface HistoryEntry {
  at: string
  what: string
  /** The profile file before the change. */
  before: string
}

/** Work names are refs `works/<name>`; library profiles are plain names. */
const WORK_REF = /^works\/([a-z0-9][a-z0-9-]*)$/

/**
 * The folder holding profiles, references and works (SPEC §3):
 *   profiles/<name>/profile.yml, history.jsonl, training/
 *   references/<name>/meta.yml, chapters/ or guideline.md
 *   works/<name>/profile/, outline/, manuscript/, state/, takes/, log/
 *   archive/
 */
export class Library {
  readonly root: string
  readonly #cache = new Map<string, Profile>()

  constructor(root: string) {
    this.root = resolve(root)
  }

  ensure(): void {
    for (const d of ['profiles', 'references', 'works', 'archive']) mkdirSync(join(this.root, d), { recursive: true })
    if (!existsSync(this.#profileFile('base'))) this.createProfile('base', { description: 'The root of every profile. Holds settings that suit any book.' })
  }

  // ---- profiles ---------------------------------------------------------------------

  profileDir(ref: string): string {
    const work = ref.match(WORK_REF)?.[1]
    return work ? join(this.root, 'works', work, 'profile') : join(this.root, 'profiles', checkName(ref, 'profile'))
  }

  #profileFile(ref: string): string {
    return join(this.profileDir(ref), 'profile.yml')
  }

  profiles(): string[] {
    return this.#names('profiles').filter((n) => existsSync(this.#profileFile(n)))
  }

  hasProfile(ref: string): boolean {
    return existsSync(this.#profileFile(ref))
  }

  loadProfile(ref: string): Profile {
    const cached = this.#cache.get(ref)
    if (cached) return cached
    const file = this.#profileFile(ref)
    if (!existsSync(file)) throw new Error(`There is no profile "${ref}" (known: ${this.profiles().join(', ') || 'none'})`)
    const p = parseProfile(ref, readFileSync(file, 'utf8'))
    for (const parent of p.parents) if (WORK_REF.test(parent)) throw new Error(`Profile ${ref}: a work cannot be a parent (${parent})`)
    this.#cache.set(ref, p)
    return p
  }

  /** The profile and all it inherits, optionally with edits laid over it (a training candidate). */
  resolve(ref: string, overlay: Edit[] = []): ContextSet {
    if (!overlay.length) return resolveProfile(ref, (n) => this.loadProfile(n))
    const edited = applyEdits(this.loadProfile(ref), overlay)
    return resolveProfile(ref, (n) => (n === ref ? edited : this.loadProfile(n)))
  }

  /** Write a profile, keeping the old version so the change can be undone. Checks the result resolves and copies nothing. */
  saveProfile(ref: string, p: Profile, what: string): void {
    const file = this.#profileFile(ref)
    const before = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const text = stringifyProfile(p)
    parseProfile(ref, text)
    for (const parent of p.parents) if (WORK_REF.test(parent)) throw new Error(`Profile ${ref}: a work cannot be a parent (${parent})`)
    this.#cache.set(ref, p)
    try {
      const ctx = this.resolve(ref)
      // Children must still resolve too: editing parents can create contradictions.
      for (const child of this.#descendants(ref)) this.resolve(child)
      this.checkCopying(ctx)
    } catch (e) {
      this.#cache.delete(ref)
      throw e
    }
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
    if (before) appendFileSync(join(dirname(file), 'history.jsonl'), JSON.stringify({ at: new Date().toISOString(), what, before } satisfies HistoryEntry) + '\n')
    this.#cache.clear()
  }

  createProfile(name: string, o: { parents?: string[]; description?: string; reference?: string } = {}): void {
    checkName(name, 'profile')
    if (this.hasProfile(name)) throw new Error(`Profile "${name}" already exists`)
    for (const p of o.parents ?? []) this.loadProfile(p)
    this.saveProfile(name, { description: o.description ?? '', parents: o.parents ?? (name === 'base' ? [] : ['base']), ...(o.reference ? { reference: o.reference } : {}), settings: {}, items: {} }, 'created')
  }

  duplicateProfile(from: string, to: string): void {
    checkName(to, 'profile')
    if (this.hasProfile(to)) throw new Error(`Profile "${to}" already exists`)
    const p = this.loadProfile(from)
    this.saveProfile(to, structuredClone(p), `copied from ${from}`)
  }

  editProfile(ref: string, edits: Edit[], what: string): void {
    this.saveProfile(ref, applyEdits(this.loadProfile(ref), edits), what)
  }

  /** Change parents, reference, description or settings. */
  updateProfile(ref: string, change: Partial<Omit<Profile, 'items'>>, what: string): void {
    this.saveProfile(ref, { ...this.loadProfile(ref), ...change }, what)
  }

  history(ref: string): HistoryEntry[] {
    const file = join(this.profileDir(ref), 'history.jsonl')
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as HistoryEntry)
  }

  /** Undo the last change to a profile. Returns what was undone. */
  undo(ref: string): string {
    const entries = this.history(ref)
    const last = entries.pop()
    if (!last) throw new Error(`Profile ${ref} has no change to undo`)
    const dir = this.profileDir(ref)
    writeFileSync(join(dir, 'profile.yml'), last.before)
    writeFileSync(join(dir, 'history.jsonl'), entries.map((e) => JSON.stringify(e) + '\n').join(''))
    this.#cache.clear()
    return last.what
  }

  #descendants(ref: string): string[] {
    const all = [...this.profiles(), ...this.works().map((w) => `works/${w}`)].filter((n) => n !== ref)
    return all.filter((n) => {
      try {
        return resolveProfile(n, (x) => this.loadProfile(x)).chain.includes(ref)
      } catch {
        return true // A child that no longer resolves must be reported, so resolve it again to throw.
      }
    })
  }

  /**
   * SPEC §4: when the writer sees no reference, no item it keeps may share a run of
   * more than `maxSharedRun` words with it. Excerpts are exempt: they are shown only
   * when the writer may see excerpts, and must be word for word.
   */
  checkCopying(ctx: ContextSet): void {
    if (!ctx.reference || !this.hasReference(ctx.reference)) return
    const ref = this.reference(ctx.reference)
    const source = fullText(ref)
    for (const item of ctx.items) {
      if (item.fixed) continue
      if (item.excerpt && findQuote(source, item.excerpt).match === 'missing') throw new Error(`Item "${item.name}": its excerpt is not word for word in the reference ${ref.name}`)
      if (ctx.settings.referenceForWriter !== 'none') continue
      const copied = sharedRuns([item.text, ...item.examples.flatMap((e) => [e.before, e.after])].join('\n'), source, ctx.settings.maxSharedRun)
      if (copied.length) throw new Error(`Item "${item.name}" copies the reference's wording (more than ${ctx.settings.maxSharedRun} words in a row): ${copied.map((c) => `"${c}"`).join('; ')}`)
    }
  }

  // ---- references -------------------------------------------------------------------

  references(): string[] {
    return this.#names('references').filter((n) => existsSync(join(this.root, 'references', n, 'meta.yml')))
  }

  hasReference(name: string): boolean {
    return existsSync(join(this.root, 'references', name, 'meta.yml'))
  }

  /** Add a book (split into chapters) or a guideline. */
  addReference(name: string, text: string, o: { kind: 'text' | 'guideline'; exclude?: number[] }): Reference {
    const dir = join(this.root, 'references', checkName(name, 'reference'))
    if (existsSync(dir)) throw new Error(`Reference "${name}" already exists`)
    const chapters = o.kind === 'guideline' ? [{ number: 1, text: text.trim() }] : parseBook(text)
    const found = chapters.length ? chapters : [{ number: 1, text: text.trim() }]
    const missing = (o.exclude ?? []).find((n) => !found.some((c) => c.number === n))
    if (missing !== undefined) throw new Error(`There is no chapter ${missing} to leave out (found ${found.map((c) => c.number).join(', ')})`)
    mkdirSync(join(dir, 'chapters'), { recursive: true })
    for (const c of found) writeFileSync(join(dir, 'chapters', `${String(c.number).padStart(2, '0')}.md`), c.text + '\n')
    writeFileSync(join(dir, 'meta.yml'), stringify({ kind: o.kind, exclude: o.exclude ?? [] }))
    return this.reference(name)
  }

  reference(name: string): Reference {
    const dir = join(this.root, 'references', checkName(name, 'reference'))
    if (!existsSync(join(dir, 'meta.yml'))) throw new Error(`There is no reference "${name}" (known: ${this.references().join(', ') || 'none'})`)
    const meta = (parse(readFileSync(join(dir, 'meta.yml'), 'utf8')) ?? {}) as { kind?: string; exclude?: number[] }
    const chapters = readdirSync(join(dir, 'chapters'))
      .filter((f) => /^\d+\.md$/.test(f))
      .sort()
      .map((f) => ({ number: Number(f.slice(0, -3)), text: readFileSync(join(dir, 'chapters', f), 'utf8').replace(/\r\n/g, '\n').trim() }))
    return { name, kind: meta.kind === 'guideline' ? 'guideline' : 'text', exclude: meta.exclude ?? [], chapters }
  }

  // ---- works ------------------------------------------------------------------------

  works(): string[] {
    return this.#names('works').filter((n) => existsSync(join(this.root, 'works', n, 'profile', 'profile.yml')))
  }

  workDir(name: string): string {
    return join(this.root, 'works', checkName(name, 'work'))
  }

  createWork(name: string, o: { parents?: string[]; description?: string } = {}): Story {
    const dir = this.workDir(name)
    if (existsSync(dir)) throw new Error(`Work "${name}" already exists`)
    for (const p of o.parents ?? ['base']) this.loadProfile(p)
    cpSync(TEMPLATE_DIR, dir, { recursive: true })
    cpSync(join(dir, 'state'), join(dir, 'history', 'start', 'state'), { recursive: true })
    this.saveProfile(`works/${name}`, { description: o.description ?? '', parents: o.parents ?? ['base'], settings: {}, items: {} }, 'created')
    return this.story(name)
  }

  story(name: string): Story {
    const dir = this.workDir(name)
    if (!existsSync(dir)) throw new Error(`There is no work "${name}" (known: ${this.works().join(', ') || 'none'})`)
    return new Story(dir, DEFAULT_STORY_CONFIG)
  }

  /** Move a profile, reference or work to archive/. Refused while anything inherits from the profile. */
  archive(kind: 'profiles' | 'references' | 'works', name: string): string {
    const from = join(this.root, kind, checkName(name, kind.slice(0, -1)))
    if (!existsSync(from)) throw new Error(`There is no ${kind.slice(0, -1)} "${name}"`)
    if (kind === 'profiles') {
      const users = this.#descendants(name)
      if (users.length) throw new Error(`Profile ${name} is inherited by ${users.join(', ')}`)
    }
    const to = join(this.root, 'archive', kind, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    mkdirSync(dirname(to), { recursive: true })
    renameSync(from, to)
    this.#cache.clear()
    return to
  }

  #names(dir: string): string[] {
    const path = join(this.root, dir)
    if (!existsSync(path)) return []
    return readdirSync(path, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
  }
}


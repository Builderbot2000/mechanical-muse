import { readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync, statSync, rmSync } from 'node:fs'
import { join, dirname, relative, sep } from 'node:path'
import { loadProject, type ProjectInfo, type Settings } from './config.ts'
import { estimateTokens } from './tokens.ts'

export const SCENE_ID = /ch\d{2,}\/s\d{2,}[a-z]?/
export const SCENE_ID_G = /ch\d{2,}\/s\d{2,}[a-z]?/g

const ALIAS_LINE = /^alias:\s*(ch\d{2,}\/s\d{2,}[a-z]?)\s*$/

/** A novel project folder (one book). All paths are posix, relative to root. */
export class Project {
  readonly root: string
  readonly info: ProjectInfo
  readonly config: Settings
  private _order: string[] | undefined
  private _aliases: Map<string, string> | undefined

  constructor(root: string, settings?: Settings) {
    this.root = root
    this.info = loadProject(root)
    this.config = settings ?? this.info.settings
  }

  abs(rel: string): string {
    return join(this.root, ...rel.split('/'))
  }

  rel(abs: string): string {
    return relative(this.root, abs).split(sep).join('/')
  }

  exists(rel: string): boolean {
    return existsSync(this.abs(rel))
  }

  read(rel: string): string {
    return readFileSync(this.abs(rel), 'utf8').replace(/\r\n/g, '\n')
  }

  readOr(rel: string, fallback = ''): string {
    return this.exists(rel) ? this.read(rel) : fallback
  }

  write(rel: string, content: string): void {
    const p = this.abs(rel)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, content, 'utf8')
    if (rel.startsWith('manuscript/')) {
      this._order = undefined
      this._aliases = undefined
    }
  }

  /** Delete a file or folder (no error if missing). */
  remove(rel: string): void {
    rmSync(this.abs(rel), { recursive: true, force: true })
  }

  tokens(text: string): number {
    return estimateTokens(text, this.config.tokenMargin)
  }

  /** Files under a folder (recursive), posix-relative, sorted. */
  list(relDir: string, ext = '.md'): string[] {
    const base = this.abs(relDir)
    if (!existsSync(base)) return []
    const out: string[] = []
    const walk = (d: string) => {
      for (const name of readdirSync(d).sort()) {
        const p = join(d, name)
        if (statSync(p).isDirectory()) walk(p)
        else if (name.endsWith(ext)) out.push(this.rel(p))
      }
    }
    walk(base)
    return out
  }

  // ---- reading order and scene ids -------------------------------------------------

  /** Scene ids in reading order, from manuscript/order.md. */
  order(): string[] {
    if (this._order) return this._order
    const text = this.readOr('manuscript/order.md')
    const seen = new Set<string>()
    for (const line of text.split('\n')) {
      if (/^\s*#/.test(line)) continue
      const m = line.match(SCENE_ID)
      if (m && !seen.has(m[0])) seen.add(m[0])
    }
    this._order = [...seen]
    return this._order
  }

  /** alias id → canonical id, from `alias:` lines at the top of scene files. */
  aliases(): Map<string, string> {
    if (this._aliases) return this._aliases
    const map = new Map<string, string>()
    for (const file of this.list('manuscript')) {
      const m = file.match(/^manuscript\/(ch\d{2,}\/s\d{2,}[a-z]?)\.md$/)
      if (!m) continue
      for (const line of this.read(file).split('\n')) {
        const a = line.match(ALIAS_LINE)
        if (a) map.set(a[1], m[1])
        else if (line.trim() !== '') break
      }
    }
    this._aliases = map
    return map
  }

  /** Canonical scene id if the id or one of its aliases has a scene file, else undefined. */
  resolveScene(id: string): string | undefined {
    if (this.exists(`manuscript/${id}.md`)) return id
    const canonical = this.aliases().get(id)
    return canonical && this.exists(`manuscript/${canonical}.md`) ? canonical : undefined
  }

  sceneText(id: string): string {
    const canonical = this.resolveScene(id)
    if (!canonical) throw new Error(`Scene ${id} does not exist`)
    return this.read(`manuscript/${canonical}.md`)
      .split('\n')
      .filter((l) => !ALIAS_LINE.test(l))
      .join('\n')
      .trim()
  }

  /** Position in reading order, or -1. */
  position(id: string): number {
    const canonical = this.resolveScene(id) ?? id
    return this.order().indexOf(canonical)
  }

  /** Scenes strictly before `id` in reading order that have files. */
  scenesBefore(id: string): string[] {
    const order = this.order()
    const pos = order.indexOf(id)
    const prior = pos === -1 ? order : order.slice(0, pos)
    return prior.filter((s) => this.resolveScene(s))
  }

  previousScene(id: string): string | undefined {
    const prior = this.scenesBefore(id)
    return prior[prior.length - 1]
  }

  /** Last `words` words of the scene before `id` in reading order. */
  tail(id: string, words: number): { scene?: string; text: string } {
    const prev = this.previousScene(id)
    if (!prev) return { text: '' }
    const body = this.sceneText(prev).replace(/^#.*\n+/, '')
    const tokens = body.split(/(\s+)/)
    // tokens alternates word/space; walk from the end collecting `words` words
    let count = 0
    let i = tokens.length
    while (i > 0 && count < words) {
      i--
      if (tokens[i].trim() !== '') count++
    }
    const text = tokens.slice(i).join('').trim()
    return { scene: prev, text: i > 0 ? '…' + text : text }
  }
}

/** Slug for record file names: "Mara Velez" → "mara-velez". */
export function slug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

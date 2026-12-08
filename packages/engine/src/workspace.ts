import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { stringify } from 'yaml'
import { DEFAULT_SETTINGS, Project, TEMPLATE_DIR, checkName } from '../../core/src/index.ts'

/** The folder holding every project, preset and shared card. */
export class Workspace {
  readonly root: string
  constructor(root: string) {
    this.root = resolve(root)
  }

  /** Make the folders, and the default preset for the user to copy from. Existing files are left alone. */
  ensure(): void {
    for (const d of ['library/general', 'library/genre', 'library/voice', 'presets', 'projects', 'archive']) mkdirSync(join(this.root, d), { recursive: true })
    const preset = join(this.root, 'presets', 'default.yml')
    if (!existsSync(preset)) writeFileSync(preset, '# Every setting, at its default. Copy this file to make a preset.\n' + stringify(DEFAULT_SETTINGS, { aliasDuplicateObjects: false }))
  }

  projects(): string[] {
    return this.#names('projects', (e) => (e.isDirectory() ? e.name : undefined))
  }

  presets(): string[] {
    return this.#names('presets', (e) => (e.name.endsWith('.yml') ? e.name.slice(0, -'.yml'.length) : undefined))
  }

  open(name: string): Project {
    const root = this.#path(name)
    if (!existsSync(root)) throw new Error(`There is no project "${name}" (known: ${this.projects().join(', ') || 'none'})`)
    return new Project(root)
  }

  create(name: string): Project {
    const root = this.#path(name)
    if (existsSync(root)) throw new Error(`Project "${name}" already exists`)
    this.ensure()
    cpSync(TEMPLATE_DIR, root, { recursive: true })
    const file = join(root, 'project.yml')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^title: .*/m, `title: ${name}`))
    return new Project(root)
  }

  #path(name: string): string {
    return join(this.root, 'projects', checkName(name, 'project'))
  }

  #names(dir: string, pick: (e: { name: string; isDirectory(): boolean }) => string | undefined): string[] {
    const path = join(this.root, dir)
    if (!existsSync(path)) return []
    return readdirSync(path, { withFileTypes: true }).flatMap((e) => pick(e) ?? []).sort()
  }
}

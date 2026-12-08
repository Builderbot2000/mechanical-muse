import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Project } from './project.ts'

/** Repo root (…/mechanical-muse), found relative to this file. */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
export const PRESET_DIR = join(REPO_ROOT, 'preset')
export const TEMPLATE_DIR = join(REPO_ROOT, 'templates', 'novel')

/**
 * A role prompt or template: the project's override in `.longform/prompts/`
 * wins over the bundled `preset/` file.
 */
export function resource(project: Project, name: string): { source: string; text: string } {
  const override = `.longform/prompts/${name}`
  if (project.exists(override)) return { source: override, text: project.read(override) }
  const bundled = join(PRESET_DIR, ...name.split('/'))
  if (!existsSync(bundled)) throw new Error(`Missing prompt resource ${name} (looked in ${override} and ${bundled})`)
  return { source: `preset/${name}`, text: readFileSync(bundled, 'utf8').replace(/\r\n/g, '\n') }
}

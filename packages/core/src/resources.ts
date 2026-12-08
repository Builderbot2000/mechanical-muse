import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Project } from './project.ts'

/** Repo root (…/mechanical-muse), found relative to this file. */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
export const PROMPT_DIR = join(REPO_ROOT, 'prompts')
/** Fixed cards that ship with the engine, for any book. */
export const CARD_DIR = join(REPO_ROOT, 'cards')
export const TEMPLATE_DIR = join(REPO_ROOT, 'templates', 'novel')

/**
 * A role prompt or template: the project's own `prompts/` file wins
 * over the one that ships with the engine.
 */
export function resource(project: Project, name: string): { source: string; text: string } {
  const override = `prompts/${name}`
  if (project.exists(override)) return { source: `project ${override}`, text: project.read(override) }
  const bundled = join(PROMPT_DIR, ...name.split('/'))
  if (!existsSync(bundled)) throw new Error(`Missing prompt resource ${name} (looked in ${override} and ${bundled})`)
  return { source: `prompts/${name}`, text: readFileSync(bundled, 'utf8').replace(/\r\n/g, '\n') }
}

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

/** Repo root (…/mechanical-muse), found relative to this file. */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
export const PROMPT_DIR = join(REPO_ROOT, 'prompts')
/** Skeleton of a new work's story files. */
export const TEMPLATE_DIR = join(REPO_ROOT, 'templates', 'work')

/** A role prompt or template that ships with the engine, e.g. `writer.md` or `templates/brief.md`. */
export function resource(name: string): { source: string; text: string } {
  const path = join(PROMPT_DIR, ...name.split('/'))
  if (!existsSync(path)) throw new Error(`Missing prompt ${name} (looked in ${path})`)
  return { source: `prompts/${name}`, text: readFileSync(path, 'utf8').replace(/\r\n/g, '\n').trim() }
}

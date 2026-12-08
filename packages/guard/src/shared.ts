import { Project } from '../../core/src/index.ts'

/**
 * State shared between the host plugin (orchestrator) and the role plugins
 * mounted inside presets. Same process, possibly different module instances,
 * so it lives on globalThis.
 */
export interface LongformRunState {
  root?: string
  /** Scene currently being processed; write tools validate `as of:` against it. */
  scene?: string
}

const KEY = Symbol.for('mechanical-muse.longform')

export function runState(): LongformRunState {
  const g = globalThis as unknown as Record<symbol, LongformRunState>
  g[KEY] ??= {}
  return g[KEY]
}

export function projectFrom(configRoot?: string): Project {
  const root = configRoot || runState().root || process.env.LONGFORM_ROOT
  if (!root) throw new Error('Longform project root is not set (plugin config `root` or LONGFORM_ROOT)')
  return new Project(root)
}

/** Resolve a model-supplied project path, refusing anything outside the allowed folders. */
export function safeRel(project: Project, path: string, allowed: string[]): string {
  const rel = path.replace(/\\/g, '/').replace(/^\.?\//, '')
  if (rel.split('/').includes('..')) throw new Error(`Path "${path}" may not contain ..`)
  if (!allowed.some((a) => rel === a || rel.startsWith(a.endsWith('/') ? a : a + '/'))) {
    throw new Error(`Path "${path}" is outside what this role may access (${allowed.join(', ')})`)
  }
  return rel
}

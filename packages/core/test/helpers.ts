import { cpSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Project } from '../src/project.ts'

export const FIXTURE = fileURLToPath(new URL('./fixtures/salt-house', import.meta.url))

/** Read-only use of the fixture. */
export function fixture(): Project {
  return new Project(FIXTURE)
}

/** A throwaway copy for tests that write. */
export function fixtureCopy(): Project {
  const dir = mkdtempSync(join(tmpdir(), 'longform-'))
  cpSync(FIXTURE, dir, { recursive: true })
  return new Project(dir)
}

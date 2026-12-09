import { cpSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_STORY_CONFIG } from '../src/config.ts'
import { Story } from '../src/story.ts'

export const FIXTURE = fileURLToPath(new URL('./fixtures/salt-house', import.meta.url))

/** The fixture keeps a short timeline window, so archiving can be tested on four scenes. */
const CONFIG = { ...DEFAULT_STORY_CONFIG, timeline: { windowScenes: 2 } }

/** Read-only use of the fixture. */
export function fixture(): Story {
  return new Story(FIXTURE, CONFIG)
}

/** A throwaway copy for tests that write. */
export function fixtureCopy(): Story {
  const dir = mkdtempSync(join(tmpdir(), 'muse-'))
  cpSync(FIXTURE, dir, { recursive: true })
  return new Story(dir, CONFIG)
}

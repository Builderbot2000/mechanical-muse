import type { Story } from './story.ts'
import type { Issue } from './anchors.ts'
import { matchGlob } from './glob.ts'

export function capFor(story: Story, relPath: string): number | undefined {
  return Object.entries(story.config.caps).find(([glob]) => matchGlob(glob, relPath))?.[1]
}

/** G2: reject content over the path's hard limit, with a rewrite-to-fit message. */
export function checkCap(story: Story, relPath: string, content: string): Issue[] {
  const limit = capFor(story, relPath)
  if (limit === undefined) return []
  const tokens = story.tokens(content)
  if (tokens <= limit) return []
  const over = tokens - limit
  return [
    {
      severity: 'error',
      file: relPath,
      message:
        `${relPath} is ~${tokens} tokens; the limit is ${limit} (over by ~${over}, about ${Math.ceil(over * 4)} characters). ` +
        `Rewrite it to fit: compress, drop what is no longer current, or move resolved material to an archive file. Do not truncate mid-entry.`,
    },
  ]
}

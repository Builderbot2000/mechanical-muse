import type { Project } from './project.ts'
import type { Issue } from './anchors.ts'
import { matchGlob } from './glob.ts'

export function capFor(project: Project, relPath: string): number | undefined {
  return Object.entries(project.config.caps).find(([glob]) => matchGlob(glob, relPath))?.[1]
}

/** G2: reject content over the path's hard limit, with a rewrite-to-fit message. */
export function checkCap(project: Project, relPath: string, content: string): Issue[] {
  const limit = capFor(project, relPath)
  if (limit === undefined) return []
  const tokens = project.tokens(content)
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

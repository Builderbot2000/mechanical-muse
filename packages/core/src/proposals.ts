import type { Project } from './project.ts'

/**
 * The updater stages its changes under work/proposed/: whole files mirror
 * records/ paths, and `<file>.append` holds lines to append. Gate C shows the
 * author this diff; applying it is the only way records change.
 */
export interface Proposal {
  target: string
  kind: 'replace' | 'append'
  content: string
  previous: string
}

export function listProposals(project: Project): Proposal[] {
  return project.list('work/proposed', '').map((f) => {
    const rel = f.slice('work/proposed/'.length)
    const append = rel.endsWith('.append')
    const target = append ? rel.slice(0, -'.append'.length) : rel
    return { target, kind: append ? 'append' : 'replace', content: project.read(f), previous: project.readOr(target) }
  })
}

export function renderProposals(ps: Proposal[]): string {
  if (!ps.length) return 'No record changes proposed.'
  return ps
    .map((p) =>
      p.kind === 'append'
        ? `### ${p.target} (append)\n${p.content.trim()}`
        : `### ${p.target} (${p.previous ? 'rewrite' : 'new'})\n${p.content.trim()}`,
    )
    .join('\n\n')
}

export function applyProposals(project: Project): string[] {
  const applied: string[] = []
  for (const p of listProposals(project)) {
    const next = p.kind === 'append' ? p.previous.trimEnd() + '\n' + p.content : p.content
    project.write(p.target, next)
    applied.push(p.target)
  }
  return applied
}

import { type Issue, type Project, checkWrite, extractAnchors, renderIssues, validateAnchors } from '../../core/src/index.ts'
import type { Tool } from './agent.ts'

/** Resolve a model-supplied project path, refusing anything outside the allowed folders. */
export function safeRel(path: string, allowed: string[]): string {
  const rel = path.replace(/\\/g, '/').replace(/^\.?\//, '')
  if (rel.split('/').includes('..')) throw new Error(`Path "${path}" may not contain ..`)
  if (!allowed.some((a) => rel === a || rel.startsWith(a + '/'))) {
    throw new Error(`Path "${path}" is outside what this role may access (${allowed.join(', ')})`)
  }
  return rel
}

function failOnErrors(issues: Issue[]): void {
  const errors = issues.filter((i) => i.severity === 'error')
  if (errors.length) throw new Error(`Rejected. Fix and call again:\n${renderIssues(errors)}`)
}

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  if (typeof v !== 'string' || !v) throw new Error(`"${key}" must be a non-empty string`)
  return v
}

const object = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required })
const string = (description?: string) => ({ type: 'string', ...(description ? { description } : {}) })

/** Every tool an agent can be given, bound to one project and scene. An agent gets only those its settings name. */
export function allTools(project: Project, scene: string): Tool[] {
  const append = (name: string, target: string, description: string, lineRule: RegExp, example: string): Tool => ({
    name,
    description,
    parameters: object({ lines: { type: 'array', items: { type: 'string' } } }, ['lines']),
    run(args) {
      const { lines } = args
      if (!Array.isArray(lines) || !lines.every((l) => typeof l === 'string')) throw new Error('"lines" must be a list of strings')
      const bad = lines.filter((l) => !lineRule.test(l))
      if (bad.length) throw new Error(`Each line must look like: ${example}\nBad: ${bad.join(' | ')}`)
      failOnErrors(validateAnchors(project, lines.join('\n'), target))
      const staged = `work/proposed/${target}.append`
      project.write(staged, project.readOr(staged) + lines.join('\n') + '\n')
      return `Staged ${lines.length} line(s) for ${target}.`
    },
  })

  return [
    {
      name: 'read_project_file',
      description: 'Read a file of the novel project (manuscript/, records/, outline/). Use it to open source scenes before quoting them.',
      parameters: object({ path: string('Project-relative path, e.g. manuscript/ch02/s01.md') }, ['path']),
      run(args) {
        const rel = safeRel(str(args, 'path'), ['manuscript', 'records', 'outline'])
        if (!project.exists(rel)) throw new Error(`${rel} does not exist`)
        const body = project.read(rel)
        return body.length > 24000 ? body.slice(0, 24000) + '\n…[truncated]' : body
      },
    },
    {
      name: 'search_project',
      description: 'Case-insensitive regex search over manuscript/ and records/ (archives included). Returns up to 40 matching lines as path:line: text.',
      parameters: object({ pattern: string('Regular expression, e.g. "compass|needle"'), folder: string('manuscript or records (default both)') }, ['pattern']),
      run(args) {
        const pattern = str(args, 'pattern')
        let re: RegExp
        try {
          re = new RegExp(pattern, 'i')
        } catch (e) {
          throw new Error(`Invalid pattern: ${(e as Error).message}`)
        }
        const folders = args.folder ? [safeRel(str(args, 'folder'), ['manuscript', 'records'])] : ['manuscript', 'records']
        const hits: string[] = []
        for (const f of folders.flatMap((d) => project.list(d))) {
          project.read(f).split('\n').forEach((line, i) => {
            if (hits.length < 40 && re.test(line)) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 240)}`)
          })
        }
        return hits.length ? hits.join('\n') : 'No matches.'
      },
    },
    {
      name: 'write_brief',
      description: 'Write work/brief.md (the whole brief). Rejected if over the size limit or if any callback quote is not verbatim in its source scene.',
      parameters: object({ content: string('Complete brief in the template format') }, ['content']),
      run(args) {
        const content = str(args, 'content')
        const header = content.match(/^#\s*Brief:\s*(\S+)/m)?.[1]
        if (header !== scene) throw new Error(`The brief must start with "# Brief: ${scene}"`)
        failOnErrors(checkWrite(project, 'work/brief.md', content))
        project.write('work/brief.md', content)
        const callbacks = extractAnchors(content).filter((a) => a.quote).length
        return `Brief written (~${project.tokens(content)} tokens, ${callbacks} verified quotes).`
      },
    },
    // Record changes are staged under work/proposed/ and applied only after approval.
    {
      name: 'write_record',
      description:
        'Propose the full new content of one record: records/threads.md, records/characters/<name>.md or records/world/<topic>.md. Snapshots must be rewritten whole with as of: <this scene>.',
      parameters: object({ path: string(), content: string() }, ['path', 'content']),
      run(args) {
        const rel = safeRel(str(args, 'path'), ['records/threads.md', 'records/characters', 'records/world'])
        const content = str(args, 'content')
        const isSnapshot = rel.startsWith('records/characters/') || rel.startsWith('records/world/')
        failOnErrors(checkWrite(project, rel, content, isSnapshot ? { currentScene: scene } : {}))
        project.write(`work/proposed/${rel}`, content)
        return `Staged ${rel} for author approval.`
      },
    },
    append(
      'append_index',
      'records/index.md',
      'Propose new index lines (pointers only). Each quote must be copied exactly from the scene.',
      /^- \[(promise|secret|object|fact|motif|relationship|wound|rule|place)\] .+: ch\d{2,}\/s\d{2,}[a-z]?/,
      '- [object] what: chNN/sMM "exact phrase"',
    ),
    append('append_timeline', 'records/timeline.md', 'Propose new timeline lines.', /^- ch\d{2,}\/s\d{2,}[a-z]? \| .+ \| .+$/, '- chNN/sMM | in-story time | event'),
  ]
}

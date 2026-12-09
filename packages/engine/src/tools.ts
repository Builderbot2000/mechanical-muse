import { type Issue, type Story, checkWrite, extractAnchors, renderIssues, validateAnchors } from '../../core/src/index.ts'
import type { Tool } from './agent.ts'

/** Resolve a model-supplied story path, refusing anything outside the allowed folders. */
export function safeRel(path: string, allowed: string[]): string {
  const rel = path.replace(/\\/g, '/').replace(/^\.?\//, '')
  if (rel.split('/').includes('..')) throw new Error(`Path "${path}" may not contain ..`)
  if (!allowed.some((a) => rel === a || rel.startsWith(a + '/'))) throw new Error(`Path "${path}" is outside what this agent may access (${allowed.join(', ')})`)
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

/** The planner's tools: read and search the story, and write the brief. */
export function plannerTools(story: Story, scene: string): Tool[] {
  return [
    {
      name: 'read_story_file',
      description: 'Read a file of the story (manuscript/, state/, outline/). Open source scenes before quoting them.',
      parameters: object({ path: string('Story-relative path, e.g. manuscript/ch02/s01.md') }, ['path']),
      run(args) {
        const rel = safeRel(str(args, 'path'), ['manuscript', 'state', 'outline'])
        if (!story.exists(rel)) throw new Error(`${rel} does not exist`)
        const body = story.read(rel)
        return body.length > 24000 ? body.slice(0, 24000) + '\n…[cut]' : body
      },
    },
    {
      name: 'search_story',
      description: 'Case-insensitive regex search over manuscript/ and state/ (archives included). Up to 40 matching lines as path:line: text.',
      parameters: object({ pattern: string('Regular expression, e.g. "compass|needle"'), folder: string('manuscript or state (default both)') }, ['pattern']),
      run(args) {
        let re: RegExp
        try {
          re = new RegExp(str(args, 'pattern'), 'i')
        } catch (e) {
          throw new Error(`Invalid pattern: ${(e as Error).message}`)
        }
        const folders = args.folder ? [safeRel(str(args, 'folder'), ['manuscript', 'state'])] : ['manuscript', 'state']
        const hits: string[] = []
        for (const f of folders.flatMap((d) => story.list(d))) {
          story.read(f).split('\n').forEach((line, i) => {
            if (hits.length < 40 && re.test(line)) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 240)}`)
          })
        }
        return hits.length ? hits.join('\n') : 'No matches.'
      },
    },
    {
      name: 'write_brief',
      description: 'Write the whole brief. Rejected if over the size limit, if a quote is not word for word in its scene, or if a listed lore file does not exist.',
      parameters: object({ content: string('The complete brief, in the template format') }, ['content']),
      run(args) {
        const content = str(args, 'content')
        const header = content.match(/^#\s*Brief:\s*(\S+)/m)?.[1]
        if (header !== scene) throw new Error(`The brief must start with "# Brief: ${scene}"`)
        const missing = loreList(content).filter((p) => !story.exists(p))
        if (missing.length) throw new Error(`These lore files do not exist: ${missing.join(', ')}`)
        failOnErrors(checkWrite(story, 'work/brief.md', content))
        story.write('work/brief.md', content)
        return `Brief written (~${story.tokens(content)} tokens, ${extractAnchors(content).filter((a) => a.quote).length} verified quotes).`
      },
    },
  ]
}

/** State files a brief's "## Lore" section names, one per line. */
export function loreList(brief: string): string[] {
  const section = brief.match(/^##\s*Lore\s*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m)?.[1] ?? ''
  return [...section.matchAll(/(state\/[\w./-]+\.md)/g)].map((m) => safeRel(m[1], ['state']))
}

/** The record keeper's tools. Changes are staged under work/proposed/ and applied by code afterwards. */
export function keeperTools(story: Story, scene: string): Tool[] {
  const append = (name: string, target: string, description: string, lineRule: RegExp, example: string): Tool => ({
    name,
    description,
    parameters: object({ lines: { type: 'array', items: { type: 'string' } } }, ['lines']),
    run(args) {
      const { lines } = args
      if (!Array.isArray(lines) || !lines.every((l) => typeof l === 'string')) throw new Error('"lines" must be a list of strings')
      const bad = lines.filter((l) => !lineRule.test(l))
      if (bad.length) throw new Error(`Each line must look like: ${example}\nBad: ${bad.join(' | ')}`)
      failOnErrors(validateAnchors(story, lines.join('\n'), target))
      const staged = `work/proposed/${target}.append`
      story.write(staged, story.readOr(staged) + lines.join('\n') + '\n')
      return `Staged ${lines.length} line(s) for ${target}.`
    },
  })
  return [
    plannerTools(story, scene)[0],
    {
      name: 'write_state',
      description: 'Propose the full new content of one state file: state/threads.md, state/key-facts.md, state/characters/<name>.md or state/world/<topic>.md. Snapshots are rewritten whole with as of: <this scene>.',
      parameters: object({ path: string(), content: string() }, ['path', 'content']),
      run(args) {
        const rel = safeRel(str(args, 'path'), ['state/threads.md', 'state/key-facts.md', 'state/characters', 'state/world'])
        const content = str(args, 'content')
        const isSnapshot = rel.startsWith('state/characters/') || rel.startsWith('state/world/')
        failOnErrors(checkWrite(story, rel, content, isSnapshot ? { currentScene: scene } : {}))
        story.write(`work/proposed/${rel}`, content)
        return `Staged ${rel}.`
      },
    },
    append('append_index', 'state/index.md', 'Propose new index lines (pointers only). Each quote must be copied exactly from the scene.', /^- \[(promise|secret|object|fact|motif|relationship|wound|rule|place)\] .+: ch\d{2,}\/s\d{2,}[a-z]?/, '- [object] what: chNN/sMM "exact phrase"'),
    append('append_timeline', 'state/timeline.md', 'Propose new timeline lines.', /^- ch\d{2,}\/s\d{2,}[a-z]? \| .+ \| .+$/, '- chNN/sMM | in-story time | event'),
  ]
}

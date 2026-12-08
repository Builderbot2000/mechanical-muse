import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { checkWrite, renderIssues, extractAnchors, validateAnchors, type Issue } from '../../core/src/index.ts'
import { projectFrom, runState, safeRel } from './shared.ts'
import { appendFileSync } from 'node:fs'

/**
 * Mounted inside each role's agent preset. It (1) removes every inherited tool
 * with an empty allow-list, so the role sees only what it registers here, and
 * (2) registers the role's own validated tools.
 *
 *   drafter, continuity, style, reviser: no tools at all
 *   planner: read_project_file, search_project, write_brief
 *   updater: read_project_file, write_record, append_index, append_timeline (all staged for Gate C)
 *   launcher: keeps only longform_scene (headless test entry point)
 */
export const name = 'longform-role'
export const inject = ['tools', 'systemPrompt']

export interface Config {
  role: 'canon' | 'twin' | 'analyst' | 'composer' | 'evaluator' | 'launcher' | 'planner' | 'drafter' | 'continuity' | 'style' | 'reviser' | 'updater'
  root?: string
}

const text = (value: string) => [{ type: 'text' as const, text: value }]
const stringOutput = { schema: { type: 'string' as const }, render: (_a: unknown, v: string) => text(v) }

function fail(issues: Issue[]): never {
  throw new Error(`Rejected. Fix and call again:\n${renderIssues(issues.filter((i) => i.severity === 'error'))}`)
}

/** The tools each role may see and call. Everything else is denied. */
export const ROLE_TOOLS: Record<Config['role'], string[]> = {
  launcher: ['longform_scene', 'longform_experiment'],
  canon: [],
  twin: [],
  analyst: [],
  composer: [],
  evaluator: [],
  planner: ['read_project_file', 'search_project', 'write_brief'],
  updater: ['read_project_file', 'search_project', 'write_record', 'append_index', 'append_timeline'],
  drafter: [],
  continuity: [],
  style: [],
  reviser: [],
}

/**
 * Built-in and bundle tools known to dsh 0.2.3-alpha.4, denied up front because
 * some register after this preset is applied (and so are not yet in getAll()).
 */
const KNOWN_TOOLS = [
  'bash', 'pwsh', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'read_image', 'str_replace_editor',
  'web_fetch', 'web_search', 'skill', 'subagent', 'subagent_fork', 'send_message', 'list_agents', 'wait_agent',
  'workflow', 'todo_write', 'get_goal', 'create_goal', 'update_goal', 'exit_plan_mode', 'ask_user',
  'job_kill', 'job_list', 'job_output', 'terminal', 'present', 'longform_scene', 'longform_experiment',
]

/**
 * Why `deny` rather than `allow: []`: dsh applies a preset's plugins once, into a
 * preset layer that each child then inherits from. Seen from the child, the
 * tools registered here are inherited too, so an allow-list in the same layer
 * would hide them (observed: the planner got zero tools). And `allow` may only
 * name tools that already exist, which longform_scene does not when the launcher
 * preset is applied. A deny-list of everything else avoids both problems; the
 * scope guard below backs it up for tools registered later.
 */
export function apply(ctx: Context, config: Config) {
  const debug = (line: string) => {
    if (process.env.LONGFORM_DEBUG_LOG) appendFileSync(process.env.LONGFORM_DEBUG_LOG, `[role ${config.role}] ${line}
`)
  }
  const mine = new Set(ROLE_TOOLS[config.role])
  try {
    const inherited = ctx.tools.getAll().map((t) => t.name)
    const deny = [...new Set([...inherited, ...KNOWN_TOOLS])].filter((n) => !mine.has(n) && n !== 'run_code')
    ctx.tools.restrict({ deny })
    ctx.tools.guard((exec) => (mine.has(exec.name) ? undefined : `Tool ${exec.name} is not available to the Longform ${config.role}.`))
    if (config.role !== 'launcher') keepOnlyTask(ctx)
    if (config.role === 'planner' || config.role === 'updater') registerReadTools(ctx, config)
    if (config.role === 'planner') registerPlannerTools(ctx, config)
    if (config.role === 'updater') registerUpdaterTools(ctx, config)
    debug(`applied; denied ${deny.length} inherited tool(s)`)
  } catch (e) {
    debug(`FAILED: ${(e as Error).stack ?? e}`)
    throw e
  }
}

/**
 * Session facts dsh marks `required`: they survive the persona's
 * includeRuntimeContext: false and are re-added after agent/pre-step. A scoped
 * entry of the same name shadows the global one, and empty text renders nothing.
 */
const REQUIRED_CONTEXTS = ['working-directory:current', 'subagent:identity', 'tool-environment:current']

interface StepMessage {
  source: { kind: string }
  content: readonly { type: string; text?: string }[]
}
type StepDecision = { kind: 'reject' } | { kind: 'enter'; messages: StepMessage[] }
interface PreStepEvents {
  on(event: 'agent/pre-step', fn: (payload: unknown, next: () => Promise<StepDecision>) => Promise<StepDecision>, options: { prepend: boolean }): unknown
}

/**
 * Admit only the orchestrator's task message. dsh plugins append reminders
 * (session info, send_message instructions, the skills catalog) to each step's
 * new messages; `prepend` makes this the outermost listener, so it sees the
 * final list. An allow-list by source, so reminders added by future plugins are
 * dropped too. Also strips dsh's "Agent lead sent a message: " prefix block.
 */
function keepOnlyTask(ctx: Context) {
  const { systemPrompt } = ctx as unknown as { systemPrompt: { context(entry: { name: string; order: number; text: string }): unknown } }
  for (const name of REQUIRED_CONTEXTS) systemPrompt.context({ name, order: 0, text: '' })
  ;(ctx as unknown as PreStepEvents).on(
    'agent/pre-step',
    async (_payload, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      const messages = decision.messages
        .filter((m) => m.source.kind === 'agent-message')
        .map((m) => (/^Agent .+ sent a message: $/.test(m.content[0]?.text ?? '') ? { ...m, content: m.content.slice(1) } : m))
      return { ...decision, messages }
    },
    { prepend: true },
  )
}

function registerReadTools(ctx: Context, config: Config) {
  const readable = ['manuscript', 'records', 'outline']
  ctx.tools.register(
    defineTool({
      name: 'read_project_file',
      description: 'Read a file of the novel project (manuscript/, records/, outline/). Use it to open source scenes before quoting them.',
      parameters: { path: { type: 'string', required: true, description: 'Project-relative path, e.g. manuscript/ch02/s01.md' } },
      output: stringOutput,
      async execute(args) {
        const project = projectFrom(config.root)
        const rel = safeRel(project, args.path, readable)
        if (!project.exists(rel)) throw new Error(`${rel} does not exist`)
        const body = project.read(rel)
        return body.length > 24000 ? body.slice(0, 24000) + '\n…[truncated]' : body
      },
    }),
  )
  ctx.tools.register(
    defineTool({
      name: 'search_project',
      description: 'Case-insensitive regex search over manuscript/ and records/ (archives included). Returns up to 40 matching lines as path:line: text.',
      parameters: {
        pattern: { type: 'string', required: true, description: 'Regular expression, e.g. "compass|needle"' },
        folder: { type: 'string', description: 'manuscript or records (default both)' },
      },
      output: stringOutput,
      async execute(args) {
        const project = projectFrom(config.root)
        let re: RegExp
        try {
          re = new RegExp(args.pattern, 'i')
        } catch (e) {
          throw new Error(`Invalid pattern: ${(e as Error).message}`)
        }
        const folders = args.folder ? [safeRel(project, args.folder, ['manuscript', 'records'])] : ['manuscript', 'records']
        const hits: string[] = []
        for (const f of folders.flatMap((d) => project.list(d))) {
          project.read(f).split('\n').forEach((line, i) => {
            if (hits.length < 40 && re.test(line)) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 240)}`)
          })
        }
        return hits.length ? hits.join('\n') : 'No matches.'
      },
    }),
  )
}

function registerPlannerTools(ctx: Context, config: Config) {
  ctx.tools.register(
    defineTool({
      name: 'write_brief',
      description:
        'Write work/brief.md (the whole brief). Rejected if over the size limit or if any callback quote is not verbatim in its source scene.',
      parameters: { content: { type: 'string', required: true, description: 'Complete brief in the template format' } },
      output: stringOutput,
      async execute(args) {
        const project = projectFrom(config.root)
        const scene = runState().scene
        const header = args.content.match(/^#\s*Brief:\s*(\S+)/m)?.[1]
        if (scene && header !== scene) throw new Error(`The brief must start with "# Brief: ${scene}"`)
        const issues = checkWrite(project, 'work/brief.md', args.content)
        if (issues.some((i) => i.severity === 'error')) fail(issues)
        project.write('work/brief.md', args.content)
        const callbacks = extractAnchors(args.content).filter((a) => a.quote).length
        return `Brief written (~${project.tokens(args.content)} tokens, ${callbacks} verified quotes).`
      },
    }),
  )
}

/** Updater writes are staged under work/proposed/ and applied only after Gate C. */
function registerUpdaterTools(ctx: Context, config: Config) {
  ctx.tools.register(
    defineTool({
      name: 'write_record',
      description:
        'Propose the full new content of one record: records/threads.md, records/characters/<name>.md or records/world/<topic>.md. Snapshots must be rewritten whole with as of: <this scene>.',
      parameters: {
        path: { type: 'string', required: true },
        content: { type: 'string', required: true },
      },
      output: stringOutput,
      async execute(args) {
        const project = projectFrom(config.root)
        const rel = safeRel(project, args.path, ['records/threads.md', 'records/characters', 'records/world'])
        const scene = runState().scene
        const isSnapshot = rel.startsWith('records/characters/') || rel.startsWith('records/world/')
        const issues = checkWrite(project, rel, args.content, isSnapshot && scene ? { currentScene: scene } : {})
        if (issues.some((i) => i.severity === 'error')) fail(issues)
        project.write(`work/proposed/${rel}`, args.content)
        return `Staged ${rel} for author approval.`
      },
    }),
  )
  const appendTool = (toolName: string, target: string, description: string, lineRule: RegExp, example: string) =>
    ctx.tools.register(
      defineTool({
        name: toolName,
        description,
        parameters: { lines: { type: 'array', items: { type: 'string' }, required: true } },
        output: stringOutput,
        async execute(args) {
          const project = projectFrom(config.root)
          const bad = args.lines.filter((l) => !lineRule.test(l))
          if (bad.length) throw new Error(`Each line must look like: ${example}\nBad: ${bad.join(' | ')}`)
          const issues = validateAnchors(project, args.lines.join('\n'), target)
          if (issues.some((i) => i.severity === 'error')) fail(issues)
          const staged = `work/proposed/${target}.append`
          project.write(staged, project.readOr(staged) + args.lines.join('\n') + '\n')
          return `Staged ${args.lines.length} line(s) for ${target}.`
        },
      }),
    )
  appendTool(
    'append_index',
    'records/index.md',
    'Propose new index lines (pointers only). Each quote must be copied exactly from the scene.',
    /^- \[(promise|secret|object|fact|motif|relationship|wound|rule|place)\] .+: ch\d{2,}\/s\d{2,}[a-z]?/,
    '- [object] what: chNN/sMM "exact phrase"',
  )
  appendTool(
    'append_timeline',
    'records/timeline.md',
    'Propose new timeline lines.',
    /^- ch\d{2,}\/s\d{2,}[a-z]? \| .+ \| .+$/,
    '- chNN/sMM | in-story time | event',
  )
}

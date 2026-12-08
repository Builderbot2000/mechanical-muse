import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Project, Role } from '../../core/src/index.ts'
import { runScene, STAGES, type PipelineHost, type RoleCallResult, type RoleUsage, type Stage } from './pipeline.ts'
import { loadInput, runExperiment } from './experiment.ts'
import { applyLimits, type RunLimits } from './limits.ts'
import { projectFrom, runState } from './shared.ts'

/**
 * Longform guard: host plugin. Registers the `longform_scene` tool, which runs
 * the per-scene pipeline. Every role runs as a fresh `spawn` child with its own
 * preset (`longform-<role>`): persona = role prompt, inherited tools removed,
 * model and output cap from .longform/config.yml. Only files pass between roles.
 */
export const name = 'longform-guard'
export const inject = ['tools', 'subagents']

export interface Config {
  /** Absolute path of the novel project folder. */
  root?: string
  /**
   * Deny every tool call that is not a Longform tool, for every agent in the
   * process. Headless/test patches set it so a preset that fails to mount can
   * never fall back to a fully-tooled agent.
   */
  failClosed?: boolean
  /** Experiment input file (absolute): registers longform_experiment instead of longform_scene. */
  experiment?: string
  /** Preset for the root agent. `dsh headless` ignores the registry's default preset, so the plugin selects it. */
  rootPreset?: string
  /** Hard spend limits for the whole process (headless/test patches). */
  limits?: RunLimits
}

/** Every tool a Longform agent may call. */
export const LONGFORM_TOOLS = new Set(['longform_scene', 'longform_experiment', 'read_project_file', 'search_project', 'write_brief', 'write_record', 'append_index', 'append_timeline'])

const text = (value: string) => [{ type: 'text' as const, text: value }]

// Minimal structural types for the dsh services we call (avoids deep type imports).
interface ContentBlockLike {
  type: string
  text?: string
}
interface ActivationLike {
  childId: string
  result: Promise<{ output: readonly ContentBlockLike[]; stopReason: string; diagnostic?: string }>
  dispose(): Promise<void>
}
interface SubagentsLike {
  startActivation(spec: Record<string, unknown>): Promise<ActivationLike>
}
interface UserQuestionsLike {
  ask(req: Record<string, unknown>): Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>
}
interface TokenUsageLike {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  reasoningTokens?: number
}
interface SessionEvents {
  on(
    event: 'session/event',
    fn: (session: { id: string }, event: { type: string; data: { usage?: TokenUsageLike } }) => void,
    options: { global: boolean },
  ): unknown
}
interface AgentLike {
  ctx: unknown
}
interface CreatedEvents {
  on(event: 'agent/created', fn: (payload: { agent: AgentLike }) => Promise<undefined>, options: { global: boolean }): unknown
}
interface AgentPresetsLike {
  composedPreset(ctx: unknown): string | undefined
  select(agent: AgentLike, preset: string): Promise<string>
}
interface ReflectLike {
  /** Read a provided service without declaring it in `inject` (undefined when absent). */
  get(name: string): unknown
}

export function apply(ctx: Context, config: Config) {
  if (config.limits) applyLimits(ctx, config.limits)
  if (config.root) runState().root = config.root
  const { rootPreset } = config
  if (rootPreset) {
    // Role children already have a preset here. A throw fails agent creation, so the run stops before any model call.
    ;(ctx as unknown as CreatedEvents).on(
      'agent/created',
      async ({ agent }) => {
        const presets = (ctx as unknown as { reflect: ReflectLike }).reflect.get('agentPresets') as AgentPresetsLike | undefined
        if (!presets) throw new Error('Longform: the agentPresets service is missing')
        if (presets.composedPreset(agent.ctx) === undefined) await presets.select(agent, rootPreset)
        return undefined
      },
      { global: true },
    )
  }
  if (config.failClosed) {
    ctx.tools.guard((exec) => (LONGFORM_TOOLS.has(exec.name) ? undefined : `Tool ${exec.name} is not available in Longform Author (fail-closed).`))
  }

  // Provider-reported token usage per session; a role child's id is its session id.
  const usageBySession = new Map<string, RoleUsage>()
  ;(ctx as unknown as SessionEvents).on(
    'session/event',
    (session, event) => {
      const u = event.type === 'assistant/message' ? event.data.usage : undefined
      if (!u) return
      const sum = usageBySession.get(session.id) ?? { calls: 0, input: 0, output: 0, cacheRead: 0, reasoning: 0 }
      sum.calls += 1
      sum.input += u.inputTokens
      sum.output += u.outputTokens
      sum.cacheRead += u.cacheReadTokens ?? 0
      sum.reasoning += u.reasoningTokens ?? 0
      usageBySession.set(session.id, sum)
    },
    { global: true },
  )

  const makeHost = (project: Project, exec: { agent?: unknown }, label: string): PipelineHost => {
    const parent = exec.agent
    if (!parent) throw new Error('Longform tools need a calling agent')
    const signal = (exec as unknown as { signal?: AbortSignal }).signal ?? new AbortController().signal
    const subagents = (ctx as unknown as { subagents: SubagentsLike }).subagents
    // Gates are optional in this plugin: headless/test runs use scripted gates and
    // never ask. Reading through `ctx.reflect` avoids a hard `inject` dependency on a
    // service that some hosts (SDK, ACP) do not provide.
    const questions = (ctx as unknown as { reflect: ReflectLike }).reflect.get('userQuestions') as UserQuestionsLike | undefined
    return {
      async runRole(role: string, prompt: string): Promise<RoleCallResult> {
        const m = project.config.models[role as Role] ?? project.config.models.drafter ?? {}
        const agentOptions: Record<string, unknown> = { maxTokens: project.config.maxOutputTokens[role as Role] ?? project.config.maxOutputTokens.drafter }
        if (m.provider && m.model) Object.assign(agentOptions, { provider: m.provider, model: m.model })
        if (m.reasoningEffort) agentOptions.reasoningEffort = m.reasoningEffort
        const started = Date.now()
        const act = await subagents.startActivation({
          provider: 'spawn',
          label: `longform ${role} ${label}`,
          agentPreset: `longform-${role}`,
          agentOptions,
          prompt: text(prompt),
          parent,
          signal,
          delivery: 'caller',
        })
        try {
          const res = await act.result
          const out = res.output.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('')
          return {
            text: out,
            childId: act.childId,
            stopReason: res.stopReason + (res.diagnostic ? ` (${res.diagnostic})` : ''),
            usage: usageBySession.get(act.childId),
            model: m.model,
            durationMs: Date.now() - started,
          }
        } finally {
          usageBySession.delete(act.childId)
          await act.dispose()
        }
      },
      async gate(gate, question, detail) {
        if (project.config.gates.mode === 'scripted') return true
        if (!questions) throw new Error(`Gate ${gate}: no way to ask the author in this interface (set gates.mode: scripted for tests)`)
        const answer = await questions.ask({
          questions: [
            {
              id: `gate-${gate}`,
              header: `Gate ${gate}`,
              question,
              detail,
              options: [{ label: 'Approve' }, { label: 'Stop' }],
              intent: { kind: 'plan-review', approve: 'Approve' },
            },
          ],
          agent: parent,
          signal,
        })
        return answer.answers[0]?.selected.includes('Approve') ?? false
      },
      log: (line) => {
        process.stderr.write(`[longform] ${line}\n`)
      },
    }
  }

  if (config.experiment) {
    const file = config.experiment
    ctx.tools.register(
      defineTool({
        name: 'longform_experiment',
        description: 'Run the experiment this process was started for.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
        timeoutMs: 6 * 60 * 60 * 1000,
        async execute(_args, exec) {
          const project = projectFrom(config.root)
          runState().root = project.root
          try {
            await runExperiment(project, loadInput(file), makeHost(project, exec, 'experiment'), (scene) => {
              runState().scene = scene
            })
          } catch (e) {
            process.stderr.write(`[longform] EXPERIMENT FAILED: ${(e as Error).stack}\n`)
            throw e
          }
          return 'Finished.'
        },
      }),
    )
    return
  }

  ctx.tools.register(
    defineTool({
      name: 'longform_scene',
      description:
        'Run the Longform Author pipeline for one scene: planner → brief (Gate A) → drafter → critics → reviser → Gate B → updater → Gate C. ' +
        'Optionally stop after a stage to limit spend.',
      parameters: {
        scene: { type: 'string', required: true, description: 'Scene id, e.g. ch01/s01' },
        stopAfter: { type: 'string', description: `Optional: ${STAGES.join(' | ')}` },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
      timeoutMs: 60 * 60 * 1000,
      async execute(args, exec) {
        const project = projectFrom(config.root)
        if (args.stopAfter && !STAGES.includes(args.stopAfter as Stage)) throw new Error(`stopAfter must be one of ${STAGES.join(', ')}`)
        const host = makeHost(project, exec, args.scene)
        runState().scene = args.scene
        runState().root = project.root
        try {
          return await runScene(project, args.scene, host, { stopAfter: args.stopAfter as Stage | undefined })
        } finally {
          runState().scene = undefined
        }
      },
    }),
  )
}

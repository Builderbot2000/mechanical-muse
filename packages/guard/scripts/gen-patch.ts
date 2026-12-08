/**
 * Generate the dsh patch for Longform Author from the role prompts in preset/.
 *
 *   node packages/guard/scripts/gen-patch.ts <novel-root> [--headless] [--stub] [--out <file>] [--max-calls 12] [--deadline-ms 300000]
 *
 * Writes packages/guard/longform.patch.yml: the host plugin row plus one agent
 * preset per role. Each preset = persona (the role prompt as the COMPLETE
 * system prompt, no runtime context) + the longform-role plugin (inherited
 * tools removed; the role's own validated tools). --headless also makes the
 * launcher preset the default, so `dsh headless` sessions can only call
 * longform_scene, pins the root agent to deepseek-flash at low reasoning effort,
 * turns on the fail-closed tool guard and the hard spend limits (src/limits.ts),
 * and turns off dsh's session-title model call, telemetry and session-log upload. --stub (implies --headless) mounts
 * the zero-cost stub model from test/stub-llm.ts and routes the root to it.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stringify } from 'yaml'

const here = fileURLToPath(new URL('.', import.meta.url))
const guardDir = resolve(here, '..')
const repo = resolve(guardDir, '..', '..')
const args = process.argv.slice(2)
const VALUE_FLAGS = ['--experiment', '--max-tokens', '--out', '--max-calls', '--deadline-ms']
const root = args.find((a, i) => !a.startsWith('--') && !VALUE_FLAGS.includes(args[i - 1]))
function positive(flag: string, fallback: number): number {
  if (!args.includes(flag)) return fallback
  const n = Number(args[args.indexOf(flag) + 1])
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${flag} needs a positive whole number`)
  return n
}
if (!root) {
  process.stderr.write('usage: gen-patch.ts <novel-root> [--headless]\n')
  process.exit(2)
}
const novelRoot = resolve(root).replace(/\\/g, '/')
const stub = args.includes('--stub')
const headless = stub || args.includes('--headless')
const outArg = args[args.indexOf('--out') + 1]
/**
 * Absolute file URL. Top-level patch rows are anchored beside the patch file by
 * the composer, but a preset's rows are resolved against the profile base
 * instead, so a relative `./src/...` never imports there.
 */
const plugin = (file: string) => pathToFileURL(join(guardDir, file)).href

const experiment = args.includes('--experiment') ? resolve(args[args.indexOf('--experiment') + 1]).replace(/\\/g, '/') : undefined

const LAUNCHER = experiment ? 'Call the longform_experiment tool exactly once. Then reply with the single word Done, whether it succeeded or failed.' : [
  'You start the Longform Author pipeline and nothing else.',
  'The user gives a scene id, optionally followed by a stage to stop after.',
  'Call the longform_scene tool exactly once with those arguments. Then reply with the single word Done, whether it succeeded or failed.',
  'Do not write any prose yourself, and do not call the tool a second time.',
].join(' ')

/** Experiment roles: no tools; prompt files under preset/. */
const EXTRA = { canon: 'experiment/canon.md', evaluator: 'experiment/evaluator.md', twin: 'voice/neutral-twin.md', analyst: 'voice/analyze.md', composer: 'voice/compose.md' }

const roles = ['planner', 'drafter', 'continuity', 'style', 'reviser', 'updater'] as const

function preset(id: string, order: number, persona: string, role: string) {
  return {
    id: `preset-longform-${id}`,
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: `longform-${id}`,
      name: `Longform ${id}`,
      description: `Longform Author role: ${id}`,
      order,
      plugins: [
        { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: persona, complete: true, includeRuntimeContext: false } },
        { id: 'longform-role', name: plugin('src/role.ts'), config: { role, root: novelRoot } },
      ],
    },
  }
}

const limits = {
  maxCalls: positive('--max-calls', 12),
  deadlineMs: positive('--deadline-ms', 300_000),
  defaultMaxTokens: 500,
  maxTokensPerCall: positive('--max-tokens', 4000),
  providers: [stub ? 'longform-stub' : 'deepseek-official'],
}

const rows = [
  ...(stub ? [{ id: 'longform-stub-llm', name: plugin('test/stub-llm.ts') }] : []),
  { id: 'longform-guard', name: plugin('src/index.ts'), config: { root: novelRoot, ...(experiment ? { experiment } : {}), ...(headless ? { failClosed: true, rootPreset: 'longform-launcher', limits } : {}) } },
  preset('launcher', 90, LAUNCHER, 'launcher'),
  ...roles.map((r, i) => preset(r, 91 + i, readFileSync(join(repo, 'preset', `${r}.md`), 'utf8').trim(), r)),
  ...(experiment ? Object.entries(EXTRA).map(([r, file], i) => preset(r, 97 + i, readFileSync(join(repo, 'preset', file), 'utf8').trim(), r)) : []),
]

const patch: unknown[] = [{ insert: rows }]
if (headless) {
  patch.push({ id: 'session-title-llm', disabled: true })
  patch.push({ id: 'session-telemetry-otel', disabled: true })
  patch.push({ id: 'session-log-deepseek', config: { enabled: false } })
  patch.push({ id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: 'longform-launcher' } })
  patch.push({
    id: 'agent-default-model',
    name: '@deepseek-ai/dsh-agent-default-model',
    config: stub ? { provider: 'longform-stub', model: 'stub' } : { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' },
  })
}

const out = outArg && args.includes('--out') ? resolve(outArg) : join(guardDir, stub ? 'longform.stub.patch.yml' : headless ? 'longform.headless.patch.yml' : 'longform.patch.yml')
writeFileSync(out, `# Generated by scripts/gen-patch.ts. Do not edit; edit preset/*.md and regenerate.\n${stringify(patch, { lineWidth: 0 })}`)
process.stdout.write(`Wrote ${out}\n`)

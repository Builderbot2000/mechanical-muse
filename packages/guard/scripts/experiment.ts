/**
 * Run an experiment: N independent, unattended replicates with a frozen harness.
 *
 *   node packages/guard/scripts/experiment.ts <input.yml> --stub              free: stub model, short
 *   node packages/guard/scripts/experiment.ts <input.yml> --spend [--runs 1]  PAID: DeepSeek's own API
 *
 * Every replicate starts from the empty novel template. Paid output is kept in runs/.
 */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { parse, stringify } from 'yaml'
import { genPatch, repo, runDsh } from './run-dsh.ts'

const args = process.argv.slice(2)
const value = (flag: string, fallback: number) => {
  if (!args.includes(flag)) return fallback
  const n = Number(args[args.indexOf(flag) + 1])
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${flag} needs a positive whole number`)
  return n
}
const stub = args.includes('--stub')
const spend = args.includes('--spend')
if (!args[0] || args[0].startsWith('--') || stub === spend) {
  process.stderr.write('usage: experiment.ts <input.yml> (--stub | --spend) [--runs 1] [--max-calls 400]\n--spend costs DeepSeek credits.\n')
  process.exit(2)
}
const file = resolve(args[0])
const runs = value('--runs', 1)
const maxCalls = value('--max-calls', 400)
const key = stub ? undefined : parseEnv(readFileSync(join(repo, '.env'), 'utf8')).DEEPSEEK_API_KEY
if (!stub && !key) throw new Error('DEEPSEEK_API_KEY is missing from .env')

/** Fingerprint of everything that shapes a run, to show the harness did not change between replicates. */
function harnessHash(): string {
  const h = createHash('sha256')
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) for (const f of readdirSync(p).sort()) walk(join(p, f))
    else h.update(p.slice(repo.length)).update(readFileSync(p))
  }
  for (const d of ['preset', 'templates', 'packages/core/src', 'packages/guard/src', 'packages/guard/scripts']) walk(join(repo, d))
  return h.update(readFileSync(file)).digest('hex').slice(0, 16)
}

const out = stub ? mkdtempSync(join(tmpdir(), 'longform-exp-')) : join(repo, 'runs', `experiment-${new Date().toISOString().replace(/[:.]/g, '-')}`)
mkdirSync(out, { recursive: true })
const raw = parse(readFileSync(file, 'utf8')) as Record<string, unknown>
const inputFile = join(out, 'input.yml')
const short = { maxScenes: 2, pairs: 2, calibrationPairs: 2, voicePassages: 3 }
writeFileSync(inputFile, stringify({ ...raw, source: resolve(dirname(file), String(raw.source)), ...(stub ? short : {}) }))

const model = stub ? { provider: 'longform-stub', model: 'stub' } : { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' }
const roles = ['planner', 'drafter', 'continuity', 'style', 'reviser', 'updater']
const config = {
  revisionRounds: 2,
  gates: { mode: 'scripted' },
  drafter: { tailWords: 400, maxExemplars: 3, targetWords: raw.sceneWords ?? 1200 },
  budgets: { drafter: 9000 },
  models: Object.fromEntries(roles.map((r) => [r, model])),
  maxOutputTokens: { ...Object.fromEntries(roles.map((r) => [r, 8000])), canon: 16000, composer: 12000 },
}

const hash = harnessHash()
const results: { run: number; pass: boolean; checks?: unknown; failed?: string }[] = []
for (let n = 1; n <= runs; n++) {
  if (harnessHash() !== hash) throw new Error('The harness changed during the experiment; stopping. All replicates must use the same one.')
  const dir = join(out, `run-${n}`)
  const novel = join(dir, 'novel')
  cpSync(join(repo, 'templates', 'novel'), novel, { recursive: true })
  writeFileSync(join(novel, '.longform', 'config.yml'), stringify(config))
  const patch = join(dir, 'patch.yml')
  const minutes = stub ? 5 : 120
  genPatch(novel, patch, [stub ? '--stub' : '--headless', '--experiment', inputFile, '--max-calls', String(maxCalls), '--max-tokens', '16000', '--deadline-ms', String(minutes * 60_000)])
  const extraEnv = stub ? { LONGFORM_STUB_LOG: join(dir, 'requests.jsonl') } : { DEEPSEEK_API_KEY: key }
  const run = runDsh(dir, novel, patch, 'Run the experiment.', extraEnv, (minutes + 1) * 60_000)
  writeFileSync(join(dir, 'stdout.txt'), run.stdout ?? '')
  writeFileSync(join(dir, 'stderr.txt'), run.stderr ?? '')
  const resultFile = join(novel, 'result.json')
  if (existsSync(resultFile)) {
    const r = JSON.parse(readFileSync(resultFile, 'utf8')) as { pass: boolean; checks: unknown }
    results.push({ run: n, pass: r.pass, checks: r.checks })
  } else results.push({ run: n, pass: false, failed: `no result (exit ${run.status ?? run.signal}); see stderr.txt` })
  writeFileSync(join(out, 'summary.json'), JSON.stringify({ harness: hash, results }, null, 2) + '\n')
}
process.stdout.write(`${JSON.stringify(results, null, 2)}\nHarness ${hash}. Kept in ${out}\n`)
process.exit(results.some((r) => r.failed) ? 1 : 0)

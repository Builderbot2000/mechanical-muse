/**
 * Zero-cost wiring test of the dsh plugin: runs `dsh headless` against the stub
 * model (test/stub-llm.ts) on a temp copy of examples/demo-novel. No API key is
 * passed to the child process, so nothing can reach a paid provider.
 *
 *   node packages/guard/scripts/wire-test.ts
 *
 * Checks: each role gets exactly its prompt and tools; the root cannot use a
 * non-Longform tool (fail-closed); stopAfter=drafter stops with brief + draft; spend limits
 * stop a runaway planner, a hanging call and a provider off the allow-list.
 */
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { copyDemo, genPatch, runDsh } from './run-dsh.ts'

const dir = mkdtempSync(join(tmpdir(), 'longform-wire-'))

function setup(name: string, flags: string[] = []) {
  const base = join(dir, name)
  mkdirSync(base)
  const novel = copyDemo(base)
  const cfg = join(novel, '.longform', 'config.yml')
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replace(/provider: [\w-]+, model: [\w-]+(, reasoningEffort: \w+)?/g, 'provider: longform-stub, model: stub'))
  const patch = join(base, 'stub.patch.yml')
  genPatch(novel, patch, ['--stub', ...flags])
  return { base, novel, patch, log: join(base, 'requests.jsonl') }
}
interface StubRequest { provider: string; maxTokens?: number; system: string; tools: string[]; messages: { role: string; text: string }[] }
const readRequests = (file: string): StubRequest[] =>
  existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as StubRequest) : []

const main = setup('main')
const novel = main.novel
const run = runDsh(main.base, novel, main.patch, 'PROBE ch01/s01 stopAfter=drafter', { LONGFORM_STUB_LOG: main.log }, 240_000)

const requests = readRequests(main.log)
const byRole = (prefix: string) => requests.filter((r) => r.system.startsWith(prefix))
const failures: string[] = []
const expect = (ok: boolean, what: string) => {
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${what}\n`)
  if (!ok) failures.push(what)
}

const planner = byRole('You are the planner')
const drafter = byRole('You are the drafter')
expect(run.status === 0, `dsh exited 0 (got ${run.status})`)
expect(planner.length > 0 && planner.every((r) => r.tools.sort().join() === 'read_project_file,search_project,write_brief'), 'planner sees only read_project_file, search_project, write_brief')
expect(drafter.length === 1 && drafter[0].tools.length === 0, 'drafter sees no tools')
expect(!requests.some((r) => r.system.startsWith('You are the continuity')), 'stopAfter=drafter: no critic ran')
const root = byRole('You start the Longform')
expect(root.length > 0 && root.every((r) => r.tools.join() === 'longform_scene'), 'launcher preset applies: root sees only longform_scene')
expect(root.some((r) => r.messages.some((m) => m.role === 'tool' && /write/.test(m.text) && /not available|unknown|not found/i.test(m.text))), 'root write call was denied')
expect(!existsSync(join(novel, 'probe.txt')), 'probe.txt was not written')
expect(existsSync(join(novel, 'work', 'brief.md')) && readFileSync(join(novel, 'work', 'brief.md'), 'utf8').includes('Brief: ch01/s01'), 'work/brief.md written through write_brief')
expect(existsSync(join(novel, 'work', 'draft.md')), 'work/draft.md written by the orchestrator')

// Attention: a role's first request is its prompt plus our task, nothing else.
const first = [planner.find((r) => !r.messages.some((m) => m.role === 'tool')), drafter[0]]
expect(first.every((r) => r?.messages.map((m) => m.role).join() === 'system,user'), 'roles receive exactly one system and one user message')
const roleText = [...planner, ...drafter].flatMap((r) => r.messages.map((m) => m.text)).join(' ')
expect(roleText.length > 0 && !/<system-reminder>|sent a message:|send_message|available_skills/.test(roleText), 'no dsh reminders, skills list or sender prefix reach a role')
const logFile = join(novel, '.longform', 'log', 'ch01-s01.json')
const runs = existsSync(logFile) ? (JSON.parse(readFileSync(logFile, 'utf8')) as { runs: { role: string; usage?: { calls: number; input: number } }[] }).runs : []
const used = (role: string) => runs.find((r) => r.role === role)?.usage
expect(used('planner')?.calls === planner.length && used('drafter')?.calls === 1 && used('drafter')!.input > 0, 'scene log records provider-reported usage per role')

// Spend limits.
expect(requests.every((r) => r.maxTokens !== undefined && r.maxTokens <= 4000), 'every model call carries an output cap')
expect(requests.some((r) => r.tools.includes('longform_scene')) && requests.filter((r) => r.tools.includes('longform_scene')).every((r) => r.maxTokens === 500), 'launcher output is capped at 500 tokens')
expect(requests.every((r) => /^You (are the (planner|drafter)|start the Longform)/.test(r.system)), 'no hidden model calls (session title etc.)')

const runaway = setup('runaway')
const r1 = runDsh(runaway.base, runaway.novel, runaway.patch, 'ch01/s01 stopAfter=drafter', { LONGFORM_STUB_LOG: runaway.log, LONGFORM_STUB_MODE: 'runaway' }, 120_000)
const runawayCalls = readRequests(runaway.log).length
expect(runawayCalls === 12, `runaway planner stopped at 12 model calls (got ${runawayCalls})`)
expect(r1.status !== null && r1.status !== 0 && r1.stderr.includes('already made 12 model calls'), `runaway run ended by itself with an error (exit ${r1.status})`)

const hang = setup('hang', ['--deadline-ms', '8000'])
const r2 = runDsh(hang.base, hang.novel, hang.patch, 'ch01/s01 stopAfter=drafter', { LONGFORM_STUB_LOG: hang.log, LONGFORM_STUB_MODE: 'hang' }, 60_000)
expect(r2.status === 124 && readRequests(hang.log).length > 1, `deadline ended a hanging run (exit ${r2.status})`)

// A provider off the allow-list: this run allows only deepseek-official, but the models are the stub.
const foreign = setup('foreign')
writeFileSync(foreign.patch, readFileSync(foreign.patch, 'utf8').replace(/(providers:\s*\n\s*- )longform-stub/, '$1deepseek-official'))
const r3 = runDsh(foreign.base, foreign.novel, foreign.patch, 'ch01/s01 stopAfter=drafter', { LONGFORM_STUB_LOG: foreign.log }, 60_000)
expect(readRequests(foreign.log).length === 0 && r3.stderr.includes('provider longform-stub is not allowed'), 'a provider off the allow-list is refused before sending')

if (failures.length) {
  process.stdout.write(`\n${failures.length} failure(s). Artifacts kept in ${dir}\n${run.stderr.slice(-2000)}\n`)
  process.exit(1)
}
rmSync(dir, { recursive: true, force: true })
process.stdout.write('\nWiring OK (no API calls made).\n')

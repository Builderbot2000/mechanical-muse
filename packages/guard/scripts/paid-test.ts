/**
 * One PAID run on DeepSeek's own API: scene ch01/s01 of a copy of the demo
 * novel, stopping after the drafter. Refuses to start without --spend.
 * Limits: 12 model calls, 5 minutes (src/limits.ts). Output is kept in runs/.
 *
 *   node packages/guard/scripts/paid-test.ts --spend
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { copyDemo, genPatch, repo, runDsh } from './run-dsh.ts'

if (!process.argv.includes('--spend')) {
  process.stderr.write('This run costs DeepSeek credits. Pass --spend to confirm.\n')
  process.exit(2)
}
const key = parseEnv(readFileSync(join(repo, '.env'), 'utf8')).DEEPSEEK_API_KEY
if (!key) throw new Error('DEEPSEEK_API_KEY is missing from .env')

const dir = join(repo, 'runs', new Date().toISOString().replace(/[:.]/g, '-'))
mkdirSync(dir, { recursive: true })
const novel = copyDemo(dir)
const patch = join(dir, 'headless.patch.yml')
genPatch(novel, patch, ['--headless'])
// The in-process deadline is 5 minutes; this outer timeout covers startup too.
const run = runDsh(dir, novel, patch, 'Scene ch01/s01, stopAfter=drafter', { DEEPSEEK_API_KEY: key }, 330_000)
writeFileSync(join(dir, 'stdout.txt'), run.stdout ?? '')
writeFileSync(join(dir, 'stderr.txt'), run.stderr ?? '')
process.stdout.write(`dsh exit: ${run.status ?? run.signal}\n${(run.stderr ?? '').split('\n').filter((l) => /\[longform\]|LIMIT|→|Total/.test(l)).join('\n')}\nKept in ${dir}\n`)
process.exit(run.status ?? 1)

/** Shared by wire-test and paid-test: copy the demo novel, generate a patch, run dsh headless in isolation. */
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'

export const repo = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')

/** Copy examples/demo-novel (without the local voice samples) to dir/novel. */
export function copyDemo(dir: string): string {
  const novel = join(dir, 'novel')
  cpSync(join(repo, 'examples', 'demo-novel'), novel, { recursive: true })
  rmSync(join(novel, 'style', 'samples'), { recursive: true, force: true })
  return novel
}

export function genPatch(novel: string, out: string, flags: string[]) {
  execFileSync(process.execPath, [join(repo, 'packages/guard/scripts/gen-patch.ts'), novel, ...flags, '--out', out], { stdio: 'inherit' })
}

/** Runs dsh directly under node (no shell), so a timeout kills dsh itself. No secret or endpoint override is inherited. */
export function runDsh(dir: string, novel: string, patch: string, task: string, extraEnv: NodeJS.ProcessEnv, timeout: number) {
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true })
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const k of Object.keys(env)) if (/API_KEY|TOKEN|SECRET|^DEEPSEEK_|^DSH_|^LONGFORM_|^NODE_OPTIONS$/i.test(k)) delete env[k]
  Object.assign(env, { DSH_HOME: home, DSH_TELEMETRY_MODE: 'DISABLED' }, extraEnv)
  const pkgDir = join(repo, 'node_modules', '@deepseek-ai', 'dsh')
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { bin: string | Record<string, string> }
  const bin = join(pkgDir, typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.dsh)
  return spawnSync(process.execPath, [bin, '--profile', 'headless', '--patch', patch, task], {
    cwd: novel, env, encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024,
  })
}

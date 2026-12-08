#!/usr/bin/env node
import { cpSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseEnv } from 'node:util'
import {
  AGENTS,
  type AgentName,
  Project,
  REPO_ROOT,
  TEMPLATE_DIR,
  archiveThreads,
  archiveTimeline,
  buildProfile,
  checkName,
  checkWrite,
  compareToProfile,
  delta,
  lintProject,
  loadProfile,
  logOdds,
  modesFromBrief,
  parseBanned,
  parseBook,
  renderBandReport,
  renderDossier,
  renderIssues,
  runFilter,
  scout,
  splitPassages,
} from '../../core/src/index.ts'
import { DeepSeekClient } from './client.ts'
import { EXPERIMENT_STAGES, type ExperimentStage, loadInput, report, runReplicate, usedSoFar } from './experiment.ts'
import { Limiter } from './limits.ts'
import type { Host } from './order.ts'
import { buildPacket, renderPacket } from './packet.ts'
import { addPassages, runPractice } from './practice.ts'
import { STAGES, type Stage, runScene } from './pipeline.ts'
import { Workspace } from './workspace.ts'

const HELP = `muse: Mechanical Muse

Usage: muse [--workspace <dir>] [--project <name> | --root <dir>] <command> [args]

Workspace (default: workspace/ in the repo)
  new <name>                  create a project
  projects, presets           list them
  init <dir>                  create a project in any empty folder

Experiment (GOAL.md)
  experiment <input.yml> <run>   PAID with --spend: one unattended run, in runs/<input>/<run>; resumes if it exists
                                 (--as=name for another folder, --stop-after=${EXPERIMENT_STAGES.join('|')})

Project (--project, or --root for any folder; default: the current folder)
  preview <agent> <scene>     the exact packet an agent would get, free (--full, --json, --kinds=a,b)
                              agents: ${AGENTS.join(', ')}
  run <scene> --spend         PAID: write a scene with DeepSeek (--stop-after=${STAGES.join('|')})
  passages <book.txt>         add a book's passages to learn the voice from, free (--skip=1,2 leaves chapters out)
  practice --spend            PAID: learn the voice; DeepSeek writes the style guide
  lint                        validate every record, anchor, quote and size cap
  check <file> [--scene id]   validate one file as a write
  scout <scene>               print the scout's dossier for a scene
  archive                     move resolved threads and old timeline entries to archives
  filter <file> <patterns>    find phrases listed in a pattern file
  voice measure               build voice/profile.json from style/samples/
  voice report <file>         compare a text with the voice profile
  voice lexicon <author> <baseline>   distinctive words (log-odds)
`

function fail(msg: string): never {
  process.stderr.write(msg + '\n')
  process.exit(2)
}

async function ask(question: string, detail: string): Promise<boolean> {
  if (!process.stdin.isTTY) throw new Error(`${question} There is nobody to ask here; switch this stop off under approvals`)
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return /^y(es)?$/i.test((await rl.question(`\n${detail}\n\n${question} [y/N] `)).trim())
  } finally {
    rl.close()
  }
}

/** The only way to the paid API. */
function paidHost(maxOutput: number, maxCalls: number, minutes: number, flags: Map<string, string | true>): Host {
  if (flags.get('spend') !== true) fail(`This costs DeepSeek credits: at most ${maxCalls} calls in ${minutes} minutes. Add --spend to confirm.`)
  const env = join(REPO_ROOT, '.env')
  const key = (existsSync(env) && parseEnv(readFileSync(env, 'utf8')).DEEPSEEK_API_KEY) || fail('DEEPSEEK_API_KEY is missing from .env')
  const log = (line: string) => void process.stderr.write(line + '\n')
  const limiter = new Limiter({ maxCalls, deadlineMs: minutes * 60_000, maxTokensPerCall: maxOutput })
  return { client: new DeepSeekClient({ apiKey: key, limiter, log }), log, approve: (_what, q, detail) => ask(q, detail) }
}

async function main(argv: string[]) {
  const args = [...argv]
  let root = process.cwd()
  let workspace = new Workspace(join(REPO_ROOT, 'workspace'))
  let name: string | undefined
  const flags = new Map<string, string | true>()
  const positional: string[] = []
  while (args.length) {
    const a = args.shift()!
    if (a === '--root') root = resolve(args.shift() ?? fail('--root needs a directory'))
    else if (a === '--workspace') workspace = new Workspace(args.shift() ?? fail('--workspace needs a directory'))
    else if (a === '--project') name = args.shift() ?? fail('--project needs a name')
    else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=')
      if (v !== undefined) flags.set(k, v)
      else if (k === 'scene') flags.set(k, args.shift() ?? fail('--scene needs an id'))
      else flags.set(k, true)
    } else positional.push(a)
  }
  const [cmd, ...rest] = positional
  const out = (s: string) => void process.stdout.write(s.endsWith('\n') ? s : s + '\n')
  if (!cmd || cmd === 'help' || flags.has('help')) return out(HELP)
  if (cmd === 'init') {
    const dir = resolve(rest[0] ?? fail('init needs a directory'))
    if (existsSync(dir) && readdirSync(dir).length) fail(`${dir} is not empty`)
    cpSync(TEMPLATE_DIR, dir, { recursive: true })
    return out(`Created ${dir}\nNext: write outline/book.md and outline/acts/act-1.md.`)
  }
  if (cmd === 'new') return out(`Created ${workspace.create(rest[0] ?? fail('new needs a name')).root}`)
  if (cmd === 'projects') return out(workspace.projects().join('\n') || 'No projects yet.')
  if (cmd === 'presets') return out(workspace.presets().join('\n') || 'default')

  if (cmd === 'experiment') {
    const file = resolve(rest[0] ?? fail('experiment needs an input file'))
    const input = loadInput(file)
    const as = flags.get('as')
    const dir = join(REPO_ROOT, 'runs', checkName(typeof as === 'string' ? as : basename(file, '.yml'), 'experiment'), checkName(rest[1] ?? fail('experiment needs a run name, like r1'), 'run'))
    const stop = flags.get('stop-after')
    if (stop !== undefined && !EXPERIMENT_STAGES.includes(stop as ExperimentStage)) fail(`--stop-after must be one of: ${EXPERIMENT_STAGES.join(', ')}`)
    const left = input.maxCalls - usedSoFar(dir).calls
    if (left <= 0) fail(`This run has used all its ${input.maxCalls} calls.\n${report(dir)}`)
    const { client, log } = paidHost(32_000, left, input.minutes, flags)
    return out(await runReplicate(dir, input, { client, log }, stop as ExperimentStage | undefined))
  }

  const project = name ? workspace.open(name) : new Project(root)

  switch (cmd) {
    case 'lint': {
      const issues = lintProject(project)
      out(renderIssues(issues))
      if (issues.some((i) => i.severity === 'error')) process.exitCode = 1
      return
    }
    case 'check': {
      const file = rest[0] ?? fail('check needs a file')
      const rel = project.rel(resolve(file))
      const content = readFileSync(resolve(file), 'utf8').replace(/\r\n/g, '\n')
      const scene = flags.get('scene')
      // Validate as a fresh write: compare against nothing on disk except via --scene.
      const issues = checkWrite(project, rel, content, { previous: '', currentScene: typeof scene === 'string' ? scene : undefined })
      out(renderIssues(issues))
      if (issues.some((i) => i.severity === 'error')) process.exitCode = 1
      return
    }
    case 'scout': {
      out(renderDossier(scout(project, rest[0] ?? fail('scout needs a scene id'))))
      return
    }
    case 'context':
    case 'preview': {
      const agent = rest[0] as AgentName
      if (!AGENTS.includes(agent)) fail(`Unknown agent "${rest[0]}". Agents: ${AGENTS.join(', ')}`)
      const kinds = flags.get('kinds')
      const p = buildPacket(project, { agent, scene: rest[1] ?? fail('preview needs a scene id'), kinds: typeof kinds === 'string' ? kinds.split(',') : modesFromBrief(project.readOr('work/brief.md')) })
      if (!p.ok) fail(`Refused: ${p.reason}`)
      if (flags.has('json')) return out(JSON.stringify(p, null, 2))
      out(renderPacket(p))
      if (flags.has('full')) out(p.messages.map((m) => `\n===== ${m.role.toUpperCase()} =====\n${m.content}`).join('\n'))
      return
    }
    case 'passages': {
      const chapters = parseBook(readFileSync(resolve(rest[0] ?? fail('passages needs a text file')), 'utf8'))
      const given = flags.get('skip')
      if (given === true) fail('--skip needs chapter numbers, like --skip=1')
      const skip = given ? given.split(',').map(Number) : []
      const unknown = skip.find((n) => !chapters.some((c) => c.number === n))
      if (unknown !== undefined) fail(`There is no chapter ${unknown} to skip (found ${chapters.map((c) => c.number).join(', ') || 'none'})`)
      if (project.list('voice/passages').length) fail('This project already has passages in voice/passages; remove them first')
      const kept = chapters.filter((c) => !skip.includes(c.number))
      if (!kept.length) fail('No chapters found')
      return out(`Added ${addPassages(project, kept)} passages from chapter(s) ${kept.map((c) => c.number).join(', ')}${skip.length ? `; left out ${skip.join(', ')}` : ''}`)
    }
    case 'practice': {
      const { maxCalls, minutes } = project.config.limits.practice
      return out(JSON.stringify(await runPractice(project, paidHost(project.config.limits.maxOutput, maxCalls, minutes, flags))))
    }
    case 'run': {
      const scene = rest[0] ?? fail('run needs a scene id')
      const stop = flags.get('stop-after')
      if (stop !== undefined && !STAGES.includes(stop as Stage)) fail(`--stop-after must be one of: ${STAGES.join(', ')}`)
      const { maxCalls, minutes } = project.config.limits
      const res = await runScene(project, scene, paidHost(project.config.limits.maxOutput, maxCalls, minutes, flags), { stopAfter: stop as Stage | undefined })
      return out(JSON.stringify(res))
    }
    case 'filter': {
      const file = rest[0] ?? fail('filter needs a file and a pattern file')
      const hits = runFilter(readFileSync(resolve(file), 'utf8'), parseBanned(readFileSync(resolve(rest[1] ?? fail('filter needs a pattern file')), 'utf8')))
      out(hits.length ? hits.map((h) => `${file}:${h.line}:${h.column}  "${h.match}"  (${h.pattern})`).join('\n') : 'None found.')
      if (hits.length) process.exitCode = 1
      return
    }
    case 'archive': {
      const t = archiveThreads(project)
      const tl = archiveTimeline(project)
      out(`Threads archived: ${t.moved.join(', ') || 'none'}\nTimeline entries archived: ${tl.moved}`)
      return
    }
    case 'voice': {
      const sub = rest[0]
      if (sub === 'measure') {
        const samples = project.list('style/samples').filter((f) => !f.endsWith('README.md'))
        if (!samples.length) fail('No samples in style/samples/')
        const passages = samples.flatMap((f) => splitPassages(project.read(f)).map((text, i) => ({ id: `${f}#${i + 1}`, text })))
        const train = passages.filter((_, i) => i % 5 !== 4)
        const holdout = passages.filter((_, i) => i % 5 === 4)
        const profile = buildProfile(train.map((p) => p.text))
        project.write('voice/profile.json', JSON.stringify(profile, null, 2) + '\n')
        project.write('log/voice-holdout.json', JSON.stringify(holdout.map((p) => p.id), null, 2) + '\n')
        const realDeltas = holdout.map((p) => delta(p.text, profile))
        out(
          `Profile from ${train.length} passages (${profile.words} words); ${holdout.length} held out.\n` +
            (realDeltas.length
              ? `Held-out real passages: Delta mean ${(realDeltas.reduce((a, b) => a + b, 0) / realDeltas.length).toFixed(2)}. Generated text should land near this.`
              : 'Too few passages to hold any out; add more samples.'),
        )
        if (profile.words < 20000) out(`Warning: ${profile.words} words is thin. Aim for 20k+ (ideally 50k+) for reliable quirk detection.`)
        return
      }
      if (sub === 'report') {
        const profile = loadProfile(project) ?? fail('No voice/profile.json; run `muse voice measure` first')
        const text = readFileSync(resolve(rest[1] ?? fail('voice report needs a file')), 'utf8')
        out(renderBandReport(compareToProfile(text, profile), delta(text, profile)))
        return
      }
      if (sub === 'lexicon') {
        const a = readFileSync(resolve(rest[1] ?? fail('lexicon needs <author> <baseline>')), 'utf8')
        const b = readFileSync(resolve(rest[2] ?? fail('lexicon needs <author> <baseline>')), 'utf8')
        const lex = logOdds(a, b)
        const fmt = (e: { word: string; z: number; author: number; baseline: number }) =>
          `  ${e.word.padEnd(18)} z=${e.z.toFixed(2).padStart(6)}  author ${e.author}  baseline ${e.baseline}`
        out(['Author favours:', ...lex.slice(0, 25).map(fmt), '', 'Author avoids:', ...lex.slice(-25).reverse().map(fmt)].join('\n'))
        return
      }
      fail('voice subcommands: measure, report <file>, lexicon <author> <baseline>')
    }
    default:
      fail(`Unknown command "${cmd}".\n\n${HELP}`)
  }
}

main(process.argv.slice(2)).catch((e) => fail(e instanceof Error ? e.message : String(e)))

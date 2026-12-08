#!/usr/bin/env node
import { cpSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Project } from './project.ts'
import { ROLES, type Role } from './config.ts'
import { lintProject, checkWrite, renderIssues } from './lint.ts'
import { buildContext, renderManifest } from './context.ts'
import { scout, renderDossier } from './scout.ts'
import { parseBanned, runFilter } from './filter.ts'
import { archiveThreads, archiveTimeline } from './threads.ts'
import { TEMPLATE_DIR } from './resources.ts'
import { buildProfile, compareToProfile, delta, logOdds, renderBandReport, splitPassages } from './stylometry.ts'
import { loadProfile } from './voice.ts'

const HELP = `longform: Longform Author core CLI

Usage: longform [--root <dir>] <command> [args]

  init <dir>                  create a new novel project from the template
  lint                        validate every record, anchor, quote and size cap
  check <file> [--scene id]   validate one file as a write (caps, anchors, snapshot schema)
  scout <scene>               print the scout's dossier for a scene
  context <role> <scene>      print exactly what a role would see (--full for text, --json)
                              roles: ${ROLES.join(', ')}
  filter <file>               run the banned-pattern filter (voice/banned.md)
  archive                     move paid/dropped threads and old timeline entries to archives
  voice measure               build voice/profile.json from style/samples/ (holds out every 5th passage)
  voice report <file>         compare a text with the voice profile
  voice lexicon <author> <baseline>   distinctive words (log-odds), e.g. samples vs neutral twins
`

function fail(msg: string): never {
  process.stderr.write(msg + '\n')
  process.exit(2)
}

function main(argv: string[]) {
  const args = [...argv]
  let root = process.cwd()
  const flags = new Map<string, string | true>()
  const positional: string[] = []
  while (args.length) {
    const a = args.shift()!
    if (a === '--root') root = resolve(args.shift() ?? fail('--root needs a directory'))
    else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=')
      if (v !== undefined) flags.set(k, v)
      else if (k === 'scene') flags.set(k, args.shift() ?? fail('--scene needs an id'))
      else flags.set(k, true)
    } else positional.push(a)
  }
  const [cmd, ...rest] = positional
  if (!cmd || cmd === 'help' || flags.has('help')) {
    process.stdout.write(HELP)
    return
  }

  if (cmd === 'init') {
    const dir = resolve(rest[0] ?? fail('init needs a directory'))
    if (existsSync(dir) && readdirSync(dir).length) fail(`${dir} is not empty`)
    cpSync(TEMPLATE_DIR, dir, { recursive: true })
    process.stdout.write(`Created ${dir}\nNext: put the author's samples in style/samples/, write outline/book.md and outline/acts/act-1.md.\n`)
    return
  }

  const project = new Project(root)
  const out = (s: string) => process.stdout.write(s.endsWith('\n') ? s : s + '\n')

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
    case 'context': {
      const role = rest[0] as Role
      if (!ROLES.includes(role)) fail(`Unknown role "${rest[0]}". Roles: ${ROLES.join(', ')}`)
      const ctx = buildContext(project, role, rest[1] ?? fail('context needs a scene id'))
      if (flags.has('json')) out(JSON.stringify(ctx, null, 2))
      else {
        out(renderManifest(ctx))
        if (flags.has('full')) out('\n===== SYSTEM =====\n' + ctx.messages[0].content + '\n\n===== USER =====\n' + ctx.messages[1].content)
      }
      if (ctx.hardLimit && ctx.overBudget) {
        process.stderr.write(`Drafter context exceeds its hard limit (${ctx.totalTokens} > ${ctx.budget}).\n`)
        process.exitCode = 1
      }
      return
    }
    case 'filter': {
      const file = rest[0] ?? fail('filter needs a file')
      const text = readFileSync(resolve(file), 'utf8')
      const hits = runFilter(text, parseBanned(project.readOr(project.config.filter.bannedPath)))
      out(hits.length ? hits.map((h) => `${file}:${h.line}:${h.column}  "${h.match}"  (${h.pattern})`).join('\n') : 'No banned patterns.')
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
        project.write('.longform/voice-holdout.json', JSON.stringify(holdout.map((p) => p.id), null, 2) + '\n')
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
        const profile = loadProfile(project) ?? fail('No voice/profile.json; run `longform voice measure` first')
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

try {
  main(process.argv.slice(2))
} catch (e) {
  fail(e instanceof Error ? e.message : String(e))
}

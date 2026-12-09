import { readFileSync } from 'node:fs'
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type HostFactory, budgetFor } from './app.ts'
import { FourWayTest, VERSION_MEANING } from './fourway.ts'
import { Reader, setUpStory } from './inference.ts'
import type { Library } from './library.ts'
import type { Edit } from './profiles.ts'
import { type Host, listPackets, readPacket } from './run.ts'
import { type Round, Trainer } from './training.ts'

const UI = fileURLToPath(new URL('./ui/index.html', import.meta.url))

interface Job {
  id: number
  what: string
  state: 'running' | 'done' | 'failed' | 'stopped'
  log: string[]
  result?: unknown
  error?: string
  started: string
}

class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/**
 * The app (SPEC §6, §11): library, training, four-way test, reader, packets and
 * budget. It answers only to this computer. Paid actions need a host factory,
 * which the CLI gives only with --spend.
 */
export async function startServer(lib: Library, o: { port: number; hostFactory?: HostFactory; log?: (line: string) => void }): Promise<{ url: string; close: () => Promise<void> }> {
  const say = o.log ?? (() => {})
  let job: Job | undefined
  let jobs = 0
  let running: { stop: () => void } | undefined
  const readers = new Map<string, Reader>()
  const freeHost = (): Host => ({ client: undefined as never, log: say })

  const hostFor = (ref: string, logTo: string[]): Host => {
    if (!o.hostFactory) throw new HttpError(403, 'Paid actions are off. Restart the app with --spend to allow them')
    budgetFor(lib.root).check()
    return o.hostFactory(lib.resolve(ref).settings, (line) => {
      logTo.push(line)
      if (logTo.length > 400) logTo.splice(0, logTo.length - 400)
      say(line)
    })
  }

  /** One paid job at a time; the page polls /api/job. */
  const startJob = (what: string, ref: string, work: (host: Host, setStop: (f: () => void) => void) => Promise<unknown>): Job => {
    if (job?.state === 'running') throw new HttpError(409, `Busy: ${job.what}`)
    const j: Job = { id: ++jobs, what, state: 'running', log: [], started: new Date().toISOString() }
    const host = hostFor(ref, j.log)
    job = j
    work(host, (f) => (running = { stop: f }))
      .then((result) => Object.assign(j, { state: j.state === 'stopped' ? 'stopped' : 'done', result }))
      .catch((e) => Object.assign(j, { state: 'failed', error: (e as Error).message }))
      .finally(() => (running = undefined))
    return j
  }

  const reader = (name: string, host?: Host): Reader => {
    const r = readers.get(name) ?? new Reader(lib, name, host ?? freeHost())
    if (host) Object.assign(r, { host })
    readers.set(name, r)
    return r
  }

  /** What the page may see of a round: the A/B order stays hidden until the round is decided. */
  const showRound = (t: Trainer, r: Round) => {
    const blind = r.state === 'compare'
    return {
      ...r,
      shownFirst: blind ? undefined : r.shownFirst,
      drafts: r.scenes.map((id) => {
        const prompt = t.session().prompts.find((p) => p.id === id)
        if (blind) {
          const a = r.shownFirst[id]
          return { id, prompt: prompt?.text, A: t.draft(r.n, id, a), B: t.draft(r.n, id, a === 'before' ? 'after' : 'before') }
        }
        return { id, prompt: prompt?.text, before: t.draft(r.n, id, 'before'), after: t.draft(r.n, id, 'after') }
      }),
    }
  }

  const routes: Record<string, (q: URLSearchParams, b: Record<string, any>, res: ServerResponse) => unknown> = {
    'GET /api/state': () => ({
      profiles: lib.profiles(),
      references: lib.references(),
      works: lib.works(),
      budget: budgetFor(lib.root).state(),
      job,
      paid: Boolean(o.hostFactory),
    }),

    // ---- library
    'GET /api/profile': (q) => {
      const ref = need(q.get('ref'), 'ref')
      return { ref, profile: lib.loadProfile(ref), resolved: lib.resolve(ref), history: lib.history(ref).map((h) => ({ at: h.at, what: h.what })) }
    },
    'POST /api/profile/new': (_, b) => lib.createProfile(b.name, { parents: b.parents, reference: b.reference || undefined, description: b.description }),
    'POST /api/profile/copy': (_, b) => lib.duplicateProfile(b.from, b.to),
    'POST /api/profile/edit': (_, b) => lib.editProfile(b.ref, b.edits as Edit[], b.what ?? (b.edits as Edit[]).map((e) => `${e.op} ${e.name}`).join('; ')),
    'POST /api/profile/update': (_, b) => {
      const change: Record<string, unknown> = {}
      for (const k of ['parents', 'reference', 'description', 'settings']) if (k in b) change[k] = b[k] === '' ? undefined : b[k]
      lib.updateProfile(b.ref, change, `changed ${Object.keys(change).join(', ')}`)
    },
    'POST /api/profile/undo': (_, b) => ({ undone: lib.undo(b.ref) }),
    'POST /api/archive': (_, b) => ({ to: lib.archive(b.kind, b.name) }),
    'POST /api/reference/add': (_, b) => {
      const r = lib.addReference(b.name, b.text, { kind: b.kind === 'guideline' ? 'guideline' : 'text', exclude: b.exclude })
      return { chapters: r.chapters.length }
    },
    'POST /api/work/new': (_, b) => void lib.createWork(b.name, { parents: b.parents?.length ? b.parents : undefined }),

    // ---- training
    'GET /api/training': (q) => {
      const t = new Trainer(lib, need(q.get('ref'), 'ref'), freeHost())
      const f = new FourWayTest(t)
      return {
        session: t.session(),
        rounds: t.rounds().map((r) => showRound(t, r)),
        glossary: t.glossary(),
        finished: t.finished(),
        hasReference: Boolean(t.reference()),
        fourway: f.runs().map((r) => {
          const res = f.results(r.n)
          return {
            n: r.n,
            picks: r.picks,
            scenes: r.prompts.map((p) => ({ ...p, drafts: Object.keys(r.key[p.id] ?? {}).sort().map((letter) => ({ letter, text: f.draft(r.n, p.id, letter), version: res.done ? r.key[p.id][letter] : undefined })) })),
            results: res.done ? Object.entries(res.tally!).map(([v, c]) => ({ version: v, count: c, meaning: VERSION_MEANING[v as keyof typeof VERSION_MEANING] })) : undefined,
          }
        }),
      }
    },
    'POST /api/training/prompt': (_, b) => new Trainer(lib, b.ref, freeHost()).addPrompt(b.text, { heldBack: Boolean(b.heldBack) }),
    'POST /api/training/comment': (_, b) => void new Trainer(lib, b.ref, freeHost()).comment(Number(b.round), { scene: b.scene, quote: b.quote ?? '', text: b.text }),
    'POST /api/training/uncomment': (_, b) => void new Trainer(lib, b.ref, freeHost()).removeComment(Number(b.round), Number(b.index)),
    'POST /api/training/pick': (_, b) => void new Trainer(lib, b.ref, freeHost()).pick(Number(b.round), b.scene, b.choice),
    'POST /api/training/discard': (_, b) => void new Trainer(lib, b.ref, freeHost()).discard(Number(b.round)),
    'POST /api/fourway/pick': (_, b) => void new FourWayTest(new Trainer(lib, b.ref, freeHost())).pick(Number(b.n), b.scene, b.letter),
    'POST /api/training/job': (_, b) => {
      const ref = need(b.ref, 'ref')
      const n = Number(b.round)
      return startJob(`${b.action} · ${ref}`, ref, async (host, setStop) => {
        const t = new Trainer(lib, ref, host)
        setStop(() => (t.stopRequested = true))
        switch (b.action) {
          case 'prompts':
            return t.makePrompts()
          case 'round':
            return t.startRound('steered')
          case 'auto-round':
            return t.automaticRound()
          case 'propose':
            return t.propose(n)
          case 'answer':
            return t.answer(n, b.text)
          case 'approve':
            return t.approve(n, b.edits)
          case 'compare':
            return t.compare(n)
          case 'term':
            return t.checkTerm(n, b.edit)
          case 'check':
            return t.heldBackCheck()
          case 'train':
            return t.train(Number(b.rounds ?? 5))
          case 'prune':
            return t.prune(b.mode === 'automatic' ? 'automatic' : 'steered')
          case 'fourway':
            return new FourWayTest(t).start()
          default:
            throw new Error(`Unknown training action "${b.action}"`)
        }
      })
    },
    'GET /api/job': () => job,
    'POST /api/job/stop': () => {
      if (job?.state !== 'running') throw new HttpError(409, 'Nothing is running')
      running?.stop()
      job.state = 'stopped'
      return job
    },

    // ---- packets
    'GET /api/packets': (q) => listPackets(logDir(q)).toReversed(),
    'GET /api/packet': (q) => readPacket(logDir(q), need(q.get('file'), 'file')),

    // ---- reader
    'GET /api/work': (q) => {
      const r = reader(need(q.get('name'), 'name'))
      const next = r.nextScene()
      return {
        name: r.work,
        chapters: r.chapters(),
        flags: r.flags(),
        next,
        takes: r.takes(next),
        state: r.story.list('state'),
        handEdits: r.handEdits(),
      }
    },
    'GET /api/work/state': (q) => {
      const r = reader(need(q.get('name'), 'name'))
      const path = need(q.get('path'), 'path')
      if (!/^state\/[\w./-]+\.md$/.test(path) || path.includes('..')) throw new HttpError(400, 'Only state files')
      return { path, content: r.story.readOr(path) }
    },
    'POST /api/work/state': (_, b) => void reader(b.name).editState(b.path, b.content),
    'POST /api/work/release': (_, b) => void reader(b.name).releaseHandEdit(b.path),
    'POST /api/work/keep': (_, b) => {
      const r = reader(b.name, hostFor(`works/${b.name}`, []))
      r.keep(b.scene, Number(b.take), b.text)
    },
    'POST /api/work/replace': (_, b) => void reader(b.name).replace(b.scene, b.selection, b.replacement),
    'POST /api/work/edit': (_, b) => void reader(b.name).edit(b.scene, b.text),
    'POST /api/work/fork': (_, b) => void reader(b.name).fork(b.scene, b.as),
    'POST /api/work/clear-flags': (_, b) => void reader(b.name).clearFlags(b.scene),
    'POST /api/work/chapter': (_, b) => startJob(`write a chapter · ${b.name}`, `works/${b.name}`, (host) => reader(b.name, host).writeChapter({ scenes: Number(b.scenes ?? 3), direction: b.direction, newChapter: Boolean(b.newChapter) })),
    'POST /api/work/setup': (_, b) => startJob(`story setup · ${b.name}`, `works/${b.name}`, (host) => setUpStory(lib, b.name, host, { premise: b.premise, scenes: Number(b.scenes ?? 6), words: Number(b.words ?? 6000) })),
    'POST /api/work/recalculate': (_, b) => startJob(`recalculate · ${b.name}`, `works/${b.name}`, (host) => reader(b.name, host).recalculate(b.scene)),

    // ---- budget
    'POST /api/budget': (_, b) => {
      const budget = budgetFor(lib.root)
      if (b.limit !== undefined) budget.setLimit(Number(b.limit))
      if (b.warnAt !== undefined) budget.setWarnAt(Number(b.warnAt))
      if (b.prices) budget.setPrices(b.prices.model, { input: Number(b.prices.input), cached: Number(b.prices.cached), output: Number(b.prices.output) })
      return budget.state()
    },
  }

  /** Streams text as server-sent events while the writer writes. */
  const streams: Record<string, (b: Record<string, any>, send: (event: string, data: unknown) => void) => Promise<unknown>> = {
    'POST /api/work/continue': async (b, send) => {
      const r = reader(b.name, hostFor(`works/${b.name}`, []))
      return r.continue({ direction: b.direction, newChapter: Boolean(b.newChapter), onText: (t) => send('text', t) })
    },
    'POST /api/work/retry': async (b, send) => reader(b.name, hostFor(`works/${b.name}`, [])).retry(b.scene, { onText: (t) => send('text', t) }),
    'POST /api/work/revise': async (b, send) => ({ replacement: await reader(b.name, hostFor(`works/${b.name}`, [])).revise(b.scene, b.selection, b.instruction, { onText: (t) => send('text', t) }) }),
  }

  const logDir = (q: URLSearchParams) => {
    const work = q.get('work')
    if (work) return join(lib.workDir(work), 'log')
    return join(lib.profileDir(need(q.get('ref'), 'ref')), 'training')
  }

  const server = createServer(async (req, res) => {
    try {
      const port = (server.address() as AddressInfo).port
      // Refuse pages on other sites that point at this one (DNS rebinding, cross-site posts).
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host ?? '')) throw new HttpError(403, 'This app answers only to this computer')
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
      const key = `${req.method} ${url.pathname}`
      if (key === 'GET /') return void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(readFileSync(UI))
      if (req.method === 'POST' && !(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'Send JSON')
      const body = req.method === 'POST' ? await readJson(req) : {}
      if (streams[key]) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
        const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        try {
          send('done', await streams[key](body, send))
        } catch (e) {
          send('error', (e as Error).message)
        }
        return void res.end()
      }
      const route = routes[key]
      if (!route) throw new HttpError(404, `No such page: ${key}`)
      const result = await route(url.searchParams, body, res)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result ?? { ok: true }))
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 400
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (e as Error).message }))
      else res.end()
    }
  })
  await new Promise<void>((r) => server.listen(o.port, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    url,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  }
}

function need(v: string | null | undefined, what: string): string {
  if (!v) throw new HttpError(400, `Missing ${what}`)
  return v
}

async function readJson(req: IncomingMessage): Promise<Record<string, any>> {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 20_000_000) throw new HttpError(413, 'Too big')
  }
  try {
    const v = raw ? JSON.parse(raw) : {}
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error()
    return v
  } catch {
    throw new HttpError(400, 'The body must be a JSON object')
  }
}

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { startServer } from '../src/server.ts'
import { Trainer } from '../src/training.ts'
import { BOOK, tempLibrary, withFake } from './helpers.ts'

const post = (url: string, path: string, body: unknown) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const json = async (res: Response) => ({ status: res.status, body: await res.json() })

/** A raw request with any Host header, which fetch does not allow. */
const withHost = (url: string, host: string) =>
  new Promise<number>((resolve, reject) => {
    const u = new URL(url)
    request({ host: u.hostname, port: u.port, path: '/api/state', headers: { host } }, (res) => resolve(res.statusCode ?? 0)).on('error', reject).end()
  })

test('the app answers only to this computer, takes only JSON posts, and refuses paid actions without --spend', async (t) => {
  const lib = tempLibrary()
  const s = await startServer(lib, { port: 0 })
  t.after(s.close)
  assert.equal(await withHost(s.url, 'evil.example:80'), 403)
  assert.equal(await withHost(s.url, new URL(s.url).host), 200)
  assert.match(await (await fetch(s.url + '/')).text(), /Mechanical Muse/)
  const form = await fetch(s.url + '/api/profile/new', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=x' })
  assert.equal(form.status, 415)
  const st = await json(await fetch(s.url + '/api/state'))
  assert.deepEqual([st.body.paid, st.body.profiles], [false, ['base']])
  assert.equal((await json(await post(s.url, '/api/profile/new', { name: 'style' }))).status, 200)
  await post(s.url, '/api/profile/edit', { ref: 'style', edits: [{ op: 'set', name: 'pace', item: { text: 'Brisk.', for: ['writer'], nearTask: false, required: false, priority: 0, examples: [] } }] })
  const p = await json(await fetch(s.url + '/api/profile?ref=style'))
  assert.deepEqual(p.body.resolved.items.map((i: { name: string }) => i.name), ['minors', 'pace'])
  assert.equal((await json(await post(s.url, '/api/profile/undo', { ref: 'style' }))).body.undone, 'set pace')
  const paid = await json(await post(s.url, '/api/training/job', { ref: 'style', action: 'round' }))
  assert.deepEqual([paid.status, /Paid actions are off/.test(paid.body.error)], [403, true])
})

test('training through the app: a job runs, the blind comparison hides which draft is new, packets are viewable', async (t) => {
  const { lib, factory, fake } = await withFake(t)
  lib.addReference('book', BOOK, { kind: 'text', exclude: [1] })
  lib.createProfile('style', { reference: 'book' })
  new Trainer(lib, 'style', { client: undefined as never, log: () => {} }).addPrompt('Two strangers share an umbrella.')
  const s = await startServer(lib, { port: 0, hostFactory: factory })
  t.after(s.close)
  const run = async (body: object) => {
    await post(s.url, '/api/training/job', { ref: 'style', ...body })
    for (;;) {
      const j = (await json(await fetch(s.url + '/api/job'))).body
      if (j.state !== 'running') return j
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  assert.equal((await run({ action: 'round' })).state, 'done')
  await post(s.url, '/api/training/comment', { ref: 'style', round: 1, scene: 'p01', quote: 'said Rin', text: 'Fewer tags.' })
  await run({ action: 'propose', round: 1 })
  let tr = (await json(await fetch(s.url + '/api/training?ref=style'))).body
  const proposals = tr.rounds[0].proposals
  proposals[0].item.text = 'Leave most dialogue untagged.'
  assert.equal((await run({ action: 'approve', round: 1, edits: proposals })).state, 'done')
  tr = (await json(await fetch(s.url + '/api/training?ref=style'))).body
  const round = tr.rounds[0]
  assert.equal(round.state, 'compare')
  assert.equal(round.shownFirst, undefined)
  assert.ok(round.drafts[0].A && round.drafts[0].B && !('before' in round.drafts[0]))
  const newIsA = /untagged|dialogue-tags/.test(round.drafts[0].A)
  await post(s.url, '/api/training/pick', { ref: 'style', round: 1, scene: 'p01', choice: newIsA ? 'A' : 'B' })
  tr = (await json(await fetch(s.url + '/api/training?ref=style'))).body
  assert.equal(tr.rounds[0].result, 'kept')
  assert.ok(lib.resolve('style').items.some((i) => i.text === 'Leave most dialogue untagged.'))
  const packets = (await json(await fetch(s.url + '/api/packets?ref=style'))).body
  assert.deepEqual(packets.map((p: { agent: string }) => p.agent), ["writer", "evaluator", "writer"]) // newest first
  const one = (await json(await fetch(`${s.url}/api/packet?ref=style&file=${encodeURIComponent(packets[0].file)}`))).body
  assert.ok(one.messages.length === 2 && Array.isArray(one.included))
  assert.equal(fake.requests.length, 3)
})

test('reading through the app: Continue streams, Keep returns at once', async (t) => {
  const { lib, factory } = await withFake(t)
  lib.createWork('tale')
  const s = await startServer(lib, { port: 0, hostFactory: factory })
  t.after(s.close)
  const res = await post(s.url, '/api/work/continue', { name: 'tale' })
  assert.match(res.headers.get('content-type') ?? '', /event-stream/)
  const raw = await res.text()
  assert.ok((raw.match(/event: text/g) ?? []).length > 1)
  const done = JSON.parse(raw.match(/event: done\ndata: (.*)/)![1])
  assert.equal(done.scene, 'ch01/s01')
  assert.equal((await json(await post(s.url, '/api/work/keep', { name: 'tale', scene: 'ch01/s01', take: done.take.n }))).status, 200)
  const w = (await json(await fetch(s.url + '/api/work?name=tale'))).body
  assert.deepEqual([w.chapters[0].scenes[0].id, w.next], ['ch01/s01', 'ch01/s02'])
})

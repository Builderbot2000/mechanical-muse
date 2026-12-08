import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEFAULT_SETTINGS } from '../../core/src/index.ts'
import { loadCards, loadPassages } from '../src/cards.ts'
import { Workspace } from '../src/workspace.ts'

function setup() {
  const ws = new Workspace(mkdtempSync(join(tmpdir(), 'muse-')))
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(ws.root, path)), { recursive: true })
    writeFileSync(join(ws.root, path), text)
  }
  return { ws, put }
}

test('a new project works, and the default preset file matches the defaults', () => {
  const { ws } = setup()
  assert.deepEqual(ws.projects(), [])
  const p = ws.create('my-book')
  assert.deepEqual([ws.projects(), ws.presets()], [['my-book'], ['default']])
  assert.deepEqual(p.config, DEFAULT_SETTINGS)
  assert.throws(() => ws.create('my-book'), /already exists/)
  assert.throws(() => ws.open('other'), /no project "other" \(known: my-book\)/)
  for (const bad of ['../x', 'A b', '', '.']) assert.throws(() => ws.create(bad), /name must be/)
})

test('settings: the project wins over the preset, which wins over the defaults', () => {
  const { ws, put } = setup()
  ws.create('b')
  put('presets/quick.yml', 'rewrites: 1\npassages: 1\ncaps: { "records/**": 10 }\nagents: { writer: { model: x } }')
  put('projects/b/project.yml', 'preset: quick\nlevers: { rewrites: 0, targetWords: 900 }')
  const c = ws.open('b').config
  assert.deepEqual([c.rewrites, c.passages, c.targetWords, c.previousSceneWords], [0, 1, 900, 400])
  assert.deepEqual([c.agents.writer.model, c.agents.writer.maxInput], ['x', 16000])
  assert.equal(Object.keys(c.caps)[0], 'records/**')
  assert.equal(DEFAULT_SETTINGS.rewrites, 4, 'defaults are untouched')
})

test('misspelled or wrong settings are errors', () => {
  const { ws, put } = setup()
  ws.create('b')
  for (const [yml, want] of [
    ['levers: { rewrite: 1 }', /no setting "rewrite"/],
    ['levers: { agents: { drafter: {} } }', /no setting "agents.drafter"/],
    ['levers: { agents: { writer: { effort: medium } } }', /agents.writer.effort must be none, low, high, max/],
    ['levers: { rewrites: "2" }', /rewrites must be a number/],
    ['levers: { tiers: { voice: { on: no-thanks } } }', /tiers.voice.on must be a boolean/],
    ['levers: { agents: { writer: { tools: all } } }', /must be a list/],
    ['levers: { __proto__: { x: 1 } }', /no setting/],
    ['lever: {}', /no setting "lever"/],
    ['preset: nope', /no preset "nope"/],
    ['voice: ../../x', /voice name must be/],
  ] as const) {
    put('projects/b/project.yml', yml)
    assert.throws(() => ws.open('b'), want, yml)
  }
})

test('cards come from the project’s genre and voice only; its own voice card wins', () => {
  const { ws, put } = setup()
  ws.create('b')
  put('library/general/g.md', 'G')
  put('library/genre/mystery/m.md', 'M')
  put('library/genre/romance/r.md', 'R')
  put('library/voice/ann/rules.md', 'library')
  put('library/voice/ann/passages/dialogue/1.md', 'real')
  put('projects/b/voice/rules.md', 'own')
  put('projects/b/story/s.md', 'S')
  put('projects/b/project.yml', 'genre: mystery\nvoice: ann')
  const p = ws.open('b')
  assert.deepEqual(loadCards(p).map((c) => `${c.id}=${c.text}`).slice(1), ['general/g=G', 'genre/m=M', 'voice/rules=own', 'story/s=S'])
  assert.deepEqual([...loadPassages(p).keys()], ['dialogue'])
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scout } from '../src/scout.ts'
import { buildContext } from '../src/context.ts'
import { Project } from '../src/project.ts'
import { fixture, fixtureCopy, FIXTURE } from './helpers.ts'

test('scout gathers tagged records and only prior-scene passages', () => {
  const d = scout(fixture(), 'ch03/s01')
  assert.deepEqual(d.characters.map((c) => c.path), ['records/characters/teo.md', 'records/characters/mara-velez.md'])
  assert.deepEqual(d.places.map((c) => c.path), ['records/world/salt-house.md'])
  assert.deepEqual(d.threads.map((t) => t.id), ['T-001'])
  assert.ok(d.indexLines.some((l) => l.includes('[promise]')))
  assert.ok(d.passages.length > 0)
  assert.ok(d.passages.every((p) => !p.anchor.startsWith('ch03/')))
  // the compass scene appears once even though both an index line and %compass point to it
  assert.equal(d.passages.filter((p) => p.anchor.startsWith('ch01/s01')).length, 1)
  assert.deepEqual(d.missing, [])
})

test('scout does not see the future: scenes after the target are excluded', () => {
  const d = scout(fixture(), 'ch02/s01')
  assert.ok(d.passages.every((p) => ['ch01/s01', 'ch01/s02'].some((s) => p.anchor.startsWith(s))))
})

test('drafter context is exactly the allowlist', () => {
  const ctx = buildContext(fixture(), 'drafter', 'ch03/s01')
  const sources = [...ctx.system, ...ctx.user].map((p) => p.source)
  assert.deepEqual(sources, [
    'preset/drafter.md',
    'voice/rules.md',
    'voice/sensibility.md',
    'voice/techniques/description-place.md',
    'voice/exemplars/description-place/01.md',
    'work/brief.md',
    'tail of ch02/s02',
    'task',
  ])
  const all = ctx.messages.map((m) => m.content).join('\n')
  assert.doesNotMatch(all, /records\//)
  assert.doesNotMatch(all, /Pressure should rise/) // thread notes never reach the drafter
  assert.equal(ctx.hardLimit, true)
  assert.equal(ctx.overBudget, false)
})

test('drafter hard limit trips when the context grows', () => {
  const p = new Project(FIXTURE, { ...fixture().config, budgets: { ...fixture().config.budgets, drafter: 500 } })
  const ctx = buildContext(p, 'drafter', 'ch03/s01')
  assert.equal(ctx.overBudget, true)
})

test('brief for another scene is refused', () => {
  assert.throws(() => buildContext(fixture(), 'drafter', 'ch02/s02'), /brief\.md is for ch03\/s01/)
})

test('critics and reviser get their own slices', () => {
  const p = fixture()
  const style = buildContext(p, 'style', 'ch03/s01')
  assert.ok(!style.system.some((s) => s.source === 'voice/sensibility.md'))
  assert.ok(!style.user.some((s) => s.source === 'work/brief.md'), 'style critic judges voice, not plot')

  const cont = buildContext(p, 'continuity', 'ch03/s01')
  const cs = cont.user.map((s) => s.source)
  assert.ok(cs.includes('ch02/s01 "you\'ll have the house."'))
  assert.ok(!cont.system.some((s) => s.source.startsWith('voice/')), 'continuity critic gets no voice')

  const planner = buildContext(p, 'planner', 'ch03/s01')
  assert.ok(!planner.system.some((s) => s.source.startsWith('voice/')), 'planner gets no voice')
  assert.match(planner.messages[1].content, /Upcoming beats/)
})

test('updater requires the approved scene file', () => {
  assert.throws(() => buildContext(fixture(), 'updater', 'ch03/s01'), /Gate B/)
  const p = fixtureCopy()
  p.write('manuscript/ch03/s01.md', 'Night. The needle that wouldn’t settle trembled in his left palm.\n')
  const ctx = buildContext(p, 'updater', 'ch03/s01')
  assert.ok(ctx.user.some((s) => s.source === 'manuscript/ch03/s01.md'))
  assert.ok(ctx.system.some((s) => s.source === 'preset/templates/records.md'))
})

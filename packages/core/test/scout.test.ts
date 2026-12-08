import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scout } from '../src/scout.ts'
import { fixture } from './helpers.ts'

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

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { linearize, fill, type Item } from '../src/profiles.ts'
import { BOOK, tempLibrary } from './helpers.ts'

const item = (text: string, extra: Partial<Item> = {}): Item => ({ text, for: ['writer'], nearTask: false, required: false, priority: 0, examples: [], ...extra })

test('inheritance is free: a profile beats its ancestors, later parents beat earlier ones, a shared ancestor counts once', () => {
  const parents: Record<string, string[]> = { base: [], ln: ['base'], burn: ['base'], style: ['ln'], work: ['style', 'burn'] }
  assert.deepEqual(linearize('work', (n) => parents[n]), ['work', 'burn', 'style', 'ln', 'base'])
})

test('loops and contradicting parent orders are refused', () => {
  assert.throws(() => linearize('a', (n) => ({ a: ['b'], b: ['a'] })[n]!), /loop: a → b → a/)
  // x puts p before q; y puts q before p; z wants both.
  const parents: Record<string, string[]> = { p: [], q: [], x: ['p', 'q'], y: ['q', 'p'], z: ['x', 'y'] }
  assert.throws(() => linearize('z', (n) => parents[n]), /contradict/)
})

test('items: add, replace and switch off by name, with provenance; the fixed item cannot be touched', () => {
  const lib = tempLibrary()
  lib.createProfile('genre')
  lib.createProfile('style', { parents: ['genre'] })
  lib.editProfile('genre', [{ op: 'set', name: 'pace', item: item('Keep scenes short.') }, { op: 'set', name: 'tone', item: item('Warm.') }], 'genre rules')
  lib.editProfile('style', [{ op: 'set', name: 'pace', item: item('Let scenes breathe.', { priority: 2 }) }, { op: 'off', name: 'tone' }], 'style rules')
  const ctx = lib.resolve('style')
  assert.equal(ctx.items[0].name, 'minors')
  const pace = ctx.items.find((i) => i.name === 'pace')!
  assert.deepEqual([pace.text, pace.from, pace.replaces], ['Let scenes breathe.', 'style', ['genre']])
  assert.ok(!ctx.items.some((i) => i.name === 'tone'))
  assert.deepEqual(ctx.off, [{ name: 'tone', by: 'style' }])
  assert.throws(() => lib.editProfile('style', [{ op: 'off', name: 'minors' }], 'x'), /fixed/)
  // Editing a parent changes its children.
  lib.editProfile('genre', [{ op: 'set', name: 'dialogue', item: item('Plain tags.') }], 'more')
  assert.ok(lib.resolve('style').items.some((i) => i.name === 'dialogue' && i.from === 'genre'))
})

test('every edit can be undone; an edit that would break a child is refused', () => {
  const lib = tempLibrary()
  lib.createProfile('a')
  lib.createProfile('b')
  lib.createProfile('child', { parents: ['a', 'b'] })
  lib.editProfile('a', [{ op: 'set', name: 'x', item: item('One.') }], 'add x')
  lib.editProfile('a', [{ op: 'set', name: 'x', item: item('Two.') }], 'change x')
  assert.equal(lib.undo('a'), 'change x')
  assert.equal(lib.resolve('a').items.find((i) => i.name === 'x')!.text, 'One.')
  assert.throws(() => lib.updateProfile('a', { parents: ['child'] }, 'loop'), /loop/)
  assert.deepEqual(lib.loadProfile('a').parents, ['base'])
  assert.throws(() => lib.archive('profiles', 'a'), /inherited by child/)
})

test('settings inherit and are checked; placeholders keep names out of shared items', () => {
  const lib = tempLibrary()
  lib.createProfile('conn')
  lib.updateProfile('conn', { settings: { agents: { writer: { effort: 'high' } } } }, 'effort')
  lib.createProfile('w', { parents: ['conn'] })
  lib.updateProfile('w', { settings: { placeholders: { char: 'Mai' }, referenceForWriter: 'excerpts' } }, 'names')
  const s = lib.resolve('w').settings
  assert.deepEqual([s.agents.writer.effort, s.agents.writer.model, s.referenceForWriter, s.placeholders.char], ['high', 'deepseek-flash', 'excerpts', 'Mai'])
  assert.throws(() => lib.updateProfile('w', { settings: { referenceForWriter: 'all' } }, 'bad'), /none, excerpts, passages/)
  assert.throws(() => lib.updateProfile('w', { settings: { nope: 1 } }, 'bad'), /no setting "nope"/)
  assert.deepEqual(fill('{{char}} looks at {{user}}.', { char: 'Mai' }), { text: 'Mai looks at {{user}}.', unfilled: ['user'] })
})

test('when the writer sees no reference, no item may copy more than 8 words of it; excerpts must be word for word', () => {
  const lib = tempLibrary()
  lib.addReference('book', BOOK, { kind: 'text', exclude: [1] })
  lib.createProfile('s', { reference: 'book' })
  const copied = 'the lighthouse keeper brought bread and bad news, and set both'
  assert.throws(() => lib.editProfile('s', [{ op: 'set', name: 'x', item: item(`Like this: ${copied}.`) }], 'x'), /copies the reference/)
  lib.editProfile('s', [{ op: 'set', name: 'x', item: item('Pair a small kindness with bad news.', { excerpt: 'brought bread and bad news' }) }], 'ok')
  assert.throws(() => lib.editProfile('s', [{ op: 'set', name: 'y', item: item('Y.', { excerpt: 'brought cake and good news' }) }], 'y'), /not word for word/)
  // Short runs are fine, and the file stores only what differs.
  assert.match(readFileSync(join(lib.profileDir('s'), 'profile.yml'), 'utf8'), /excerpt: brought bread and bad news/)
  const ref = lib.reference('book')
  assert.deepEqual([ref.chapters.length, ref.exclude], [2, [1]])
})

test('works have their own profile, inherit from library profiles, and cannot be parents', () => {
  const lib = tempLibrary()
  lib.createProfile('style')
  const story = lib.createWork('tale', { parents: ['style'] })
  assert.ok(story.exists('state/index.md') && story.exists('history/start/state/index.md'))
  assert.deepEqual(lib.resolve('works/tale').chain, ['works/tale', 'style', 'base'])
  assert.throws(() => lib.updateProfile('style', { parents: ['works/tale'] }, 'x'), /cannot be a parent|no profile/)
})

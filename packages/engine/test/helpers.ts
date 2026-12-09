import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { budgetFor, hostFactory } from '../src/app.ts'
import { Library } from '../src/library.ts'
import type { Host } from '../src/run.ts'
import { type FakeOptions, fakeDeepSeek } from './fake-deepseek.ts'

/** A reference book in the hard-wrapped form parseBook reads: two chapters. */
export const BOOK = [
  '1',
  'The rain came down on the old harbor town like a slow apology, and nobody on the quay looked up from their nets.',
  'Mara counted the boats twice and got a different number each time, which she took as a sign of something.',
  '1',
  'In the morning the lighthouse keeper brought bread and bad news, and set both on the table without a word.',
  'Teo laughed at the wrong moment, as he always did, and the keeper pretended not to hear it.',
].join('\n\n')

export function tempLibrary(): Library {
  const lib = new Library(mkdtempSync(join(tmpdir(), 'muse-lib-')))
  lib.ensure()
  budgetFor(lib.root).setLimit(100)
  return lib
}

/** A library, a fake DeepSeek, and hosts that call it. */
export async function withFake(t: TestContext, o: FakeOptions = {}) {
  const lib = tempLibrary()
  const fake = await fakeDeepSeek(o)
  t.after(fake.close)
  const factory = hostFactory(lib.root, { apiKey: 'sk-test', baseUrl: fake.url, retryDelayMs: 1 })
  const logs: string[] = []
  const host = (ref: string): Host => factory(lib.resolve(ref).settings, (l) => logs.push(l))
  return { lib, fake, factory, host, logs }
}

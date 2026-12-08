import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildContext, type Role } from '../../core/src/index.ts'
import { fixtureCopy } from '../../core/test/helpers.ts'
import { DeepSeekClient } from '../src/client.ts'
import { Limiter } from '../src/limits.ts'
import { runAgent } from '../src/agent.ts'
import { allTools } from '../src/tools.ts'
import { runScene, type PipelineHost } from '../src/pipeline.ts'
import { fakeDeepSeek } from './fake-deepseek.ts'

const TOOLS: Record<string, string[]> = {
  planner: ['read_project_file', 'search_project', 'write_brief'],
  updater: ['read_project_file', 'search_project', 'write_record', 'append_index', 'append_timeline'],
}

test('step 2 gate: the moved pipeline runs a scene with the old packets', async (t) => {
  const fake = await fakeDeepSeek()
  t.after(fake.close)
  const p = fixtureCopy()
  p.remove('work')
  const planner = buildContext(p, 'planner', 'ch03/s01').messages
  const client = new DeepSeekClient({ apiKey: '', baseUrl: fake.url, limiter: new Limiter({ maxCalls: 20, deadlineMs: 20_000, maxTokensPerCall: 4000 }) })
  const host: PipelineHost = {
    runRole: (role, messages, scene) =>
      runAgent(client, { model: 'm', effort: 'low', maxTokens: p.config.maxOutputTokens[role as Role], messages, tools: allTools(p, scene).filter((x) => TOOLS[role]?.includes(x.name)) }),
    gate: async () => true,
    log: () => {},
  }
  assert.match(await runScene(p, 'ch03/s01', host), /Scene ch03\/s01 committed/)
  assert.deepEqual(fake.requests[0].messages, planner)
  assert.match(p.read('records/timeline.md') + p.readOr('records/timeline-archive.md'), /ch03\/s01 \| Day 1/)
})

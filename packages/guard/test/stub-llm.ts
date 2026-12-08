import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { appendFileSync } from 'node:fs'

/**
 * Zero-cost stand-in for DeepSeek, for wiring tests of the Longform pipeline.
 * Provider route `longform-stub`. It records every request (system prompt,
 * messages, declared tool names) to $LONGFORM_STUB_LOG as JSON lines, and
 * answers each role with a canned reply that exercises its tools.
 */
export const name = 'longform-stub-llm'
export const inject = ['llm']

type Msg = { role: string; content: unknown }
type Opts = { provider: string; model: string; messages: Msg[]; tools?: { name: string }[]; maxTokens?: number; system?: string }
type Chunk = Record<string, unknown>

const flat = (c: unknown): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : '')).join('') : ''

function sceneFrom(text: string): string {
  const task = text.match(/(?:Write the brief|record updates) for (ch\d+\/s\d+)/)?.[1]
  if (task) return task
  return text.match(/\b(ch\d{2,}\/s\d{2,}[a-z]?)\b/)?.[1] ?? 'ch01/s01'
}

function brief(scene: string): string {
  return [
    `# Brief: ${scene}`,
    '',
    '## Purpose',
    'Stub brief for a wiring test.',
    '',
    '## Beats',
    '1. Haruki sorts prints.',
    '2. He finds the photo.',
    '',
    '## POV / tense / setting',
    'POV: Haruki, close third, past tense. After school, photo club room.',
    '',
    '## Modes: description-place, dialogue',
    '',
    '## Must not',
    '- Explain why Rin is in the photo.',
    '',
    '## Ends on',
    'Rin taking the photo.',
  ].join('\n')
}

class StubAdapter extends LlmAdapter {
  // @ts-expect-error: a test stub; chunks are loosely typed records rather than the full StreamChunk union.
  async *stream(options: Opts): AsyncIterable<Chunk> {
    const system = flat(options.messages.find((m) => m.role === 'system')?.content) || options.system || ''
    const tools = (options.tools ?? []).map((t) => t.name)
    // The task is the first user message; dsh appends system-reminder user messages after it.
    const userText = flat(options.messages.find((m) => m.role === 'user')?.content)
    const hadToolResult = options.messages.some((m) => m.role === 'tool' || m.role === 'toolResult')
    if (process.env.LONGFORM_STUB_LOG) {
      appendFileSync(
        process.env.LONGFORM_STUB_LOG,
        JSON.stringify({
          provider: options.provider,
          model: options.model,
          maxTokens: options.maxTokens,
          system,
          tools,
          toolHistory: (options as { toolHistory?: { tools: { name: string }[]; updates: { additions: { name: string }[] }[] } }).toolHistory
            ? {
                tools: (options as any).toolHistory.tools.map((t: { name: string }) => t.name),
                added: (options as any).toolHistory.updates.flatMap((u: { additions: { name: string }[] }) => u.additions.map((a) => a.name)),
              }
            : undefined,
          messages: options.messages.map((m) => ({
            role: m.role,
            blocks: Array.isArray(m.content) ? m.content.map((b: { type: string; toolName?: string }) => b.type + (b.toolName ? `:${b.toolName}` : '')) : ['string'],
            text: flat(m.content),
          })),
        }) + '\n',
      )
    }

    let call: { name: string; args: unknown } | undefined
    let text = ''
    const allText = options.messages.map((m) => flat(m.content)).join('\n')
    const toolResults = options.messages.filter((m) => m.role === 'tool').map((m) => flat(m.content))
    if (process.env.LONGFORM_STUB_MODE === 'hang' && system.startsWith('You are the planner')) await new Promise((r) => setTimeout(r, 600_000))
    if (process.env.LONGFORM_STUB_MODE === 'runaway' && system.startsWith('You are the planner')) {
      // Limits check: a planner that never stops searching.
      call = { name: 'search_project', args: { pattern: 'photo' } }
    } else if (userText.includes('PROBE') && tools.includes('longform_scene') && !toolResults.length) {
      // Fail-closed check: the root tries a forbidden built-in tool first.
      call = { name: 'write', args: { path: 'probe.txt', content: 'should never be written' } }
    } else if (tools.includes('longform_experiment')) {
      if (toolResults.length) text = 'Done'
      else call = { name: 'longform_experiment', args: {} }
    } else if (tools.includes('longform_scene') && toolResults.length === (userText.includes('PROBE') ? 1 : 0)) {
      const stop = userText.match(/stopAfter[=: ]+(\w+)/)?.[1]
      call = { name: 'longform_scene', args: { scene: sceneFrom(userText), ...(stop ? { stopAfter: stop } : {}) } }
    } else if (system.startsWith('You are the planner') && tools.includes('write_brief') && !hadToolResult) {
      call = { name: 'write_brief', args: { content: brief(sceneFrom(allText)) } }
    } else if (system.startsWith('You are the updater') && tools.includes('append_timeline') && !hadToolResult) {
      call = { name: 'append_timeline', args: { lines: [`- ${sceneFrom(allText)} | Day 1, after school | Haruki finds the photo.`] } }
    } else if (system.startsWith('You are the drafter') || system.startsWith('You are the reviser')) {
      text = 'The prints smelled of dust. Haruki sneezed.\n\n"Bless you," said Rin from the doorway.\n\nHe did not hear her come in. He never did.'
    } else if (system.startsWith('You are the continuity critic')) {
      text = '```json\n{"issues": []}\n```'
    } else if (system.startsWith('You set up a new story')) {
      const n = Number(allText.match(/exactly (\d+) scenes/)?.[1] ?? 2)
      const scenes = Array.from({ length: n }, (_, i) => `### s${String(i + 1).padStart(2, '0')} Scene  @Test-Lead ~test-room\n- A thing happens.`).join('\n')
      text = `=== FILE outline/book.md\n# Book\nShape.\n=== FILE outline/acts/act-1.md\n# Act 1\n\n## ch01 Title\n${scenes}\n=== FILE records/characters/test-lead.md\n# Test Lead\nas of: start\nwhere: here\n=== FILE records/world/test-room.md\n# Test room\nas of: start\nA room.\n`
    } else if (system.startsWith('Rewrite the passage')) {
      text = 'Plain prose.'
    } else if (system.startsWith('You are analysing')) {
      text = '{"mode": "dialogue", "observations": []}'
    } else if (system.startsWith('You are composing a voice')) {
      // The first answer misses two files, to exercise the fix-it loop.
      text = allText.includes('<rejected>') ? '=== FILE voice/rules.md\n# Rules\n1. Short.\n=== FILE voice/sensibility.md\nDry.\n=== FILE voice/banned.md\n- a testament to\n' : '=== FILE voice/rules.md\n# Rules\n'
    } else if (system.startsWith('You are given two passages')) {
      text = '{"author": "A", "richer": "B", "tells": [{"quote": "x", "why": "y"}]}'
    } else if (system.startsWith('You are the style critic')) {
      text = 'Close to the voice. No flags.'
    } else {
      text = `stub reply (tools: ${tools.join(', ') || 'none'})`
    }

    if (call) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: `call_${Date.now()}`, name: call.name, argumentsDelta: JSON.stringify(call.args) }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `call_${Date.now()}`, name: call.name, arguments: JSON.stringify(call.args) } }
      yield { type: 'usage', usage: { inputTokens: Math.ceil(allText.length / 4), outputTokens: 50 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: Math.ceil(allText.length / 4), outputTokens: Math.ceil(text.length / 4) } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}

export function apply(ctx: Context) {
  const llm = (ctx as unknown as { llm: { registerAdapter(routes: string[], a: unknown): unknown } }).llm
  llm.registerAdapter(['longform-stub'], new StubAdapter())
}

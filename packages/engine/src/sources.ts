import { type AgentName, type Dossier, type Project, extractAnchors, parseThreads, quoteWindow, renderDossier, resource, tokenizeWords } from '../../core/src/index.ts'
import { loadPassages, readGuide } from './cards.ts'
import type { WorkOrder } from './packet.ts'
import { safeRel } from './tools.ts'

/** One labeled piece of a packet. */
export interface Part {
  source: string
  text: string
  /** Wrapped in this tag, so the model can tell pieces apart. */
  tag?: string
}

export interface SourceInput {
  project: Project
  order: WorkOrder
  dossier: () => Dossier
}

/** Produces parts, or nothing. Throws when something it must have is missing: the order is then refused. */
type Source = (x: SourceInput) => Part[]

const file = (path: string, tag = 'file'): Source => ({ project }) => [{ source: path, text: project.readOr(path), tag }]
const bundled = (name: string, tag: string): Source => ({ project }) => [{ ...resource(project, name), tag }]

function need(project: Project, path: string, why: string): string {
  if (!project.exists(path)) throw new Error(`${path} is missing (${why})`)
  return project.read(path)
}

function brief({ project, order }: SourceInput): string {
  const text = need(project, 'work/brief.md', 'the planner has not run')
  const header = text.match(/^#\s*Brief:\s*(\S+)/m)?.[1]
  if (header && header !== order.scene) throw new Error(`work/brief.md is for ${header}, not ${order.scene}`)
  return text
}

/** The real passage being practiced on. */
function original({ project, order }: SourceInput): string {
  const found = [...loadPassages(project).values()].flat().find((p) => p.source === order.passage)
  if (!found) throw new Error(`there is no real passage "${order.passage ?? ''}" to practice on`)
  return found.text
}

const TASKS: Record<AgentName, (x: SourceInput) => string> = {
  planner: ({ order, dossier }) => {
    const { beat } = dossier()
    return [
      `Write the brief for ${order.scene} ("${beat.title}") to work/brief.md with the write_brief tool.`,
      beat.previous ? `Previous beat:\n${beat.previous}` : 'This is the first beat of its act file.',
      beat.next.length ? `Upcoming beats (lookahead; set up, do not resolve):\n${beat.next.join('\n\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n')
  },
  writer: ({ project, order }) => `Write scene ${order.scene} now${project.config.targetWords ? `, about ${project.config.targetWords} words` : ''}. Output only the scene's prose.`,
  rewriter: ({ order }) => `Write the next version of ${order.scene}. Output only the complete scene.`,
  continuity: ({ order }) => `Check the draft of ${order.scene} for contradictions. Return the structured issue list.`,
  evaluator: () => 'Evaluate the draft. Return only the JSON.',
  comparer: () => 'Which version is closer to the author? Return only the JSON.',
  'note-taker': () => 'Write the notes.',
  'practice-writer': (x) => `Write the passage now, about ${Math.ceil(tokenizeWords(original(x)).length / 50) * 50} words. Output only the prose.`,
  'practice-evaluator': () => 'Evaluate the draft against the real passage. Return only the JSON.',
  'practice-comparer': () => 'Which attempt is closer to the author? Return only the JSON.',
  'record-keeper': ({ order }) => `Propose the record updates for ${order.scene}. Rewrite snapshots whole with as of: ${order.scene}.`,
}

/** Everything a recipe can include, besides `cards` and `passages` (see packet.ts). */
export const SOURCES: Record<string, Source> = {
  prompt: ({ project, order }) => [resource(project, `${order.agent}.md`)],
  task: (x) => {
    const task = { source: 'task', text: x.order.task ?? TASKS[x.order.agent](x), tag: 'task' }
    if (!x.order.rejected) return [task]
    const { answer, why } = x.order.rejected
    return [
      { source: 'last answer', text: answer, tag: 'your-last-answer' },
      { ...task, text: `${task.text}\n\nYour last answer could not be used. Answer again in full, fixing this: ${why}` },
    ]
  },
  'brief-template': bundled('templates/brief.md', 'template'),
  'record-formats': bundled('templates/records.md', 'formats'),

  'outline.book': file('outline/book.md'),
  'outline.act': (x) => file(x.dossier().beat.actFile)(x),
  threads: file('records/threads.md'),
  timeline: file('records/timeline.md'),
  cast: ({ dossier }) => [
    ...dossier().characters.map((c) => ({ source: c.path, text: c.text, tag: 'snapshot' })),
    ...dossier().places.map((p) => ({ source: p.path, text: p.text, tag: 'world' })),
  ],
  dossier: ({ order, dossier }) => [{ source: `dossier ${order.scene}`, text: renderDossier(dossier()), tag: 'dossier' }],
  'touched-threads': ({ project, dossier }) =>
    parseThreads(project.readOr('records/threads.md'))
      .threads.filter((t) => dossier().beat.tags.threads.includes(t.id))
      .map((t) => ({ source: `records/threads.md#${t.id}`, text: t.raw, tag: 'thread' })),
  'index-lines': ({ dossier }) => [{ source: 'records/index.md (matching lines)', text: dossier().indexLines.join('\n'), tag: 'index-lines' }],
  'recent-timeline': ({ project }) => {
    const lines = project.readOr('records/timeline.md').split('\n').filter((l) => l.startsWith('- '))
    return [{ source: 'records/timeline.md (last 10)', text: lines.slice(-10).join('\n'), tag: 'timeline-tail' }]
  },
  /** The text around each earlier line the brief quotes. */
  'quoted-passages': (x) =>
    extractAnchors(brief(x)).flatMap((a) => {
      const id = a.quote && x.project.resolveScene(a.id)
      const text = id && quoteWindow(x.project.sceneText(id), a.quote!, x.project.config.scout.windowWords)
      return text ? [{ source: `${a.id} "${a.quote}"`, text, tag: 'source-passage' }] : []
    }),
  'previous-scene': ({ project, order }) => {
    const tail = project.tail(order.scene, project.config.previousSceneWords)
    return tail.scene ? [{ source: `tail of ${tail.scene}`, text: tail.text, tag: 'previous-scene-tail' }] : []
  },

  brief: (x) => [{ source: 'work/brief.md', text: brief(x), tag: 'brief' }],
  draft: ({ project }) => [{ source: 'work/draft.md', text: need(project, 'work/draft.md', 'the writer has not run'), tag: 'draft' }],
  notes: ({ project }) => [{ source: 'work/notes.md', text: need(project, 'work/notes.md', 'nothing has been checked yet'), tag: 'notes' }],

  'style-guide': ({ project }) => [{ source: 'style guide', text: readGuide(project) || '(empty)', tag: 'style-guide' }],
  /** The evaluator's own notes so far on this piece. */
  'earlier-notes': (x) => file(x.order.passage ? 'work/practice/evaluations.md' : 'work/evaluations.md', 'earlier-notes')(x),
  /** Two versions, with nothing to show which is newer. */
  versions: ({ project }) => ['a', 'b'].map((v) => ({ source: v.toUpperCase(), text: need(project, `work/version-${v}.md`, 'there is nothing to compare'), tag: 'version' })),
  original: (x) => [{ source: 'original', text: original(x), tag: 'real-passage' }],
  events: ({ project }) => [{ source: 'work/practice/events.md', text: need(project, 'work/practice/events.md', 'the note-taker has not run'), tag: 'events' }],
  attempt: ({ project }) => [{ source: 'work/practice/attempt.md', text: need(project, 'work/practice/attempt.md', 'nothing has been written yet'), tag: 'draft' }],

  scene: ({ project, order }) => {
    const path = `manuscript/${order.scene}.md`
    return [{ source: path, text: need(project, path, 'the scene must be accepted and saved first'), tag: 'approved-scene' }]
  },
  /** Records the order asks for by path. */
  records: ({ project, order }) =>
    (order.records ?? []).map((r) => {
      const path = safeRel(r, ['records'])
      return { source: path, text: need(project, path, 'the order asked for it'), tag: 'record' }
    }),
}

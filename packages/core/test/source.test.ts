import test from 'node:test'
import assert from 'node:assert/strict'
import { parseBook, longestSharedRun } from '../src/index.ts'

test('parseBook rebuilds chapters and paragraphs from hard-wrapped text', () => {
  const raw = ['Contents', '1', ' It was a long morning in the town and the whole of the', 'street had gone quiet.', ' “Hello.” “Hi.”', '2', 'Later on.', '1', 'Second chapter.', 'Afterword', 'Thanks.'].join('\n\n')
  const ch = parseBook(raw)
  // "Afterword" sits past the halfway line, so it and everything after it is dropped.
  assert.equal(ch.length, 2)
  assert.equal(ch[0].text, 'It was a long morning in the town and the whole of the street had gone quiet.\n\n“Hello.”\n\n“Hi.”\n\nLater on.')
  assert.equal(ch[1].text, 'Second chapter.')
})

test('longestSharedRun finds copied wording', () => {
  assert.deepEqual(longestSharedRun('He said the quick brown fox, twice.', 'See: the quick brown fox ran'), { words: 4, run: 'the quick brown fox' })
})

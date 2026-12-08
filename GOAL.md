# Testing goal

Set 2026-12-07; updated 2026-12-08 to match spec v0.2. [SPEC.md](SPEC.md) describes the engine; this file says what it is being tested toward. Results are in [requirements.xlsx](requirements.xlsx).

**Build a harness that gets DeepSeek Flash to write a fanfic chapter of the test text (*Rascal Does Not Dream of Bunny Girl Senpai*, vol. 1) in which the female lead, Mai, has a different character's Adolescence Syndrome (Kaede's), and that reads identically to the original chapter in tone, writing style and content richness.**

## Who does what

| | Does | Never does |
|---|---|---|
| DeepSeek Flash, via DeepSeek's own API | Plans, writes, evaluates and revises the chapter | |
| Claude | Checks the overall result; adjusts the loop and who gets what context | Writes or edits the story, its records, style advice, evaluations or scores |
| The user | Picks the premise; approves each paid run | |

If the evaluator misses something, the fix is to how the evaluator works, not to tell it what to look for.

Two Flash roles look at the writing, and they are kept apart:

| | Job | Sees the benchmark chapter |
|---|---|---|
| **Evaluator** | Conforms the writer to the reference text: compares drafts with real passages, sends notes to the writer, and keeps the style guide | Never |
| **Judge** | Scores the finished chapter blind. Its results never reach the writer or evaluator | Yes, as unlabeled passages |

## The experiment

**Question:** without interference, can DeepSeek Flash consistently emulate this writing personality?

- **Input:** the book and one premise line ([experiments/kaede-syndrome.yml](experiments/kaede-syndrome.yml)). Nothing else the agents receive is specific to this example; role prompts must work for any book.
- **Unattended:** every replicate starts from an empty project. Flash builds the outline and records, learns the voice, writes the chapter, and revises it with its evaluator. Then the judge scores it.
- **Consistent:** several independent replicates, all with the same harness (a fingerprint is recorded, and a change between replicates stops the experiment). Failed runs count as failures; no picking the best.
- **Between experiments,** Claude may change the harness, only in ways that would apply to any book.

## Proposed pass bar

"Identical" needs a test that can fail. The benchmark is chapter 1 (about 11,800 words), which neither the writer nor the evaluator sees; the voice is learned from chapters 2–5. Only story setup, which plans the fanfic, reads the whole book. All must hold, in every replicate:

| Quality | Test | Pass |
|---|---|---|
| Tone and style | Blind judge picks the real passage from a real/generated pair, names masked, order swapped | Right in at most 60% of 40+ pairs |
| Measured style* | `voice report`: metrics and Delta distance, for scoring only; no agent sees them | Within the spread of real chapter-1 passages |
| Richness | The same blind judge picks the passage richer in detail, subtext, humor and character turns | Picks the generated one at least 40% of the time; chapter within 15% of chapter 1's length |
| Story | The new syndrome drives the plot and is consistent with canon | 0 fatal continuity issues |
| Originality | Longest word run shared with the source (code) | No copied run over 8 words, apart from names and stock phrases |

\* Counts only if the user agrees that code may measure style for scoring (Q-02 in requirements.xlsx). Until then it is recorded but decides nothing.

**The judge is tested first.** It is the same model as the writer and may favor its own prose. Before its verdicts count, it must tell real passages from plain Flash prose at least 80% of the time, and score near 50% (25–75%) when both passages are real. A judge that cannot see the difference would pass anything; if it fails this test, another judge is needed, such as the user.

## Content rule

One fixed rule, for any book: never sexualize a character who is a minor.

## Stages

| Stage | What | State |
|---|---|---|
| 1. Plumbing | One paid demo scene, planner and drafter, on the dsh prototype | Passed 2026-12-08 (T-09) |
| 2. Pilot | One unattended chapter on the new engine; shows cost and whether the judge can be trusted | Waits for story setup and the experiment runner |
| 3. Experiment | Three or more chapters | Waits for the pilot |

The engine's foundation, evaluator loop and judge are built, on a fake API. The prototype's experiment runner was removed with dsh, so the runner, its harness fingerprint and story setup must be rebuilt before the pilot. The coordinator is not needed for it: the pipeline writes the work orders.

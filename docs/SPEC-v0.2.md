# Mechanical Muse: specification

> **Superseded** on 2026-12-08 by [v1.0](../SPEC.md). The code still follows this version.

**Version:** 0.2.2 (2026-12-08)
**Status:** Stages 1 and 4 of 6 are built (§14). Practice has run once on the real API (T-16); the rest is tested on a fake one. The earlier prototype on DeepSeek Harness (dsh) is retired; git tag `dsh-prototype` keeps it.

| Where | What |
|---|---|
| This file | What we are building and how it works |
| [requirements.xlsx](../requirements.xlsx) | Every requirement with its source and status, test results, known issues, open questions |
| [GOAL.md](../GOAL.md) | The experiment the engine is tested with |
| [docs/SPEC-v0.1-dsh.md](SPEC-v0.1-dsh.md) | The previous spec, for the dsh prototype |

IDs in brackets, such as [CTX-01], refer to requirements.xlsx. Anything marked *(proposed)* has not been confirmed by the user.

---

## 1. What it is

Mechanical Muse is a standalone engine for writing long fiction with language models. It is like SillyTavern, but built for novels instead of roleplay [ENG-01].

A SillyTavern session is built around a chat log. Mechanical Muse is built around a manuscript. For each piece of work, a coordinator says what is needed, the engine assembles exactly that context, and the writer sees nothing else.

| SillyTavern | Mechanical Muse | What changes for long fiction |
|---|---|---|
| Prompt presets | Presets and cards | Cards are sorted into tiers and reused across books |
| Character cards | Character records | They change with the story: what someone knows and wants at this scene |
| Lorebook | Story cards and records | Included because the scene needs them, not because a keyword appeared |
| Author's Note | Work order | Written fresh for each task by the coordinator |
| Chat history | Manuscript and records | The writer gets the end of the previous scene and the passages that matter |
| Swipes | Evaluator loop | Rewrites aim at specific problems |
| The user steers each reply | Coordinator | Can run unattended, with approval stops where the user wants them |

## 2. Goals

1. **Rich, complex long fiction in a chosen author's voice** [QUA-01], consistently and without hand-holding [QUA-03].
2. **No wasted attention.** Each agent gets what its task needs and nothing else [CTX-03].
3. **Memory in files, not in chats.** Style, story state and world persist and evolve [STO-01].
4. **Reuse.** General and genre guidance carries across projects [TIR-02, TIR-03].
5. **Many projects.** Users manage their writing projects and presets in one place [PRJ-01, PRJ-02].

**Not goals:** roleplay or chat; being an MCP server (MCP may be added later as a way in [ENG-05]); anything that works for only one book [ENG-04].

## 3. Structure

```
   INTERFACE   local app and command line; MCP later
                        │
   ENGINE      projects and presets · cards · context assembly
               coordinator and loops · story records · limits and logs
                        │
   MODEL       DeepSeek's own API
```

The engine makes every model call itself. That is the reason it is not an MCP server: with MCP, the connected app decides what else the model sees, and controlling the whole context is the engine's main job.

All operational calls go to DeepSeek's own API [ENG-02]. The engine does not depend on dsh [ENG-03], which added its own text to agents' context, ignored our launcher preset, and has no limit on model calls.

## 4. Projects and presets

A **project** is one book: its manuscript, outline, records and story cards. A **preset** is a reusable setup: which agents run, what each may see, and the lever settings (§6).

Each project picks one preset, one genre and one voice, and can override individual levers [PRJ-05, *proposed*].

| Users can | Projects | Presets | Cards |
|---|---|---|---|
| Create, edit, duplicate | Yes | Yes | Yes |
| Archive and restore, instead of deleting | Yes | Yes | Yes |
| Export and import | Later | Yes | Later |

The local app also **previews the exact packet** an agent would get, free, before any model call [PRJ-07, *proposed*].

```
workspace/
├── library/                       shared by every project
│   ├── general/                   cards
│   ├── genre/<genre>/             cards
│   └── voice/<author>/            cards and real passages
├── presets/<preset>.yml
├── projects/<project>/
│   ├── project.yml                preset, genre, voice, lever overrides
│   ├── story/                     cards for this book only
│   ├── outline/  manuscript/  records/
│   ├── work/                      current brief, draft and notes
│   └── log/                       every packet and round
└── archive/
```

## 5. Prompt tiers and cards

| Tier | Holds | Given |
|---|---|---|
| **General** | Craft that suits any writing | In every project [TIR-02] |
| **Genre** | Conventions of the form | When the project picks that genre [TIR-03] |
| **Voice** *(proposed)* | One author's style | When the project picks that author [TIR-06] |
| **Story** | Tailoring for this book | Only when the task calls for it [TIR-04] |

Each tier is a set of **cards**: short instructions, each with a label *(proposed)* [TIR-07]:

| Field | Meaning |
|---|---|
| `roles` | Which agents it is for. Empty: all |
| `when` | Kinds of task it applies to, such as dialogue, opening, rewrite. Empty: always |
| `required` | The packet may not be sent without it |
| `priority` | Which optional cards are left out first when space runs out |
| `replaces` | A card in a broader tier that this one overrides |
| `fixed` | Always included; cannot be replaced or switched off |

**Rules** *(proposed)*:
- When cards conflict, the more specific tier wins: story, then voice, genre, general. Fixed cards always win [TIR-08].
- The shared library is locked during a run. Lessons stay in the project's own files until the user approves moving them into the library [TIR-09].
- Cards are written by the user or by DeepSeek, never by Claude [GOV-02].
- One fixed card ships with the engine, for any book: never sexualize a character who is a minor [SAF-01].

## 6. Levers

Levers are set in the preset and can be overridden per project [TIR-05]. The coordinator may adjust only those the user allows.

| Lever | Controls |
|---|---|
| Tier on/off, and which genre or voice | What guidance is used. Switching a tier off also shows whether it helps [TIR-10] |
| Size per tier | How much guidance reaches the agent |
| Real passages | How many of the author's passages are included |
| Previous-scene words | How much of the last scene carries over |
| Rewrite limits | How long a loop may run |
| Model, effort and output size, per agent | Quality and cost |
| Approval stops | Where the engine waits for the user |

## 7. Context assembly

```
Coordinator ── work order ──→ Engine ── exact packet ──→ Writer
     ↑                          ↑                          │
     │                cards, records, passages           draft
     │                                                     ↓
     └──────────── accept / rewrite ←─────────────── Evaluator
```

The **work order** names the agent, the task, the scene, the kinds of work involved, and the cards and records wanted. The coordinator chooses from a catalog with one line per card; it does not read every card [CTX-09, *proposed*].

The **engine**, in code [CTX-01]:
1. Checks that this agent may see everything the order asks for. If not, the order is refused [CTX-08].
2. Picks cards: tier on, right agent, and either matching the kind of task or asked for by name. Fixed cards are always added.
3. Resolves conflicts between tiers.
4. Fits each tier's size limit and the agent's total, dropping optional cards first. If something required does not fit, the order goes back to the coordinator. Nothing is cut silently [CTX-06].
5. Puts stable guidance first and the task last.
6. Logs the packet: what went in, what was left out, and why [CTX-07].

The writer receives one packet and has no search tools [CTX-05]. Its size does not grow with the book [CTX-04].

## 8. Agents

| Agent | Does | Gets | Never gets |
|---|---|---|---|
| **Coordinator** | Orders the work; accepts or asks again | Outline, progress, card catalog, evaluator's decision | Full cards, the whole manuscript |
| **Story setup** | Turns a premise into an outline and records | The source book and premise, or the user's outline | |
| **Planner** | Writes the brief for a scene | Outline, records, searchable manuscript | The author's prose |
| **Writer** | Writes and rewrites | Its packet; when rewriting, its last draft and the evaluator's notes | Scores, the benchmark chapter |
| **Evaluator** | Brings the writing closer to the reference | Draft, real passages, style guide, its own earlier notes on this piece | Benchmark chapter, judge's results |
| **Continuity checker** | Finds contradictions with the story so far | Draft, brief, relevant records and passages | Style guidance |
| **Record keeper** | Updates records after a scene is accepted | The scene and current records | |
| **Note-taker** | Reduces a real passage to plain event notes, for practice | One passage | Everything else |
| **Judge** | Scores finished work, blind | Two unlabeled passages | Style guide, notes, drafts |

Every agent starts fresh. Only files pass between them.

## 9. The writing loop

The evaluator's job is to iteratively conform the writer to the reference text [LOP-02]. The mechanics below are *proposed*.

**1. Practice, on real passages.** When two texts cover the same events, what differs is mostly style.

```
real passage → Note-taker → plain event notes
                                  ↓
style guide ──────────────→ Writer → attempt
     ↑                                  ↓
     └── Evaluator ← attempt beside the real passage
```

Each change to the guide is tested on a different passage. It stays only if an attempt made with it is closer to the author there, so the guide learns the author and not one passage. It moves on to new passages until three in a row bring no improvement. Story cards are left out.

**2. Writing, scene by scene.** Planner → brief → writer → evaluator. The evaluator's notes go straight back to the writer, until it accepts the draft or the round limit is reached. Then the facts are checked, the scene is saved, and the records and style guide are updated.

**3. Scoring.** The judge compares the finished work with the benchmark.

**Rules:**
- **The evaluator owns the style guide** [LOP-04]. It starts empty, only the evaluator edits it, and it has a size limit, so weak advice must be replaced. It becomes the project's voice cards.
- **Lessons carry forward.** If a flaw returns, the evaluator sees that its advice failed and must change it.
- **Rewrites earn their place** [LOP-06]. The evaluator compares old and new without labels, in both orders. The new one must win both, or the old one stays. A version with fewer contradictions wins without a comparison.
- **Code makes no style judgments** [LOP-10]. It moves files, enforces limits, checks that quotes are real, and logs.
- **Starting limits:** 12 practice passages with 2 guide changes each; 4 rewrites per scene.

## 10. Story records

| File | Holds | Rule |
|---|---|---|
| `outline/` | Where the story is going | Looks forward only; size-limited |
| `manuscript/chNN/sMM.md` | One file per scene | The only history of what happened |
| `records/index.md` | One-line pointers to things later scenes may need | Never loaded whole; pointers, not summary [STO-02] |
| `records/characters/`, `records/world/` | The present state of people and places | Replaced, never appended to [STO-03] |
| `records/threads.md` | Open plot threads | Resolved ones move to an archive [STO-05] |
| `records/timeline.md` | In-story order of events | Recent entries; older ones archived |

Every quote from an earlier scene carries an anchor, such as `ch03/s02 "You'll have the house"`, and code rejects any quote that is not word for word [STO-04]. The user can approve the brief, the scene and the record changes; unattended runs skip these stops [STO-07].

## 11. What is built

| Part | Where | State |
|---|---|---|
| Records, anchors, search, size limits, book parser | `packages/core` | Built |
| Projects, presets, levers | `core/src/config.ts`, `engine/src/workspace.ts` | Built for files and the command line; no app yet |
| Cards and context assembly | `engine/src/cards.ts`, `sources.ts`, `packet.ts` | Built |
| DeepSeek client and spend limits | `engine/src/client.ts`, `limits.ts` | Built; used on the real API (T-16) |
| Planner, writer, continuity checker, record keeper | `engine/src/pipeline.ts`, `prompts/` | Built; tested on a fake API only |
| Evaluator, practice, style guide | `engine/src/evaluator.ts`, `practice.ts` | Built; practice tried once on the real API |
| Judge and scoring | `engine/src/judge.ts`, `score.ts` | Built; tested on a fake API only |
| Coordinator | | Not started. Until then the pipeline writes the work orders |
| Story setup, experiment runner | `engine/src/setup.ts`, `experiment.ts` | Built; tested on a fake API only |

An agent's **recipe**, in its preset, is the complete list of what it sees. A name ending in `?` may be left out when space runs out. Fixed cards are added for the roles they name, even where the recipe has no cards.

## 12. Cost and safety

- Every paid run needs the user's approval, with its scope and expected tokens stated first [GOV-04].
- Everything is tested free against a fake API before any paid run [GOV-05].
- Hard limits on calls, time and output size apply to every run. Retries count [GOV-06].
- The API key stays in `.env` and is never logged or shown [GOV-07].
- The local app answers only to this computer.

## 13. Testing

The engine is tested by the experiment in [GOAL.md](../GOAL.md): can DeepSeek Flash, without interference, consistently write a fanfic chapter that reads like the original? Results are in requirements.xlsx.

| | Does | Never does |
|---|---|---|
| **DeepSeek** | Plans, writes, evaluates and revises | |
| **Claude** | Builds the engine; adjusts the loop and who gets what context | Writes or edits story content, style advice or scores |
| **User** | Picks premises; approves paid runs and library changes | |

If the evaluator misses something, the fix is to how the evaluator works, not to tell it what to look for.

**Main risk:** the writer, evaluator and judge are the same model and may share blind spots. The judge must first show that it can tell the real book from Flash's imitation of it. If it cannot, that is a finding, and another judge is needed, such as the user.

## 14. Build order

| Stage | Delivers | Done when |
|---|---|---|
| **1. Foundation** (built) | Projects, presets, cards, context assembly, DeepSeek client with limits | Packets are exact and repeatable in free tests |
| **2. App** | Managing projects, presets and cards; packet preview | A user can set up a project without editing files |
| **3. Coordinator** | Work orders, scene pipeline, records | A chapter runs end to end on the fake API |
| **4. Evaluator loop** (built) | Practice, rewriting, style guide, judge | The loop runs on the fake API |
| **5. Pilot** | One paid, unattended chapter | Cost is known and the judge is checked |
| **6. Experiment** | Three or more chapters | The GOAL.md question is answered |

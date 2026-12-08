# Longform Author for DeepSeek Harness: Project Spec

**Status:** Draft v0.1
**Target runtime:** DeepSeek Harness (dsh), developer preview
**Language of prose:** English

---

## 1. Summary

This project is a dsh bundle for writing a long novel with an agent. The agent writes in a consistent voice and calls back reliably to earlier material, without loading a summary that grows with every chapter.

It works the way an author's memory does:

- **Style is a skill.** It stays the same size and is loaded only when prose is being written.
- **The plot is an outline you look ahead with.** It stays the same size and points forward.
- **The past is an index, not a summary.** The index records where things are. The agent follows a pointer and reads the real passage.
- **The drafter never sees the archive.** A planner searches the manuscript and records and writes a short scene brief. The drafter gets only that brief.

## 2. Goals and non-goals

### Goals
1. Keep the writer's voice consistent across 100k+ words without drift.
2. Make accurate callbacks to passages from any earlier point in the book, quoting the original text.
3. Keep the context of every model call bounded, whatever the length of the manuscript.
4. Enforce the important rules in code (context limits, size caps, filters), not only in prompts.
5. Store everything in plain files that can be read, edited and diffed, and that the author owns.
6. Keep a human in the loop: nothing is committed to the records without the author's approval.

### Non-goals
- Roleplay or chat-style interaction.
- A standalone app or custom UI beyond what dsh provides.
- Generating the whole book unattended.
- Supporting several novels in one project folder (one folder per book).

## 3. Design principles

| # | Principle | Consequence |
|---|---|---|
| P1 | Only the planner reads the archive; the drafter gets a brief | The drafter's context is limited to the brief, the style skill and the tail of the previous scene. Enforced by the plugin. |
| P2 | Index, not summary | No running story summary. The index is one-line pointers to locations. |
| P3 | Replace state, don't append it | Character and world files are snapshots of the present. The manuscript is the history. |
| P4 | Forget on purpose | Only open threads stay active. Resolved threads move to an archive. |
| P5 | Every always-loaded file has a hard size limit | An update that goes over the limit is rejected and must be rewritten to fit. |
| P6 | Callbacks quote the source | The brief carries verbatim quotes with location anchors, never paraphrases. |
| P7 | Prompts ask, code enforces | Anything that must always happen runs in the plugin. |

## 4. Architecture

### 4.1 Components (dsh forms)

| Component | dsh form | Built or reused |
|---|---|---|
| `voice` | Skill (`SKILL.md` + `references/`) | Built: generated from the author's samples |
| `longform-author` | Agent preset (system prompts for each role) | Built: may borrow prompt ideas from `novel-writer` (MIT) |
| `longform-guard` | Native Cordis plugin | Built: may lift patterns from `dsh-novel-forge` (MIT) |
| Retrieval | dsh built-in filesystem and search tools (phase 1); optional MCP server (phase 2) | Reused |
| Profile | dsh profile + `cordis.patch.yml` combining the above | Built |

> **Verify:** plugin APIs, hook names and preset file formats must be checked against the current dsh docs and source before implementation (see §13). This spec describes behavior, not dsh API calls.

### 4.2 Roles

| Role | Reads | Writes | Suggested model |
|---|---|---|---|
| **Planner** | Outline, index, threads, character/world snapshots, manuscript (by search) | `work/brief.md` | Strongest available (e.g. DeepSeek Pro tier) |
| **Drafter** | Brief, `voice` skill, last ~400 words of the previous scene | `work/draft.md` | Flash tier is acceptable |
| **Continuity critic** | Draft, brief, the source passages the brief quotes, relevant snapshots | `work/continuity.md` | Strongest |
| **Style critic** | Draft, `voice` skill | `work/style.md` | Strong |
| **Reviser** | Draft, both critiques, brief, `voice` skill | `work/draft.md` (new version) | Same as drafter |
| **Updater** | Approved scene, brief, current records | Index, threads, snapshots, timeline | Strong |

Each role runs as a **separate subagent with its own fresh context**. Only files pass between roles; no conversation history does.

## 5. Project layout

```
my-novel/
├── PROJECT.md                  # title, premise, POV/tense rules, target length
├── outline/
│   ├── book.md                 # act structure, ending, themes          [≤ 2,000 tok]
│   └── acts/act-N.md           # chapter-level beats for each act       [≤ 2,500 tok each]
├── manuscript/
│   └── chNN/sMM.md             # one file per scene (stable anchor IDs)
├── records/
│   ├── index.md                # one-line pointers: what is where        [no cap; never loaded whole]
│   ├── threads.md              # OPEN threads only                       [≤ 3,000 tok]
│   ├── threads-archive.md      # paid/dropped threads                    [no cap; search only]
│   ├── timeline.md             # in-story chronology, terse              [≤ 3,000 tok]
│   ├── characters/<name>.md    # current-state snapshot                  [≤ 400 tok each]
│   └── world/<topic>.md        # rules, places, institutions             [≤ 600 tok each]
├── style/                      # source material for the voice skill
│   └── samples/*.md
├── work/                       # scratch for the current scene (cleared after commit)
│   ├── brief.md
│   ├── draft.md
│   ├── continuity.md
│   └── style.md
└── .longform/
    ├── config.yml              # budgets, models, filter list
    └── log/                    # per-scene run logs
```

Token counts are hard limits enforced by `longform-guard` (§8). Limits can be configured in `config.yml`.

## 6. File formats

### 6.1 Anchors
Every scene has a stable ID: `chNN/sMM` (for example `ch03/s02`). Pointers can add a short quoted phrase to locate a passage inside a scene: `ch03/s02 "You'll have the house"`. A scene that is split or moved keeps its old ID as an alias line at the top of the file.

### 6.2 `records/index.md`
One line per indexed item. Pointers only, no narration.

```
- [promise] Mara promises the house to Teo: ch03/s02 "You'll have the house"
- [object] The cracked compass first appears: ch01/s04 "needle that wouldn't settle"
- [fact] Teo is left-handed: ch02/s01 "switched the knife to his left"
- [motif] Rain on tin roof as memory cue: ch01/s01, ch05/s03, ch09/s02
```
Tags: `promise | secret | object | fact | motif | relationship | wound | rule | place`.

### 6.3 `records/threads.md` (open threads only)
```
## T-014 The house promise
state: planted | building
planted: ch03/s02 "You'll have the house"
touches: ch06/s01, ch08/s03
payoff target: Act 3 (outline/acts/act-3.md, ch24)
notes: Teo has not mentioned it since ch08. Pressure should rise before payoff.
```
States: `planted → building → paid | dropped`. When a thread reaches `paid` or `dropped`, the updater moves it to `threads-archive.md`, recording the payoff anchor.

### 6.4 `records/characters/<name>.md` (snapshot)
```
# Mara Velez
as of: ch09/s02
where: Lisbon, the flat above the bakery
wants (now): to sell the house before Teo returns
knows: Teo found the letter (ch08/s03); does NOT know about the debt
believes (wrongly): that her father forgave her
physical: scar on left palm; walks with a slight hitch since ch05
voice in dialogue: clipped, deflects with questions, never says "sorry"
open threads: T-014, T-019
```
Replaced on every update, never appended.

### 6.5 `work/brief.md` (scene brief: the only story context the drafter sees)
```
# Brief: ch10/s01        [≤ 2,000 tok]

## Purpose
What this scene must accomplish (from outline/acts/act-2.md, ch10).

## Beats
1. …
2. …
3. …

## POV / tense / setting
POV: Teo, close third, past tense. Night, the house, ~3 weeks after ch09.

## Cast state (excerpted from snapshots)
- Teo: wants…, knows…, does not know…
- Mara: (offstage; referenced only)

## Threads touched
- T-014 (building): raise pressure; do not resolve.

## Callbacks (verbatim, with anchors)
> "You'll have the house." (ch03/s02)
Use: Teo remembers the exact words; echo the cadence, don't quote it in full.

> "needle that wouldn't settle" (ch01/s04)
Use: the compass on the mantel, needle still unsettled.

## Must not
- Reveal the debt.
- Contradict: Teo is left-handed.

## Ends on
Image/beat the scene should land on.
```

### 6.6 `voice` skill
```
skills/voice/
├── SKILL.md                    # ≤ 1,200 tok: measurable rules + when to apply
└── references/
    ├── samples.md              # 3–5 excerpts, ≤ 1,800 tok total
    └── banned.md               # phrases/patterns to avoid (also used by the filter)
```
`SKILL.md` contains rules that can be measured, generated by a strong model from `style/samples/`, for example: average sentence length band, share of sentences opening with conjunctions, dialogue tag conventions, punctuation habits, paragraph length, attitude to metaphor density. The skill is loaded **only** by the drafter, the style critic and the reviser.

## 7. Per-scene loop

```
            ┌─────────────┐
 outline ──▶│   PLANNER   │──▶ brief.md ──[GATE A: author approves brief]
            └─────────────┘
                   │
            ┌─────────────┐
            │   DRAFTER   │──▶ draft.md
            └─────────────┘
                   │
       ┌───────────┴───────────┐
┌─────────────┐        ┌─────────────┐
│ CONTINUITY  │        │    STYLE    │   (parallel)
│   CRITIC    │        │   CRITIC    │
└─────────────┘        └─────────────┘
       └───────────┬───────────┘
            ┌─────────────┐
            │   REVISER   │──▶ draft.md (max 2 rounds)
            └─────────────┘
                   │
           [FILTER: banned patterns, hard fail → reviser]
                   │
           [GATE B: author approves/edits scene]
                   │
            ┌─────────────┐
            │   UPDATER   │──▶ records/* (size limits enforced)
            └─────────────┘
                   │
           [GATE C: author approves record diff] → commit, clear work/
```

### Steps in detail

1. **Plan.** The planner reads the outline beat for the scene, then `threads.md`, then searches `index.md` and the manuscript for every character, object and thread involved. It must open the actual source passages and copy verbatim quotes into the brief. It writes `brief.md` within its limit.
2. **Gate A.** The author can edit the brief. This is the cheapest place to steer.
3. **Draft.** The drafter receives only what is listed in §8.1. It writes the scene.
4. **Critique (in parallel).**
   - The continuity critic checks the draft against the brief, the quoted source passages and the snapshots. Output: a list of contradictions, each with an anchor and a severity (`fatal | warn`).
   - The style critic checks the draft against the `voice` rules and samples. Output: specific passages that sound off, with suggested rewrites.
5. **Revise.** Up to 2 rounds. Any remaining `fatal` continuity issue blocks the scene and goes to the author.
6. **Filter.** A deterministic regex/lexicon pass using `banned.md`. A hit sends the draft back to the reviser once. A second hit is reported to the author.
7. **Gate B.** The author approves or edits the scene. It is saved to `manuscript/chNN/sMM.md`.
8. **Update.** The updater proposes a diff to the records: new index lines, thread state changes, rewritten snapshots, timeline entries. Size limits are enforced. If a file would go over its limit, the updater has to compress or archive.
9. **Gate C.** The author approves the record diff. Commit (git recommended). Clear `work/`.

## 8. Context budgets (enforced)

### 8.1 Drafter input: allowlist
| Item | Limit |
|---|---|
| System prompt (drafter role) | ≤ 800 tok |
| `voice` skill (SKILL.md + samples) | ≤ 3,000 tok |
| `work/brief.md` | ≤ 2,000 tok |
| Tail of previous scene | ≤ 600 tok (~400 words) |
| **Total** | **≤ ~6,500 tok** |

The drafter has **no tools** except writing `work/draft.md`. It cannot search or read other files.

### 8.2 Other roles (soft targets, logged)
| Role | Target input |
|---|---|
| Planner | ≤ 40k tok per scene (search results included) |
| Continuity critic | ≤ 15k tok |
| Style critic | ≤ 8k tok |
| Updater | ≤ 15k tok |

## 9. `longform-guard` plugin requirements

| ID | Requirement |
|---|---|
| G1 | **Drafter context isolation.** When the drafter role runs, assemble the context only from the §8.1 allowlist and remove everything else. Fail closed. |
| G2 | **Size limits on files.** Intercept writes to `records/*`, `outline/*` and `work/brief.md`. Count tokens. Reject writes that go over a limit, with an error telling the agent to rewrite to fit. |
| G3 | **Snapshot replacement.** Reject writes to `characters/*` and `world/*` that only add to the end of the existing file (detect appended diffs). |
| G4 | **Anchor validation.** Every anchor in `brief.md`, `index.md` and `threads.md` must resolve to an existing scene file, and every quoted phrase must appear in it verbatim. Reject unresolved ones. |
| G5 | **Loop orchestration.** Run the §7 pipeline, with gates as explicit pauses for the author. |
| G6 | **Banned-pattern filter.** A deterministic pass over drafts using `banned.md`. Report hits with offsets. |
| G7 | **Archive rule.** On a thread state change to `paid` or `dropped`, move the entry to `threads-archive.md`. |
| G8 | **Logging.** For each scene: per-role token counts, files read, critic results, revision rounds, gate decisions. Written to `.longform/log/chNN-sMM.json`. |
| G9 | **Config.** All limits, model choices per role, round caps and filter paths come from `.longform/config.yml`. |

G4 (anchor validation) is the main defense against hallucinated callbacks. It should not be skipped.

## 10. Retrieval

**Phase 1 (default):** dsh's built-in filesystem tools plus ripgrep-style search over `manuscript/` and `records/`. The planner searches by character name, object, thread ID and key phrase. For a single novel, lexical search on exact names and phrases is precise and easy to explain.

**Phase 2 (only if phase 1 misses):** add semantic search for vague queries ("scenes where Teo feels abandoned"). Options: an English-capable MCP server such as `novel-mcp` (MIT, FTS5 with optional embeddings), or a small local embedding index over scene files. Search returns anchors only; the planner still opens the source and quotes it.

## 11. Bootstrapping

1. **Voice:** collect 5–20 samples (2–10k words) into `style/samples/`. A strong model generates `SKILL.md`, `samples.md` (best 3–5 excerpts) and `banned.md`. The author reviews.
2. **Outline:** write `outline/book.md` and the act files. Keep them forward-looking.
3. **Existing manuscript (if any):** split it into scene files with IDs, then run the updater over each scene in order to build the index, threads, snapshots and timeline. Review the result before writing new scenes.

## 12. Evaluation

| What | How | Pass bar (initial) |
|---|---|---|
| Continuity | Seed 20 known facts/promises in early chapters; check that later scenes using them get them right | ≥ 95% correct, 0 unflagged contradictions |
| Callback accuracy | G4 validation rate; author spot-checks that callbacks land | 100% anchors resolve |
| Voice consistency | Stylometry (function-word frequencies, Burrows' Delta) between the samples and each chapter; track over time | No upward drift trend across chapters |
| Voice (human) | Blind lineup: real excerpt vs. generated, shown to readers who know the voice | Generated not reliably picked out on short excerpts |
| Context stability | Drafter input tokens from G8 logs | Stays flat as the manuscript grows |
| Cost | Tokens per approved scene, by role | Tracked; no target yet |

## 13. Milestones

| Milestone | Deliverable | Exit criteria |
|---|---|---|
| **M0: Prompt-only prototype** | Project layout, templates, preset with the 6 role prompts, manual loop in dsh | 3 scenes written end to end, run by hand |
| **M1: Voice skill** | `voice` skill generated and tuned | Style critic flags < 3 issues per scene on average |
| **M2: Guard plugin** | `longform-guard` with G1, G2, G4, G6, G8 | Drafter context verifiably limited to the allowlist (from logs) |
| **M3: Full loop** | G3, G5, G7, G9; gates in dsh | 1 full chapter with no manual orchestration besides the gates |
| **M4: Evaluation** | §12 harness | Baseline numbers recorded |
| **M5 (optional)** | Phase 2 retrieval | Only if continuity eval shows search misses |

**Before M2:** read the `dsh-novel-forge` source (MIT). If its budgeted briefing and fact-ledger code is clean, forking it and removing the Chinese-specific parts (tokenizer, platform reviews, AI-prose scan) may replace much of M2/M3. Make the call after reading the code.

## 14. Risks and open questions

| Risk | Mitigation |
|---|---|
| dsh is a developer preview with breaking changes | Pin the dsh version; keep the plugin small; put behavior in config and prompts where possible |
| Plugin API differs from what this spec assumes | Spike in week 1: confirm hooks for context assembly, intercepting file writes and subagent orchestration. Use `dsh --dump-config` to inspect the plugin tree |
| Planner misses relevant history it didn't know to look for | Open-threads ledger as the safety net; continuity critic; phase 2 semantic search |
| Wrong facts committed to records and spreading to later chapters | Gate C (author approves record diffs); git history; G4 anchor validation |
| Style critic over-corrects into caricature | Critic must cite a specific rule or sample for each flag; cap revision rounds |
| Cost of the strong model in the planner and critics | Log per-role tokens; try Flash for the style critic if quality holds |

**Open questions**
1. Exact dsh mechanism for limiting a subagent's context (context-policy plugin vs. a custom loop plugin)?
2. Does dsh's skill loader allow loading a skill only for some roles, or does the guard need to inject it?
3. Is scene-level granularity right, or should some books use chapter-level files?
4. Tokenizer for size limits: use the DeepSeek tokenizer if available, otherwise approximate (chars/4) with a safety margin.

## 15. Dependencies and licensing

- dsh (MIT), pinned version.
- Code borrowed from `dsh-novel-forge` (MIT) and `NovelForge` (MIT) keeps their license notices.
- Avoid AGPL dependencies (e.g. `mcp-writing`) unless the project is AGPL-compatible.
- No hosted services required; model API keys are read from environment variables.

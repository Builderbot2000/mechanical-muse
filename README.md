# Mechanical Muse

A standalone engine for writing long fiction with language models: like SillyTavern, but built for novels. Every model call sees exactly what it needs, and the story lives in plain files.

| Read | For |
|---|---|
| [SPEC.md](SPEC.md) | What we are building and how it works |
| [GOAL.md](GOAL.md) | The experiment it is tested with |
| [requirements.xlsx](requirements.xlsx) | Requirements, test results, known issues, open questions |

## Status

**The engine is not built yet.** This repo holds the earlier prototype on DeepSeek Harness (dsh); parts of it carry over (SPEC.md §11).

| Part | State | In the engine |
|---|---|---|
| `packages/core`: records, context builders, validators, style measurement, book parser, command line | Built; 25 unit tests pass | Mostly kept |
| `preset/`: role prompts | Planner and drafter run on DeepSeek Flash; the rest on the free stub only | Adapted or replaced |
| `packages/guard`: dsh plugin, spend limits, experiment runner | Built; passes on the stub, and one paid demo scene | Retired |
| Projects, presets, cards, coordinator, evaluator loop, app | Not started | Next: SPEC.md §14 |

## Quick start

```sh
npm install
npm test                                   # 25 unit tests, free
npm run typecheck
npm run test:wire                          # dsh plugin on a stub model, free
node packages/core/src/cli.ts init ../my-novel
node packages/core/src/cli.ts --root ../my-novel lint
```

Try it on the bundled test novel:

```sh
R=packages/core/test/fixtures/salt-house
node packages/core/src/cli.ts --root $R scout ch03/s01            # what the planner starts from
node packages/core/src/cli.ts --root $R context drafter ch03/s01  # exactly what the drafter sees
node packages/core/src/cli.ts --root $R context drafter ch03/s01 --full
node packages/core/src/cli.ts --root $R filter $R/work/draft.md
```

## Paid runs

Scripts with `--spend` use DeepSeek credits, and every such run needs the user's approval first. They read `DEEPSEEK_API_KEY` from `.env`, and keep their output in `runs/`.

| Script in `packages/guard/scripts/` | Does |
|---|---|
| `experiment.ts experiments/kaede-syndrome.yml --stub` | The prototype experiment, short and **free** |
| `paid-test.ts --spend` | **Paid:** one demo scene, planner and drafter; at most 12 calls |

The full paid experiment waits for the engine; see [GOAL.md](GOAL.md).

## Commands

| Command | Does |
|---|---|
| `init <dir>` | new novel project from the template |
| `lint` | re-validates every anchor, quote, size cap and record format. Run after editing prose |
| `check <file> [--scene id]` | validates one file the way the write tools will |
| `scout <scene>` | the dossier: tagged characters, places, threads, index lines, verbatim source passages (prior scenes only) |
| `context <role> <scene>` | a role's full context with per-part token counts; `--full` for the text, `--json` for logs |
| `filter <file>` | banned-pattern hits with line and column |
| `archive` | moves paid/dropped threads and old timeline entries to the archive files |
| `voice measure` | `style/samples/` → `voice/profile.json` (every 5th passage held out) |
| `voice report <file>` | a text's metrics against the author's ranges, plus Delta-style distance |
| `voice lexicon <author> <baseline>` | words the author favours and avoids (log-odds) |

## Layout

```
packages/core/src/
  context.ts      one builder per role = that role's row of the context matrix
  scout.ts        deterministic retrieval → dossier
  anchors.ts      anchor parsing, verbatim quote validation (G4), quote windows
  caps.ts lint.ts size limits (G2), whole-project lint, checkWrite for tools
  snapshot.ts     snapshot schema + as-of rules (G3)
  threads.ts      thread format, thread and timeline archiving (G7)
  filter.ts       banned patterns (G6)
  stylometry.ts   metrics, profile bands, Delta, log-odds lexicon
  voice.ts        voice slices: modes from brief, techniques, exemplar selection
  outline.ts      act-file beats with @character #thread %term ~place tags
  log.ts          per-scene JSON logs (G8)
  source.ts       book parser; longest run of copied words
packages/guard/   dsh plugin (src/), test and experiment scripts (scripts/)
preset/           role prompts; templates/; voice/ and experiment/ prompts
templates/novel/  new-project skeleton
examples/         demo novel
experiments/      experiment inputs
runs/             kept output of paid runs
docs/             the previous spec, which the G numbers above refer to
```

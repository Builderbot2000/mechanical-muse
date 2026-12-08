# Mechanical Muse

A standalone engine for writing long fiction with language models: like SillyTavern, but built for novels. Every model call sees exactly what it needs, and the story lives in plain files.

| Read | For |
|---|---|
| [SPEC.md](SPEC.md) | What we are building and how it works |
| [GOAL.md](GOAL.md) | The experiment it is tested with |
| [requirements.xlsx](requirements.xlsx) | Requirements, test results, known issues, open questions |

## Status

**The foundation and the evaluator loop are built. Only practice has run on the real API so far.** It can manage projects, assemble exact context, learn an author's voice from real passages, and take a scene from plan to saved records. It has no coordinator and no app. SPEC.md §11 lists every part.

## Quick start

Needs Node 22.18 or later.

```sh
npm install
npm test                    # free: uses a fake DeepSeek API
npm run typecheck
npm run muse -- new my-book
npm run muse -- --project my-book lint
```

See exactly what an agent would get, free, on the bundled test novel:

```sh
R=packages/core/test/fixtures/salt-house
npm run muse -- --root $R preview writer ch03/s01 --full
```

## Commands

Run `npm run muse` for the full list. Choose a project with `--project <name>`, or any folder with `--root <dir>`.

| Command | Does |
|---|---|
| `new <name>`, `projects`, `presets` | Create or list projects, list presets |
| `preview <agent> <scene>` | The exact packet, what was left out and why; `--full` for the text |
| `passages <book.txt>` | Add a book's passages to learn the voice from; `--skip=1` leaves chapter 1 out |
| `practice --spend` | **Paid:** learn the voice. DeepSeek writes `voice/style-guide.md` |
| `run <scene> --spend` | **Paid:** write a scene with DeepSeek. Reads `DEEPSEEK_API_KEY` from `.env` |
| `experiment <input.yml> <run> --spend` | **Paid:** one unattended run of GOAL.md, in `runs/`. `--stop-after=calibrate` only tests the judge. Run it again to resume |
| `lint` | Re-validates every anchor, quote, size cap and record. Run after editing prose |
| `scout <scene>` | What search finds for the planner |
| `voice measure`, `voice report <file>` | Style measurements, for scoring only |

Every paid run needs the user's approval first.

## Where things go

```
workspace/                  yours; not in git
  library/general/          cards used in every project
  library/genre/<genre>/    cards for one genre
  library/voice/<author>/   cards for one author; real passages in passages/<kind>/
  presets/<preset>.yml      levers, and each agent's recipe
  projects/<project>/
    project.yml             preset, genre, voice, lever overrides
    story/  voice/          this book's own cards
    outline/  manuscript/  records/  work/  log/
```

A card is a short Markdown file. Labels at the top are optional:

```
---
roles: [writer]       # empty: all
when: [dialogue]      # kinds of task; empty: always
priority: 1           # lowest is left out first
required: true        # or refuse the order
replaces: general/x   # overrides a card in a broader tier
---
The guidance.
```

## Code

```
packages/core/src/      project files, records, search, validators, style measurement; no network
packages/engine/src/
  client.ts limits.ts   DeepSeek calls, and hard limits on a run
  agent.ts tools.ts     one agent, and the tools agents may use
  cards.ts sources.ts   what can go into a packet
  packet.ts             work order → exact packet, or a refusal
  order.ts              run one work order, and log it
  pipeline.ts           the scene loop
  evaluator.ts          notes to the writer; which version is closer
  practice.ts           learning the voice on real passages
  judge.ts score.ts     blind scoring
  setup.ts              a book and a premise → outline and records
  experiment.ts         one unattended run, from premise to score
  workspace.ts cli.ts   projects and presets; the muse command
prompts/                each agent's job
cards/                  fixed cards, for any book
templates/novel/        new-project skeleton
examples/               demo novel
```

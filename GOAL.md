# Testing goal

Set 2026-12-07; updated 2026-12-08 for [SPEC.md](SPEC.md) v1.0.

**Build a harness that gets DeepSeek Flash to write a fanfic chapter of the test text (*Rascal Does Not Dream of Bunny Girl Senpai*, vol. 1) in which the female lead, Mai, has a different character's Adolescence Syndrome (Kaede's), and that reads identically to the original chapter in tone, writing style and content richness.**

This is harder than before: by default, the writer now sees none of the author's prose. If it falls short, we learn how much of a style a context set can carry.

## Who does what

| | Does | Never does |
|---|---|---|
| **DeepSeek Flash**, via DeepSeek's own API | Trains the style; plans, writes, evaluates and revises the chapter | Gives the final verdict |
| **User** | Picks the premise; approves paid runs; reads the result blind | Steers a run that counts |
| **Claude** | Builds the harness; adjusts the loop and who gets what context | Writes or edits stories, rules, evaluations or verdicts |

If the evaluator misses something, we fix how it works; we do not tell it what to look for.

## The test

**Question:** without interference, can Flash consistently emulate this writing personality?

- **Input:** the book and one premise line ([experiments/kaede-syndrome.yml](experiments/kaede-syndrome.yml)). Every prompt works for any book.
- **Benchmark:** chapter 1, about 11,800 words. Training uses chapters 2–5 only. Story setup may read the whole book, for facts.
- **Unattended:** once started, a run uses automatic training, then "write a chapter". Nobody steers it.
- **Starting profiles:** a run may inherit existing profiles, as any work would, whether trained automatically or steered by the user. The profiles it starts from are recorded and frozen, so every run of a test starts from the same ones. Each run starts with an empty work.
- **Consistent:** at least three chapters from the same harness and starting profiles. Failed runs count; no picking the best.
- **Reported with the result:** whether the starting style was trained automatically or steered. A pass from an automatic profile shows Flash found the style itself; a pass from a steered one shows it can keep to a style once shaped.

Between tests, Claude may change the harness, only in ways that would suit any book.

**Why these rules:** the question is whether *Flash* can do it, so nobody steers a run once it starts, and Claude never supplies style. Holding chapter 1 back shows it learned the author rather than the chapter. Several runs show it was not luck. The reasoning behind the engine itself is in SPEC.md §13.

## Pass bar *(start)*

| Quality | Test | Pass |
|---|---|---|
| **Tone and style** | The user picks the real passage from 10 real/generated pairs per chapter | Right in at most 60% of all pairs |
| **Richness** | In each pair, the user also picks the richer passage | The generated one at least 40% of the time |
| **Length** | Word count | Every chapter within 15% of chapter 1 |
| **Story** | The syndrome drives the plot and fits canon | No serious continuity errors in any chapter |
| **Originality** | Longest run of words shared with the book (code) | At most 8, apart from names and stock phrases |

Pairs are shown in random order, about 400 words a passage, with names masked. Style measurements by code may be recorded, but decide nothing.

**Weak spot:** the user knows the book and the premise, so may recognize a passage by its events. The user marks such pairs and they are left out; at least 20 must remain. If too few do, we need a reader who does not know the book.

## Content rule

For any book: never sexualize a character who is a minor.

## Stages

| Stage | What | State |
|---|---|---|
| 1. Plumbing | One paid demo scene, on the old prototype | Passed 2026-12-08 |
| 2. Judge tests | Can Flash judge? Two paid tests | Failed the second, 2026-12-08; the user judges instead |
| 3. Development | Steered training and the four-way test | Built 2026-12-08 on a fake API; paid runs planned in [docs/PLAN-stage-1.md](docs/PLAN-stage-1.md), not yet approved |
| 4. Pilot | One unattended run | Automatic training and "write a chapter" are built; the unattended runner (old `experiment` command) was removed and needs rebuilding |
| 5. Test | Three or more unattended runs | Waits for the pilot |

Every paid run needs the user's approval.

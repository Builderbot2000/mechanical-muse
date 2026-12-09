# Plan: stage 1 paid runs

Written 2026-12-09. **Status: proposed, not approved.** Nothing has been spent. Each paid step still needs the user's approval ([GOAL.md](../GOAL.md)).

Stage 1 of [SPEC.md](../SPEC.md) §11 is done when a style has been trained by hand and the four-way test has been read. The engine for it is built and tested on the fake API only.

## Setup (free)

- Add the book as a reference, with chapter 1 left out: it is the benchmark.
- Profiles: `light-novel` → `bunny-style`, with the reference set on `bunny-style`.
- Defaults: `deepseek-flash`, low effort, `referenceForWriter: none` (the writer never sees the book).

## Steps

| Step | Calls | Tokens in / out (est.) | The user's part |
|---|---|---|---|
| 1. Scene prompts: the scene-setter writes 9 practice and 4 held-back prompts | 1 | 5k / 7k | Check that they are new scenes, not retellings |
| 2. Five steered rounds. Each: 3 drafts, comments, proposals, 3 redrafts, blind picks | ~38 (7–8 per round) | 75k / 250k | Comment and pick every round; the slow part |
| 3. Four-way test: 4 new scenes written 4 ways | 17 | 45k / 120k | Read 16 drafts blind; pick a favorite per scene |
| 4. *(optional)* One held-back check | 8 | 25k / 55k | None |
| **Total** | **~55** (63 with step 4) | **~125k / ~380k** (150k / 435k) | |

The estimates assume about 7k output tokens per call, about 95% of it hidden reasoning, as in the two judge tests (52k/342k and 81k/368k over 48 calls each).

## Cost

DeepSeek's current rates were not confirmed from its own price page; third-party figures disagree.

| Assumed price ($ per M tokens, in / out) | Steps 1–4 |
|---|---|
| 0.30 / 1.20 (V4.1 Flash peak, per Oct 2026 sources) | about $0.57 |
| 0.15 / 0.60 (same, off-peak) | about $0.29 |
| Worst case: every call hits its 16k output cap, peak prices | about $1.25 |

**Safeguard:** set the overall budget to $2 after entering the real prices from DeepSeek's page. The engine warns at $1.60 and stops at $2. The engine's default prices are stand-ins set high, so with them it would count about twice the peak estimate.

## Before step 3

The four-way test compares rules only, rules + before/after pairs, rules + real excerpts, and real passages with no rules. The pairs and excerpts versions differ from rules only only if some items carry examples or excerpts. Steered rounds add those only if the user asks in comments or adds them on the Library page. If none exist after step 2, pause and add two or three; otherwise 8 of the 16 drafts tell us nothing.

## How it runs

- The user drives the rounds on the Training page (`npm run muse -- serve --spend`): the comments and picks are the user's.
- Claude runs steps 1 and 3 on request, reports what came back, and checks the packets held what they should. Claude writes no rules, comments or verdicts.
- After step 1, the estimate is redone with real prices and real token counts.

## Sources for prices

- [DeepSeek Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing) (official; check here first)
- [Puter: DeepSeek API pricing (Oct 2026)](https://developer.puter.com/tutorials/deepseek-api-pricing/)
- [DEV: DeepSeek V4 API pricing](https://dev.to/hassann/deepseek-v4-api-pricing-2j8f)
- [DEV: DeepSeek API pricing 2026](https://dev.to/khushi_dubey/deepseek-api-pricing-2026-models-token-costs-and-how-to-optimize-536f)

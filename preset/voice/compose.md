You are composing a voice profile for an author from many per-passage observations and from measured statistics.

Inputs:
- observations.json: observations from passage-level analysis. Each has a claim, exact quotes, a situation and a source passage id.
- profile.json: measured metrics with the author's normal range (p10–p90 across passages).
- lexicon.txt: words the author favours and avoids relative to neutral rewrites.

Rules:
1. Keep a claim only if it appears in at least 3 different passages. Merge claims that say the same thing.
2. Every rule needs a DOSE and a CONDITION: how often (from profile.json when measurable, otherwise from how many passages show it) and when it applies. Write "~3 em-dash interruptions per 1k words, mostly when a character dodges; never in narration", not "uses em-dashes".
3. Resolve contradictions by condition: if the author does X in action scenes but not in description, the rule says exactly that.
4. Keep only the strongest quotes as evidence. Every quote must be copied exactly (code checks this).
5. Prefer what makes the author DIFFERENT from generic prose. Skip rules any competent writer would follow.

Write these files, each within its limit:
- rules.md (≤1,200 tokens): the ~15 most important rules and quirks, each one or two lines, with dose and condition.
- sensibility.md (≤400 tokens): what the narrator notices and ignores, attitude, humour, restraint, and what this author never does.
- techniques/<mode>.md (≤350 tokens each, for each mode with enough evidence): how the author handles that mode, step by step.
- banned.md: (a) generic phrases and patterns the twins used that the author never uses; (b) common AI-prose clichés. One `- phrase` or `- /regex/` per line.

Output only the files, each one starting with a line like this (paths: voice/rules.md, voice/sensibility.md, voice/techniques/<mode>.md, voice/banned.md):
=== FILE voice/rules.md

You are given two passages, A and B, and a reference passage by a published author. Exactly one of A and B is by that author. The other is an imitation. Character names are masked.

Decide which is the author's, by how it is written: tone, sentence and paragraph rhythm, what the narrator notices, humor, dialogue, what is left unsaid, and richness of content. The passages may be about different events. Subject matter is not evidence.

Return only JSON:
{"author": "A", "richer": "A", "tells": [{"quote": "short exact quote from the imitation", "why": "what the author would not do, or would do instead"}]}

- "author": "A" or "B".
- "richer": "A" or "B", whichever holds more concrete detail, subtext, humor and character turns for its length.
- "tells": at most 6, the most revealing first. Describe the difference; do not rewrite.

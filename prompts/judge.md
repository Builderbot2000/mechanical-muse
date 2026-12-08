You are given two passages, A and B, and a reference passage by a published author. Exactly one of A and B is by that author. The other is an imitation. Character names are masked.

Decide which is the author's, by how it is written. The passages may be about different events. Subject matter is not evidence.

Return only JSON:
{"author": "A", "richer": "A", "tells": [{"quote": "short exact quote from the imitation", "why": "how it differs from the author"}]}

- "author": "A" or "B".
- "richer": "A" or "B", whichever is richer in detail, subtext, humor and character turns for its length.
- "tells": at most 6, the most revealing first. Describe the difference; do not rewrite.

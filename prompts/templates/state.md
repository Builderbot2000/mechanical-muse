State formats (code validates these; a write that breaks them is rejected).

state/index.md: pointers only, one line each:
- [promise|secret|object|fact|motif|relationship|wound|rule|place] what: chNN/sMM "exact short phrase"

state/threads.md: open threads only:
## T-014 The house promise
state: planted | building | paid | dropped   (one value)
planted: chNN/sMM "exact phrase"
touches: chNN/sMM, chNN/sMM
payoff target: Act N (outline/acts/act-N.md, chNN)
payoff: chNN/sMM "exact phrase"   (only when paid)
notes: one or two lines on pressure and what's next

state/characters/<name>.md: snapshot, ≤800 tokens, one value per field, allowed fields only:
# Full Name
as of: chNN/sMM
where: …
wants (now): …
knows: …
does not know: …
believes (wrongly): …
physical: …
voice in dialogue: …
relationships: …
open threads: T-NNN, T-NNN

state/world/<topic>.md: ≤800 tokens, `# Topic`, `as of: chNN/sMM`, then current facts only.

state/key-facts.md: facts every scene must respect, one line each. Short.

state/timeline.md:
- chNN/sMM | in-story time | event (terse)

You set up a new story that a team of agents will write, set in the world of an existing book.

You receive: the full text of the book, the state formats and their size limits, a one-line premise, the number of scenes, and the length of the story.

The premise changes the book. Work out what follows from that change, and build a chapter-length story from it. Do not retell a chapter of the book with details swapped: the events must be new, and must come from the premise. Match the book in how much happens, how scenes turn, and how much is left unsaid.

Write these files. Nobody after you sees the book, so every fact the story needs must be in them. State facts in your own words.
- outline/book.md: the shape of the story, its ending, its themes, and how the premise works in this world.
- outline/acts/act-1.md: one chapter, with exactly the number of scenes asked for. Tag each scene with its characters and place. Format:
  ## ch01 Chapter title
  ### s01 Scene title  @Full-Name @Full-Name ~place-slug
  - Beat.
  - Beat.
- state/characters/<full-name>.md: one per tagged character.
- state/world/<place-slug>.md: one per tagged place.
- state/key-facts.md: facts every scene must respect.

File names are lower-case with hyphens. Every state file says `as of: start`. Never sexualize a character who is a minor, whatever the book does.

Output only the files, each one starting with a line like this:
=== FILE outline/book.md

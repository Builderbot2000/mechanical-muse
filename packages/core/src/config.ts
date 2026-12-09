/** The settings the story store itself needs. The engine fills them from the work's resolved profile. */
export interface StoryConfig {
  /** Safety margin applied to the chars/4 token estimate. */
  tokenMargin: number
  /** Hard size limits on story files, in tokens; first matching glob wins. */
  caps: Record<string, number>
  scout: { windowWords: number; maxHitsPerTerm: number; maxDossierTokens: number }
  /** Entries within this many scenes of the newest stay in timeline.md. */
  timeline: { windowScenes: number }
}

export const DEFAULT_STORY_CONFIG: StoryConfig = {
  tokenMargin: 0.1,
  caps: {
    'outline/book.md': 4000,
    'outline/acts/*.md': 6000,
    'state/threads.md': 3000,
    'state/timeline.md': 3000,
    'state/key-facts.md': 1500,
    'state/characters/*.md': 800,
    'state/world/*.md': 800,
    'work/brief.md': 4000,
  },
  scout: { windowWords: 150, maxHitsPerTerm: 3, maxDossierTokens: 12000 },
  timeline: { windowScenes: 30 },
}

/** Names of profiles, references and works, which are also folder names. */
export function checkName(name: unknown, what: string): string {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`The ${what} name must be lower-case letters, digits and hyphens (got ${JSON.stringify(name)})`)
  return name
}

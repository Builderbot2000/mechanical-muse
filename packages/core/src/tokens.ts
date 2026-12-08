/**
 * Token estimate used for size caps. chars/4 plus a safety
 * margin. Real usage, reported by the provider, is logged separately.
 */
export function estimateTokens(text: string, margin = 0.1): number {
  if (!text) return 0
  return Math.ceil((text.length / 4) * (1 + margin))
}

export function wordCount(text: string): number {
  const m = text.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu)
  return m ? m.length : 0
}

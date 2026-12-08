/**
 * Token estimate used for size caps. dsh itself only offers a character
 * heuristic (token-meter), so we use chars/4 plus a safety margin and log real
 * provider usage separately.
 */
export function estimateTokens(text: string, margin = 0.1): number {
  if (!text) return 0
  return Math.ceil((text.length / 4) * (1 + margin))
}

export function wordCount(text: string): number {
  const m = text.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu)
  return m ? m.length : 0
}

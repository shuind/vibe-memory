/** Lightweight, zero-dependency token estimator calibrated for mixed CJK + Latin/code text. */

/**
 * Estimate token count conservatively for MEMORY.md hard budget enforcement.
 * - CJK / fullwidth characters: ~0.65 tokens/char (BPE splits common CJK chars at 0.5–1 tok)
 * - ASCII / Latin / digits / code: ~0.27 tokens/char (~3.7 chars/token)
 * - Other non-ASCII symbols/emoji: ~1.0 token/char
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  let cjk = 0
  let ascii = 0
  let other = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      ascii++
    } else if (
      (code >= 0x3000 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++
    } else {
      other++
    }
  }
  return Math.ceil(cjk * 0.65 + ascii * 0.27 + other)
}

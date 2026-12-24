/** Keep identifiers and short keywords literal. For unspaced Chinese questions,
 * also try overlapping pairs, without needing a dictionary or a second index. */
export function tokenizeQuery(query: string) {
  const parts = query.toLowerCase().split(/[\s，。！？、；：“”‘’（）【】,!?;]+/u).filter(Boolean)
  const terms = [...new Set(parts)]
  const pairs = new Set<string>()
  for (const part of terms) {
    for (const run of part.match(/\p{Script=Han}{5,}/gu) ?? []) {
      // Common question openers should not match every other question in the library.
      for (const phrase of run.split(/为什么|为何|怎么|如何|什么|哪些|哪里/)) {
        const chars = Array.from(phrase)
        for (let i = 1; i < chars.length; i++) pairs.add(chars[i - 1]! + chars[i]!)
      }
    }
  }
  return { terms, pairs: [...pairs] }
}

export type RecallQuery = ReturnType<typeof tokenizeQuery>

/** Require multiple distinct overlaps in the same passage, not a single common word. */
export function phraseCoverage(text: string, pairs: readonly string[]): number {
  if (pairs.length < 2) return 0
  let matches = 0
  for (const pair of pairs) if (text.includes(pair)) matches++
  return matches >= 2 && matches * 3 >= pairs.length ? matches / pairs.length : 0
}

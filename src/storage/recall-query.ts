/** Remove balanced presentation wrappers without changing identifiers such as
 * fn(x), array[0], std::vector<int>, C++, source:key or file paths. */
function unwrapQueryTerm(term: string): string {
  const wrappers: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
  while (term.length >= 2 && wrappers[term[0]!] === term.at(-1)) {
    const open = term[0]!
    const close = wrappers[open]!
    let depth = 0
    let enclosesWholeTerm = true
    for (let i = 0; i < term.length; i++) {
      if (term[i] === open) depth++
      if (term[i] === close) depth--
      if (depth === 0 && i < term.length - 1) { enclosesWholeTerm = false; break }
    }
    if (!enclosesWholeTerm || depth !== 0) break
    term = term.slice(1, -1)
  }
  return /^[()[\]{}]+$/.test(term) ? '' : term
}

/** Keep identifiers and short keywords literal. Quotes/backticks are presentation
 * delimiters here, not a phrase-query language. Keep apostrophes inside words.
 * For unspaced Chinese questions, also try overlapping pairs without an index. */
export function tokenizeQuery(query: string) {
  const parts = query.toLowerCase().split(/[\s，。！？、；：“”‘’（）【】,!?;"`]+|(?<![\p{L}\p{N}_])'|'(?![\p{L}\p{N}_])|(?<=\p{Script=Han})(?=[a-z])|(?<=[a-z0-9])(?=\p{Script=Han})/u)
    .map(unwrapQueryTerm).filter(Boolean)
  const terms = [...new Set(parts)]
  const pairs = new Set<string>()
  for (const part of terms) {
    for (const run of part.match(/\p{Script=Han}{4,}/gu) ?? []) {
      // Common question openers should not match every other question in the library.
      for (const phrase of run.split(/为什么|为何|怎么|如何|什么|哪些|哪里/)) {
        const chars = Array.from(phrase)
        for (let i = 1; i < chars.length; i++) pairs.add(chars[i - 1]! + chars[i]!)
      }
    }
  }
  return { terms, pairs: [...pairs] }
}

/** Narrow shorthand for a whole recency request only. In ordinary text, a
 * mention of a model is a search term, not evidence that it ran the session. */
export function recentModelQuery(query?: string): string | undefined {
  const match = query?.trim().match(/^(?:看下|看看|查下|查一下)?\s*(gpt(?:-\d[\w.-]*)?|gemini|claude|deepseek)\s*的?\s*(?:最新|最近|刚才)(?:的|一条|一场)?(?:对话|聊天|会话)[?？。]?$/i)
  return match?.[1]?.toLowerCase()
}

/** Bare days are calendar days in the same local time displayed in results. */
export function timeBoundary(input: string): number {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(input)
  const t = /^\d{13}$/.test(input) ? Number(input) : Date.parse(day ? `${input}T00:00:00` : input)
  if (!Number.isFinite(t) || (day && new Date(`${input}T00:00:00Z`).toISOString().slice(0, 10) !== input)) {
    throw new Error(`Invalid time: ${input}. Expected YYYY-MM-DD, ISO timestamp or Unix milliseconds.`)
  }
  return t
}

export type RecallQuery = ReturnType<typeof tokenizeQuery>

/** Require multiple distinct overlaps in the same passage, not a single common word. */
export function phraseCoverage(text: string, pairs: readonly string[]): number {
  if (pairs.length < 2) return 0
  let matches = 0
  for (const pair of pairs) if (text.includes(pair)) matches++
  return matches >= 2 && matches * 3 >= pairs.length ? matches / pairs.length : 0
}

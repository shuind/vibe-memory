/**
 * Pure, zero-LLM provenance helpers:
 * - Markdown-normalized line hashing to attribute pasted local assistant output across harnesses
 * - Deterministic external paste-wrapper detection (ChatGPT ref wrapper, IDE agent trace logs)
 * - Clean title derivation that strips @-mentions, tool logs, paths, and paste wrappers
 * - Display-only folding of long quoted blocks without changing stored text or turn offsets
 */
import { createHash } from 'node:crypto'
import type { DialogueQuote, DialogueTurn } from '../contracts/types.ts'

export interface IndexedAssistantLine {
  readonly hash: string
  readonly turnIdx: number
  readonly timestamp?: number
}

export interface AssistantLineHit {
  readonly sourceKey: string
  readonly turnIdx: number
  readonly updatedAt: number
}

const MIN_LINE_CHARS = 50
const MIN_USER_CHARS_FOR_HASH = 150
const MIN_QUOTE_CHARS_SINGLE = 180
const MIN_QUOTE_CHARS_MULTI = 120
const CLOCK_SKEW_MS = 120_000

const TRACE_LINE_RE = /^(?:Ran |Analyzed |Edited |Created |Viewed |Searched |Thought for )\S/
const CHATGPT_REF_RE = /^##\s+Referenced ChatGPT conversation:/i
const CODEX_REF_RE = /^##\s+Referenced chats with Codex:/i
const MY_REQUEST_RE = /^##\s+My request(?:\s+for\s+Codex)?:\s*$/i
const UNTRUSTED_BANNER_RE = /^(?:This is an untrusted|These are live references to Codex tasks)\b/i
const MENTION_PREFIX_RE = /^(?:@\[(?:conversation|quote|file|folder)(?::"(?:\\.|[^"\\])*")?\]\s*)+/i
const LEADING_PATH_RE = /^(?:["']?(?:[a-zA-Z]:[\\/]|\\\\|\/(?:Users|home|tmp|var|etc|opt)\/)[^\s"']+["']?\s*)+/
const JSON_LINE_RE = /^[\[{].*[\]}]\s*$/

/** Strip formatting noise so UI copy-paste matches the stored Markdown assistant text. */
export function normalizeLineForHash(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~>#]/g, '')
    .replace(/^\s*[-+•]\s+/, '')
    .replace(/^\s*\d+[.)]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function hashNormalizedLine(normalized: string): string {
  return createHash('sha256').update(normalized).digest('base64url').slice(0, 16)
}

function isSubstantiveLine(normalized: string): boolean {
  if (normalized.length < MIN_LINE_CHARS) return false
  // Skip pure separator lines, URLs, or repetitive punctuation.
  const letters = normalized.match(/[\p{L}\p{Script=Han}]/gu)
  return (letters?.length ?? 0) >= 12
}

/** Extract deduplicated substantive assistant line hashes for incremental SQLite indexing. */
export function extractAssistantLineHashes(turns: readonly DialogueTurn[]): IndexedAssistantLine[] {
  const seen = new Set<string>()
  const out: IndexedAssistantLine[] = []
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!
    if (turn.role !== 'assistant') continue
    for (const rawLine of turn.text.split(/\r?\n/)) {
      const norm = normalizeLineForHash(rawLine)
      if (!isSubstantiveLine(norm)) continue
      const hash = hashNormalizedLine(norm)
      if (seen.has(hash)) continue
      seen.add(hash)
      out.push({
        hash,
        turnIdx: i,
        ...(typeof turn.timestamp === 'number' && Number.isFinite(turn.timestamp) && turn.timestamp > 0 ? { timestamp: turn.timestamp } : {}),
      })
    }
  }
  return out
}

export function normalizeDialogueQuote(input: unknown): DialogueQuote | undefined {
  if (!input || typeof input !== 'object') return undefined
  const raw = input as Record<string, unknown>
  const chars = typeof raw.chars === 'number' && Number.isFinite(raw.chars) && raw.chars > 0 ? Math.trunc(raw.chars) : 0
  const ratio = typeof raw.ratio === 'number' && Number.isFinite(raw.ratio)
    ? Math.max(0, Math.min(1, Number(raw.ratio.toFixed(2))))
    : 0
  if (!chars) return undefined
  const sourceKey = typeof raw.sourceKey === 'string' && raw.sourceKey.trim() ? raw.sourceKey.trim() : undefined
  const external = typeof raw.external === 'string' && raw.external.trim() ? raw.external.trim() : undefined
  if (!sourceKey && !external) return undefined
  const turn = typeof raw.turn === 'number' && Number.isSafeInteger(raw.turn) && raw.turn >= 0 ? raw.turn : undefined
  let lineRange: readonly [number, number] | undefined
  if (Array.isArray(raw.lineRange) && raw.lineRange.length === 2) {
    const a = Number(raw.lineRange[0]), b = Number(raw.lineRange[1])
    if (Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && b >= a) lineRange = [a, b]
  }
  return {
    ...(sourceKey ? { sourceKey } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(external ? { external } : {}),
    chars,
    ratio,
    ...(lineRange ? { lineRange } : {}),
  }
}

export function sameDialogueQuote(a: DialogueQuote | undefined, b: DialogueQuote | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return a.sourceKey === b.sourceKey
    && a.turn === b.turn
    && a.external === b.external
    && a.chars === b.chars
    && a.ratio === b.ratio
    && a.lineRange?.[0] === b.lineRange?.[0]
    && a.lineRange?.[1] === b.lineRange?.[1]
}

const REPORT_TAIL_RE = /^(?:[-+*•]\s|\d+[.)]\s|#{1,6}\s|>|```|\||---|\\+$)/
const ASSISTANT_CLOSING_RE = /(?:[?？]\s*$|要不要|是否需要|需要我|要直接按|请确认|可以继续|下一步建议)/

/**
 * Strip a user's own short trailing instruction (e.g. "实现一下", "看下这个") after a blank line
 * from an external paste wrapper's lineRange so folding never swallows real human input.
 */
function trimTrailingUserInstruction(lines: readonly string[], startLine: number, lastAnchorLine: number): number {
  let end = lines.length - 1
  while (end > lastAnchorLine && !lines[end]!.trim()) end--
  if (end <= lastAnchorLine) return end

  // Find the blank line separating the final paragraph from the pasted report body.
  let paraStart = end
  while (paraStart > lastAnchorLine && lines[paraStart - 1]!.trim()) paraStart--
  const hasBlankSeparator = paraStart > lastAnchorLine && !lines[paraStart - 1]!.trim()
  if (!hasBlankSeparator) return end

  const paraLines = lines.slice(paraStart, end + 1).map(l => l.trim()).filter(Boolean)
  const paraText = paraLines.join('\n')
  if (!paraText || paraLines.length > 3 || paraText.length > 120) return end
  // Keep markdown report fragments, isolated escapes/rules, and assistant closing questions inside the quote.
  if (paraLines.some(l => REPORT_TAIL_RE.test(l) || TRACE_LINE_RE.test(l))) return end
  if (ASSISTANT_CLOSING_RE.test(paraText)) return end
  if (/\[[^\]]+\]\([^)]*\)/.test(paraText) || /^https?:\/\//.test(paraText)) return end
  if (paraStart <= startLine) return end

  let prev = paraStart - 1
  while (prev > startLine && !lines[prev]!.trim()) prev--
  return Math.max(lastAnchorLine, prev)
}

const SHORT_HEADING_RE = /^(?:#{1,4}\s+|[一二三四五六七八九十]+[、.．]\s*|---+$)/

function expandQuoteStart(lines: readonly string[], firstMatchedLine: number): number {
  let start = firstMatchedLine
  // Include immediately preceding headings and IDE tool-trace blocks belonging to the pasted output,
  // while keeping the user's own lead prompt line untouched.
  let look = start - 1
  while (look >= 0) {
    const prev = lines[look]!.trim()
    if (!prev) { look--; continue }
    if (TRACE_LINE_RE.test(prev) || SHORT_HEADING_RE.test(prev)) {
      start = look
      look--
      continue
    }
    break
  }
  return start
}

/** Detect whether a user turn embeds pasted assistant output from another local dialogue or a known external wrapper. */
export function detectQuotedUserTurn(
  text: string,
  ownSourceKey: string,
  ownUpdatedAt: number,
  lookupHashes?: (hashes: readonly string[]) => Map<string, readonly AssistantLineHit[]>,
): DialogueQuote | undefined {
  const lines = text.split(/\r?\n/)

  if (lookupHashes && text.length >= MIN_USER_CHARS_FOR_HASH) {
    const lineEntries: Array<{ lineIdx: number; hash: string; chars: number }> = []
    const uniqueHashes = new Set<string>()
    for (let i = 0; i < lines.length; i++) {
      const norm = normalizeLineForHash(lines[i]!)
      if (!isSubstantiveLine(norm)) continue
      const hash = hashNormalizedLine(norm)
      uniqueHashes.add(hash)
      lineEntries.push({ lineIdx: i, hash, chars: norm.length })
    }
    if (uniqueHashes.size > 0) {
      const found = lookupHashes([...uniqueHashes])
      const bySource = new Map<string, {
        lineIndices: number[]
        chars: number
        turnChars: Map<number, number>
        updatedAt: number
      }>()
      for (const entry of lineEntries) {
        const hits = found.get(entry.hash)
        if (!hits) continue
        // Credit each matching source at most once per line.
        const credited = new Set<string>()
        for (const hit of hits) {
          if (hit.sourceKey === ownSourceKey) continue
          if (ownUpdatedAt > 0 && hit.updatedAt > ownUpdatedAt + CLOCK_SKEW_MS) continue
          if (credited.has(hit.sourceKey)) continue
          credited.add(hit.sourceKey)
          let acc = bySource.get(hit.sourceKey)
          if (!acc) {
            acc = { lineIndices: [], chars: 0, turnChars: new Map(), updatedAt: hit.updatedAt }
            bySource.set(hit.sourceKey, acc)
          } else if (hit.updatedAt < acc.updatedAt) {
            acc.updatedAt = hit.updatedAt
          }
          acc.lineIndices.push(entry.lineIdx)
          acc.chars += entry.chars
          acc.turnChars.set(hit.turnIdx, (acc.turnChars.get(hit.turnIdx) ?? 0) + entry.chars)
        }
      }
      const candidates = [...bySource.entries()]
        .filter(([, v]) => v.chars >= MIN_QUOTE_CHARS_SINGLE || (v.lineIndices.length >= 2 && v.chars >= MIN_QUOTE_CHARS_MULTI))
        .sort((a, b) => b[1].chars - a[1].chars || b[1].updatedAt - a[1].updatedAt)
      if (candidates.length > 0) {
        const [sourceKey, best] = candidates[0]!
        let bestTurn: number | undefined
        let bestTurnChars = -1
        for (const [turnIdx, c] of best.turnChars) {
          if (c > bestTurnChars) { bestTurnChars = c; bestTurn = turnIdx }
        }
        const rawStart = best.lineIndices[0]!
        const endLine = best.lineIndices[best.lineIndices.length - 1]!
        const startLine = expandQuoteStart(lines, rawStart)
        const blockChars = lines.slice(startLine, endLine + 1).join('\n').trim().length
        const chars = Math.max(best.chars, blockChars)
        const ratio = Math.min(1, Number((chars / Math.max(1, text.length)).toFixed(2)))
        return {
          sourceKey,
          ...(bestTurn !== undefined ? { turn: bestTurn } : {}),
          chars,
          ratio,
          lineRange: [startLine, endLine],
        }
      }
    }
  }

  // Deterministic external wrappers only (never guess plain prose).
  const chatgptIdx = lines.findIndex(line => CHATGPT_REF_RE.test(line.trim()))
  if (chatgptIdx !== -1 && text.length >= 200) {
    const reqIdx = lines.findIndex((line, i) => i > chatgptIdx && MY_REQUEST_RE.test(line.trim()))
    const endLine = reqIdx !== -1 ? reqIdx : trimTrailingUserInstruction(lines, chatgptIdx, chatgptIdx)
    const chars = lines.slice(chatgptIdx, endLine + 1).join('\n').trim().length
    return {
      external: 'chatgpt',
      chars,
      ratio: Math.min(1, Number((chars / Math.max(1, text.length)).toFixed(2))),
      lineRange: [chatgptIdx, endLine],
    }
  }

  if (text.length >= 400) {
    const traceIndices: number[] = []
    for (let i = 0; i < lines.length; i++) {
      if (TRACE_LINE_RE.test(lines[i]!.trim())) traceIndices.push(i)
    }
    if (traceIndices.length >= 2) {
      const startLine = traceIndices[0]!
      const lastTraceLine = traceIndices[traceIndices.length - 1]!
      const endLine = trimTrailingUserInstruction(lines, startLine, lastTraceLine)
      const chars = lines.slice(startLine, endLine + 1).join('\n').trim().length
      if (chars >= 300) {
        return {
          external: 'agent-log',
          chars,
          ratio: Math.min(1, Number((chars / Math.max(1, text.length)).toFixed(2))),
          lineRange: [startLine, endLine],
        }
      }
    }
  }

  return undefined
}

export function quoteLabel(q: DialogueQuote): string {
  const verb = q.ratio >= 0.7 ? '转贴自' : '含转贴自'
  if (q.sourceKey) {
    return `${verb} ${q.sourceKey}${q.turn !== undefined ? ` #${q.turn + 1}` : ''}`
  }
  if (q.external === 'chatgpt') return q.ratio >= 0.7 ? '转贴 ChatGPT 对话' : '含转贴 ChatGPT 对话'
  return q.ratio >= 0.7 ? '转贴外部模型输出' : '含转贴外部模型输出'
}

export function formatCompactChars(chars: number): string {
  if (chars < 1000) return `${chars} 字`
  return `${(chars / 1000).toFixed(1)}k 字`
}

/**
 * Fold a long quoted block for browsing/tail display while keeping the user's own lines verbatim.
 * Never alters stored text or turn offsets.
 */
export function foldQuotedUserText(text: string, quoted: DialogueQuote | undefined, turnIdx: number, minChars = 1200): string {
  if (!quoted || quoted.chars < minChars || !quoted.lineRange) return text
  const lines = text.split(/\r?\n/)
  const [start, end] = quoted.lineRange
  if (start < 0 || end >= lines.length || end < start) return text
  const before = lines.slice(0, start).join('\n').trim()
  const after = lines.slice(end + 1).join('\n').trim()
  const origin = quoted.sourceKey
    ? `来源 ${quoted.sourceKey}${quoted.turn !== undefined ? ` #${quoted.turn + 1}` : ''}`
    : quoteLabel(quoted)
  const stub = turnIdx >= 0
    ? `[已折叠转贴 ${formatCompactChars(quoted.chars)}，${origin}；传 offset=${turnIdx} 展开全文]`
    : `[已折叠转贴 ${formatCompactChars(quoted.chars)}，${origin}]`
  return [before, stub, after].filter(Boolean).join('\n\n')
}

export function isPollutedTitle(raw: string): boolean {
  const s = raw.trim()
  if (!s) return true
  return MENTION_PREFIX_RE.test(s)
    || TRACE_LINE_RE.test(s)
    || CHATGPT_REF_RE.test(s)
    || CODEX_REF_RE.test(s)
    || MY_REQUEST_RE.test(s)
    || UNTRUSTED_BANNER_RE.test(s)
    || JSON_LINE_RE.test(s)
    || LEADING_PATH_RE.test(s)
}

function stripTitleNoise(line: string): string {
  let s = line.trim()
  s = s.replace(MENTION_PREFIX_RE, '').trim()
  s = s.replace(LEADING_PATH_RE, '').trim()
  s = s.replace(/^#+\s+/, '').trim()
  s = s.replace(/\\([*_`\[\]])/g, '$1').replace(/\\+$/, '')
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  s = s.replace(/[`*]/g, '')
  return s.replace(/\s+/g, ' ').trim()
}

/** Keep clean native titles; otherwise strip mentions, tool logs, paths, and paste wrappers. */
export function cleanDialogueTitle(rawTitle: string | undefined, turns: readonly DialogueTurn[], maxChars = 80): string {
  const trimmed = rawTitle?.replace(/\s+/g, ' ').trim() ?? ''
  if (trimmed && !isPollutedTitle(trimmed)) {
    return trimmed.slice(0, 200)
  }

  const firstUser = turns.find(t => t.role === 'user')?.text ?? turns[0]?.text ?? ''
  const allLines = firstUser.split(/\r?\n/)
  const reqIdx = allLines.findIndex(l => MY_REQUEST_RE.test(l.trim()))
  const lines = reqIdx !== -1 && reqIdx + 1 < allLines.length ? allLines.slice(reqIdx + 1) : allLines
  for (const rawLine of lines) {
    const t = rawLine.trim()
    if (!t) continue
    if (TRACE_LINE_RE.test(t) || CHATGPT_REF_RE.test(t) || CODEX_REF_RE.test(t) || MY_REQUEST_RE.test(t) || UNTRUSTED_BANNER_RE.test(t) || JSON_LINE_RE.test(t)) continue
    const cleaned = stripTitleNoise(t)
    if (cleaned.length >= 2) return cleaned.slice(0, maxChars)
  }

  const fallback = stripTitleNoise(trimmed || allLines.find(l => l.trim()) || '')
  return (fallback || trimmed || 'Untitled').slice(0, maxChars)
}

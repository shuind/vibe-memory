/** Native DSH pure-dialogue projection via ctx.sessionQuery (no external harness hardcoding). */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionLogSnapshot, SessionRecord } from '@deepseek-ai/dsh-session-query'
import type { DialogueTurn, PureDialogueDocument } from '../contracts/types.ts'
import type { MemorySqliteStore } from '../storage/sqlite-store.ts'

export interface SessionQueryLike {
  listSessions(signal?: AbortSignal): Promise<SessionRecord[]>
  readSession(sessionId: SessionId): Promise<SessionLogSnapshot>
  readTitle?(sessionId: SessionId, signal?: AbortSignal): Promise<{ title?: string } | undefined>
}

export interface DshSyncResult {
  readonly scanned: number
  readonly ingested: number
  readonly skipped: number
  readonly errors: readonly string[]
}

/** Extract only visible text blocks (drops reasoning, tool-call, tool-result, binary/attachment blobs). */
export function extractTextBlocks(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content as readonly Partial<ContentBlock>[]) {
    if (block && block.type === 'text' && typeof (block as { text?: unknown }).text === 'string') {
      const text = (block as { text: string }).text.trim()
      if (text.length > 0) parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

function isHumanUserMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  const msg = message as { role?: unknown; source?: { kind?: unknown } }
  if (msg.role !== undefined && msg.role !== 'user') return false
  const kind = msg.source?.kind
  // Only accept genuine human input (omit system/context/tool-registry/subagent/relay injections).
  if (kind === undefined || kind === 'user' || kind === 'human') return true
  return false
}

/** Project a DSH session event log into clean User <-> Assistant pure dialogue turns. */
export function projectDshEventsToDialogue(
  header: SessionHeader,
  events: readonly SessionEvent[],
  title?: string,
): PureDialogueDocument {
  const turns: DialogueTurn[] = []
  let startedAt = header.createdAt ?? 0
  let updatedAt = header.createdAt ?? 0

  for (const ev of events) {
    const evTime = typeof (ev as { time?: unknown }).time === 'number'
      ? (ev as { time: number }).time
      : undefined
    if (evTime !== undefined) {
      if (startedAt === 0 || evTime < startedAt) startedAt = evTime
      if (evTime > updatedAt) updatedAt = evTime
    }

    if (ev.type === 'user/message') {
      // Real DSH v4 stores `UserMessage` directly on `ev.data`; also tolerate legacy `{ message }` wrappers.
      const data = ev.data as {
        message?: { content?: unknown; role?: unknown; source?: { kind?: unknown } }
        content?: unknown
        role?: unknown
        source?: { kind?: unknown }
      } | undefined
      const msg = data?.message !== undefined && typeof data.message === 'object' ? data.message : data
      if (!isHumanUserMessage(msg)) continue
      const text = extractTextBlocks(msg?.content)
      if (text.length > 0) {
        turns.push({
          role: 'user',
          text,
          ...(evTime !== undefined ? { timestamp: evTime } : {}),
        })
      }
    } else if (ev.type === 'assistant/message') {
      const data = ev.data as { message?: { content?: unknown } } | undefined
      const text = extractTextBlocks(data?.message?.content)
      if (text.length > 0) {
        // Merge consecutive assistant text steps within the same logical reply cleanly.
        const prev = turns[turns.length - 1]
        if (prev !== undefined && prev.role === 'assistant') {
          turns[turns.length - 1] = {
            role: 'assistant',
            text: `${prev.text}\n\n${text}`,
            ...(evTime !== undefined ? { timestamp: evTime } : prev.timestamp !== undefined ? { timestamp: prev.timestamp } : {}),
          }
        } else {
          turns.push({
            role: 'assistant',
            text,
            ...(evTime !== undefined ? { timestamp: evTime } : {}),
          })
        }
      }
    }
  }

  const sessionId = String(header.id)
  return {
    sourceKey: `dsh:${sessionId}`,
    harness: 'dsh',
    sessionId,
    ...(title !== undefined && title.trim().length > 0 ? { title: title.trim() } : {}),
    ...(typeof header.cwd === 'string' && header.cwd.length > 0 ? { cwd: header.cwd } : {}),
    startedAt: startedAt || Date.now(),
    updatedAt: updatedAt || startedAt || Date.now(),
    turns,
  }
}

export async function syncDshSessions(
  sessionQuery: SessionQueryLike,
  store: MemorySqliteStore,
  options?: {
    spaceCwdMatcher?: (cwd: string | undefined) => boolean
    signal?: AbortSignal
  },
): Promise<DshSyncResult> {
  const records = await sessionQuery.listSessions(options?.signal)
  let scanned = 0
  let ingested = 0
  let skipped = 0
  const errors: string[] = []

  for (const rec of records) {
    if (options?.signal?.aborted) break
    const header = rec.header
    const sessionId = String(header.id)
    if (header.origin === 'subagent' || store.isSessionExcluded(sessionId)) {
      skipped++
      continue
    }
    if (options?.spaceCwdMatcher !== undefined && !options.spaceCwdMatcher(header.cwd)) {
      skipped++
      continue
    }
    scanned++
    try {
      const snapshot = await sessionQuery.readSession(header.id)
      const lastSeq = snapshot.events.length > 0
        ? Number(snapshot.events[snapshot.events.length - 1]!.seq)
        : -1
      const watermark = `dsh2:${lastSeq}:${snapshot.events.length}`
      const sourceKey = `dsh:${sessionId}`
      if (store.getWatermark(sourceKey) === watermark) {
        skipped++
        continue
      }

      let title: string | undefined
      if (typeof sessionQuery.readTitle === 'function') {
        try {
          title = (await sessionQuery.readTitle(header.id, options?.signal))?.title
        } catch {}
      }

      const doc = projectDshEventsToDialogue(snapshot.session, snapshot.events, title)
      if (doc.turns.length === 0) {
        skipped++
        continue
      }
      const res = store.upsertDialogue({ doc, watermark })
      if (res.changed) ingested++
      else skipped++
    } catch (err) {
      errors.push(`dsh:${sessionId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { scanned, ingested, skipped, errors }
}

/** Incrementally sync a single DSH session by ID (used on turn-end idle debounce for zero-token real-time freshness). */
export async function syncSingleDshSession(
  sessionQuery: SessionQueryLike,
  store: MemorySqliteStore,
  sessionId: SessionId,
  options?: {
    spaceCwdMatcher?: (cwd: string | undefined) => boolean
    signal?: AbortSignal
  },
): Promise<{ ingested: boolean; skipped: boolean }> {
  const idStr = String(sessionId)
  if (store.isSessionExcluded(idStr)) return { ingested: false, skipped: true }
  const snapshot = await sessionQuery.readSession(sessionId)
  const header = snapshot.session
  if (header.origin === 'subagent') return { ingested: false, skipped: true }
  if (options?.spaceCwdMatcher !== undefined && !options.spaceCwdMatcher(header.cwd)) {
    return { ingested: false, skipped: true }
  }
  const lastSeq = snapshot.events.length > 0
    ? Number(snapshot.events[snapshot.events.length - 1]!.seq)
    : -1
  const watermark = `dsh2:${lastSeq}:${snapshot.events.length}`
  const sourceKey = `dsh:${idStr}`
  if (store.getWatermark(sourceKey) === watermark) {
    return { ingested: false, skipped: true }
  }

  let title: string | undefined
  if (typeof sessionQuery.readTitle === 'function') {
    try {
      title = (await sessionQuery.readTitle(sessionId, options?.signal))?.title
    } catch {}
  }
  const doc = projectDshEventsToDialogue(header, snapshot.events, title)
  if (doc.turns.length === 0) return { ingested: false, skipped: true }
  const res = store.upsertDialogue({ doc, watermark })
  return { ingested: res.changed, skipped: !res.changed }
}

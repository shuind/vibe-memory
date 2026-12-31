/** Native DSH pure-dialogue projection via ctx.sessionQuery (no external harness hardcoding). */
import fs from 'node:fs'
import path from 'node:path'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionLogSnapshot, SessionRecord } from '@deepseek-ai/dsh-session-query'
import type { DialogueModel, DialogueTurn, PureDialogueDocument, TabAdoption } from '../contracts/types.ts'
import { WAKE_HEADS } from '../agent/prompt.ts'
import { resolveDshHomeDir } from '../storage/shared-config.ts'
import { normalizeDialogueModel, type MemorySqliteStore } from '../storage/sqlite-store.ts'

export const SUPERVISOR_SOURCE = 'vibe-memory-supervisor' as const
export const SUPERVISOR_PREFIX = '[监督者]：'
export const SUPERVISOR_LABEL = '[监督者代发]'

/** Native side Sessions are visible in the host catalog, but these private forks are never dialogue sources. */
export const isObserverSession = (id: string) => id.startsWith('vibe-observer-') || id.startsWith('vibe-exam-')

/** Strip copied chat or replay labels only from known supervisor text. Authorship comes from source.kind. */
export function supervisorBody(text: string): string {
  return text.replace(/^(?:\[监督者(?:代发)?\][：:]?\s*)+/, '')
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    [SUPERVISOR_SOURCE]: { kind: typeof SUPERVISOR_SOURCE; form: 'relay' }
  }
}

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

export interface DshDiskSessionStat {
  readonly sessionId: string
  readonly filePath: string
  readonly size: number
  readonly mtimeMs: number
  readonly watermark: string
}

// Version the projection, not the DSH log format. Live and standalone readers must agree.
const DSH_WATERMARK = 'dsh3'

export function dshDiskWatermark(stat: fs.Stats): string {
  return `${DSH_WATERMARK}-disk:${stat.size}:${Math.trunc(stat.mtimeMs)}`
}

function dshSequenceWatermark(events: readonly SessionEvent[]): string {
  return `${DSH_WATERMARK}:${events.at(-1)?.seq ?? -1}:${events.length}`
}

/** Collect all persisted DSH v4 session files under `<dshHome>/sessions`. */
export function collectDshSessionFiles(sessionsRoot: string): string[] {
  const files: string[] = []
  if (!fs.existsSync(sessionsRoot)) return files
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
      } else if (entry.isFile() && entry.name === 'session.v4.jsonl.zstd') {
        files.push(full)
      }
    }
  }
  walk(sessionsRoot, 0)
  return files
}

/** Fast O(N) stat-only index mapping DSH sessionId -> on-disk size/mtime watermark. */
export function indexDshSessionDiskStats(dshHome?: string): Map<string, DshDiskSessionStat> {
  const home = dshHome ?? resolveDshHomeDir()
  const sessionsRoot = path.join(home, 'sessions')
  const files = collectDshSessionFiles(sessionsRoot)
  const index = new Map<string, DshDiskSessionStat>()
  for (const filePath of files) {
    let stat: fs.Stats
    try {
      stat = fs.statSync(filePath)
    } catch {
      continue
    }
    const sessionId = path.basename(path.dirname(filePath))
    const mtimeMs = Math.trunc(stat.mtimeMs)
    index.set(sessionId, {
      sessionId,
      filePath,
      size: stat.size,
      mtimeMs,
      watermark: dshDiskWatermark(stat),
    })
  }
  return index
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

export function isHumanUserMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  const msg = message as { role?: unknown; source?: { kind?: unknown } }
  if (msg.role !== undefined && msg.role !== 'user') return false
  const kind = msg.source?.kind
  // Only accept genuine human input (omit system/context/tool-registry/subagent/relay injections).
  if (kind === undefined || kind === 'user' || kind === 'human') return true
  return false
}

// Plugin wake turns, current and from earlier releases (single maintainer, pre-split).
const WAKE_PREFIXES = [
  WAKE_HEADS.memory.manual, WAKE_HEADS.memory.auto, WAKE_HEADS.supervisor.manual, WAKE_HEADS.supervisor.auto,
  '后台例行维护唤醒。', '手动触发维护。',
]
const WAKE_MARKERS = [
  WAKE_HEADS.memory.marker, WAKE_HEADS.supervisor.marker, '当前 MEMORY.md 用量：',
]

/** Detect plugin-generated automated wake / legacy deeprecall prompts so only genuine human dialogue turns are projected. */
export function isSyntheticPluginPrompt(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.startsWith('[来自当前会话的 deeprecall 请求]')) return true
  return WAKE_PREFIXES.some(p => trimmed.startsWith(p)) && WAKE_MARKERS.some(m => trimmed.includes(m))
}

function isSyntheticPluginTitle(title: string): boolean {
  const trimmed = title.trim()
  return WAKE_PREFIXES.some(p => trimmed.startsWith(p.replace(/。$/, '')))
    || trimmed.startsWith('[来自当前会话的 deeprecall 请求]')
}

function sameModel(a: DialogueModel, b: DialogueModel | undefined): boolean {
  return a.model === b?.model && a.provider === b.provider
}

/** Project a DSH session event log into clean User <-> Assistant pure dialogue turns (stripping synthetic plugin wake turns). */
export function projectDshEventsToDialogue(
  header: SessionHeader,
  events: readonly SessionEvent[],
  title?: string,
  adoptions?: ReadonlyMap<string, TabAdoption>,
): PureDialogueDocument {
  const turns: DialogueTurn[] = []
  const models: DialogueModel[] = []
  let requestModel: DialogueModel | undefined
  let lastModel: DialogueModel | undefined
  let startedAt = 0
  let updatedAt = 0
  let skipSyntheticReply = false

  const recordTime = (evTime: number | undefined): void => {
    if (evTime === undefined) return
    if (startedAt === 0 || evTime < startedAt) startedAt = evTime
    if (evTime > updatedAt) updatedAt = evTime
  }

  for (const ev of events) {
    const evTime = typeof (ev as { time?: unknown }).time === 'number'
      ? (ev as { time: number }).time
      : undefined

    // rc.1 reuses a request route across unchanged steps/turns. model/selection is only pending.
    if (ev.type === 'request/header' || ev.type === 'request/context') {
      const route = ev.type === 'request/header' ? ev.data?.header?.config : ev.data
      requestModel = typeof route === 'object' ? normalizeDialogueModel(route) : undefined
    } else if (ev.type === 'user/message') {
      // Real DSH v4 stores `UserMessage` directly on `ev.data`; also tolerate legacy `{ message }` wrappers.
      const data = ev.data as {
        message?: { id?: string; content?: unknown; role?: unknown; source?: { kind?: unknown } }
        id?: string
        content?: unknown
        role?: unknown
        source?: { kind?: unknown }
      } | undefined
      const msg = data?.message !== undefined && typeof data.message === 'object' ? data.message : data
      const relay = msg?.source?.kind === SUPERVISOR_SOURCE
      if (!relay && !isHumanUserMessage(msg)) continue
      const content = extractTextBlocks(msg?.content)
      const text = relay ? supervisorBody(content) : content
      if (text.length === 0) continue
      if (!relay && isSyntheticPluginPrompt(text)) {
        skipSyntheticReply = true
        continue
      }
      skipSyntheticReply = false
      recordTime(evTime)
      const adoption = !relay && msg?.id ? adoptions?.get(msg.id) : undefined
      turns.push({
        role: relay ? 'supervisor' : 'user',
        text: relay ? `${SUPERVISOR_LABEL} ${text}` : text,
        ...(adoption ? { adoption } : {}),
        ...(evTime !== undefined ? { timestamp: evTime } : {}),
      })
    } else if (ev.type === 'assistant/message') {
      if (skipSyntheticReply) continue
      const message = ev.data?.message
      const text = extractTextBlocks(message?.content)
      if (text.length > 0) {
        recordTime(evTime)
        const source = message?.source
        const model = (source?.kind === 'model' ? normalizeDialogueModel(source) : undefined) ?? requestModel
        if (model) {
          lastModel = model
          if (!models.some(m => sameModel(m, model))) models.push(model)
        }
        // Keep review offsets stable. A merged reply with mixed or unknown authors has no single model.
        const prev = turns[turns.length - 1]
        if (prev !== undefined && prev.role === 'assistant') {
          turns[turns.length - 1] = {
            role: 'assistant',
            text: `${prev.text}\n\n${text}`,
            ...(model && sameModel(model, prev.model) ? { model } : {}),
            ...(evTime !== undefined ? { timestamp: evTime } : prev.timestamp !== undefined ? { timestamp: prev.timestamp } : {}),
          }
        } else {
          turns.push({
            role: 'assistant',
            text,
            ...(model ? { model } : {}),
            ...(evTime !== undefined ? { timestamp: evTime } : {}),
          })
        }
      }
    }
  }

  const fallbackTime = header.createdAt || Date.now()
  const cleanTitle = title !== undefined && title.trim().length > 0 && !isSyntheticPluginTitle(title)
    ? title.trim()
    : undefined
  const sessionId = String(header.id)
  return {
    sourceKey: `dsh:${sessionId}`,
    harness: 'dsh',
    sessionId,
    ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
    ...(typeof header.cwd === 'string' && header.cwd.length > 0 ? { cwd: header.cwd } : {}),
    startedAt: startedAt || fallbackTime,
    updatedAt: updatedAt || startedAt || fallbackTime,
    ...(lastModel ? { lastModel, models } : {}),
    turns,
  }
}

export async function syncDshSessions(
  sessionQuery: SessionQueryLike,
  store: MemorySqliteStore,
  options?: {
    dshHome?: string
    signal?: AbortSignal
  },
): Promise<DshSyncResult> {
  const records = await sessionQuery.listSessions(options?.signal)
  const diskIndex = indexDshSessionDiskStats(options?.dshHome)
  let scanned = 0
  let ingested = 0
  let skipped = 0
  const errors: string[] = []

  for (const rec of records) {
    if (options?.signal?.aborted) break
    const header = rec.header
    const sessionId = String(header.id)
    if (header.origin === 'subagent' || isObserverSession(sessionId) || store.isSessionExcluded(sessionId)) {
      skipped++
      continue
    }

    const sourceKey = `dsh:${sessionId}`
    const isColdPersisted = !rec.live && rec.persisted
    const diskStat = isColdPersisted ? diskIndex.get(sessionId) : undefined
    const existingWm = store.getWatermark(sourceKey)

    // Fast path: skip unchanged cold persisted sessions via disk stat without calling readSession().
    if (diskStat !== undefined) {
      if (
        existingWm === diskStat.watermark
        || (existingWm === undefined && store.getKv(`empty_wm:${sourceKey}`) === diskStat.watermark)
      ) {
        skipped++
        continue
      }
    }

    scanned++
    try {
      const snapshot = await sessionQuery.readSession(header.id)
      const seqWatermark = dshSequenceWatermark(snapshot.events)
      const targetWatermark = diskStat !== undefined ? diskStat.watermark : seqWatermark
      if (existingWm === seqWatermark) {
        // Content unchanged; upgrade stored watermark to disk stat so subsequent cold syncs skip readSession().
        if (diskStat !== undefined && existingWm !== diskStat.watermark) {
          store.updateWatermark(sourceKey, diskStat.watermark)
        }
        skipped++
        continue
      }

      let title: string | undefined
      if (typeof sessionQuery.readTitle === 'function') {
        try {
          title = (await sessionQuery.readTitle(header.id, options?.signal))?.title
        } catch {}
      }

      const doc = projectDshEventsToDialogue(snapshot.session, snapshot.events, title, store.tabAdoptions(header.id))
      if (doc.turns.length === 0) {
        if (diskStat !== undefined) {
          store.setKv(`empty_wm:${sourceKey}`, diskStat.watermark)
        }
        skipped++
        continue
      }
      const res = store.upsertDialogue({
        doc: diskStat !== undefined ? { ...doc, rawPath: diskStat.filePath } : doc,
        watermark: targetWatermark,
      })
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
    signal?: AbortSignal
  },
): Promise<{ ingested: boolean; skipped: boolean }> {
  const idStr = String(sessionId)
  if (isObserverSession(idStr) || store.isSessionExcluded(idStr)) return { ingested: false, skipped: true }
  const snapshot = await sessionQuery.readSession(sessionId)
  const header = snapshot.session
  if (header.origin === 'subagent') return { ingested: false, skipped: true }
  const watermark = dshSequenceWatermark(snapshot.events)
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
  const doc = projectDshEventsToDialogue(header, snapshot.events, title, store.tabAdoptions(header.id))
  if (doc.turns.length === 0) return { ingested: false, skipped: true }
  const res = store.upsertDialogue({ doc, watermark })
  return { ingested: res.changed, skipped: !res.changed }
}

/** Single-file SQLite store with Node 24 native zstd per-row pure-dialogue compression. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { phraseCoverage, tokenizeQuery } from './recall-query.ts'
import { expandHome } from './shared-config.ts'
import {
  cleanDialogueTitle,
  detectQuotedUserTurn,
  extractAssistantLineHashes,
  foldQuotedUserText,
  normalizeDialogueQuote,
  quoteLabel,
  sameDialogueQuote,
  type AssistantLineHit,
} from './dialogue-provenance.ts'
import type {
  DialogueFacets,
  DialogueFilters,
  DialogueLink,
  DialogueModel,
  DialogueQuote,
  DialogueReference,
  DialogueTurn,
  PureDialogueDocument,
  RegisteredSource,
  SnapshotFiles,
  SnapshotRecord,
  StoredDialogue,
  StoredDialogueMeta,
  TabAdoption,
} from '../contracts/types.ts'

export type { DialogueFilters, DialogueLink, DialogueModel, DialogueReference } from '../contracts/types.ts'
export { cleanDialogueTitle, quoteLabel } from './dialogue-provenance.ts'

export interface DialogueSearchHit extends StoredDialogueMeta {
  readonly snippet: string
  readonly matchedTurn?: number
}

interface DialogueQueryOptions extends DialogueFilters {
  harness?: string
  onlyUnreviewed?: boolean
  /** The library selects a model ID; CLI and recall use substring matching by default. */
  exactModel?: boolean
  limit?: number
  offset?: number
}

export const SUPERVISOR_HARNESS = 'dsh-supervisor'
/** Minimum writer schema version recorded in `kv.min_writer_schema` to block stale writers. */
export const SCHEMA_WRITER_VERSION = 3
const PROVENANCE_INDEX_KEY = 'provenance_index_v2'
const QUOTE_CLOCK_SKEW_MS = 120_000
const MIN_USER_CHARS_FOR_QUOTE = 150
interface SupervisorSettings { enabled: boolean; auto: boolean; web: boolean; note: string }
interface SupervisorTimelineEntry { kind: string; text: string; at: number }

export interface DocumentChange {
  seq: number
  path: string
  oldText: string | null
  newText: string
}

/** A forecast vs. input, or a committed relay vs. the next result. Neither implies a rating. */
export interface ObserverCase {
  sourceKey: string
  throughSeq: number
  observedAt: number
  scene: string
  observation: string
  suggestion: string
  replySeq: number
  repliedAt: number
  reply: string
  /** Missing on old records; absence is not evidence of independent wording. */
  replySource?: 'manual' | 'quoted' | 'relay' | TabAdoption
  /** Detected pasted model output on the full pre-truncation reply (when present). */
  replyQuoted?: DialogueQuote
  beforeChange?: DocumentChange
  outcome?: { seq: number; end: string; assistant: string; change?: DocumentChange }
}

export function adoptionLabel(adoption: TabAdoption): string {
  return adoption === 'tab' ? 'Tab 原样采纳' : 'Tab 修改后发送'
}

function userTags(turn: DialogueTurn): string[] {
  const tags: string[] = []
  if (turn.origin === 'automated') tags.push('自动化输入')
  if (turn.origin === 'unknown') tags.push('来源未核实')
  if (turn.adoption) tags.push(adoptionLabel(turn.adoption))
  if (turn.quoted) tags.push(quoteLabel(turn.quoted))
  return tags
}

function attributedText(turn: DialogueTurn | undefined, text: string): string {
  // A search snippet can start well after the relay marker in the original text.
  if (turn?.role === 'supervisor' && !text.startsWith('[监督者代发]')) return `[监督者代发] ${text}`
  const tags = turn ? userTags(turn) : []
  return tags.length ? `[${tags.join(' · ')}] ${text}` : text
}

export type DialogueResolution =
  | { readonly status: 'found'; readonly dialogue: StoredDialogue }
  | { readonly status: 'ambiguous'; readonly matches: readonly StoredDialogueMeta[] }
  | { readonly status: 'not_found' }

export interface FormattedDialogueSlice {
  readonly text: string
  readonly totalTurns: number
  readonly startTurn: number
  readonly endTurn: number
  readonly truncated: boolean
  readonly mode: 'tail' | 'offset'
}

export interface RecentDialogueWindowItem {
  readonly sourceKey: string
  readonly harness: string
  readonly title: string
  readonly cwd: string
  readonly updatedAt: number
  readonly turnCount: number
  readonly lastModel?: DialogueModel
  readonly models?: readonly DialogueModel[]
  readonly lastUserText: string
}

export interface UpsertDialogueInput {
  readonly doc: PureDialogueDocument
  readonly watermark: string
}

/** Project only the two displayable fields, never a raw routing/config object. */
export function normalizeDialogueModel(input: unknown): DialogueModel | undefined {
  const raw = typeof input === 'string' ? { model: input } : input as { model?: unknown; provider?: unknown } | null
  if (!raw || typeof raw.model !== 'string') return undefined
  const model = raw.model.trim().replace(/\s+/g, ' ')
  if (!model) return undefined
  const provider = typeof raw.provider === 'string' ? raw.provider.trim().replace(/\s+/g, ' ') : ''
  return provider ? { model, provider } : { model }
}

export function formatDialogueModel(model?: DialogueModel): string {
  return model?.provider ? `${model.provider}/${model.model}` : model?.model ?? ''
}

type ModelMetadata = Pick<StoredDialogueMeta, 'lastModel' | 'models'>

function encodeModels(doc: PureDialogueDocument, turns: readonly DialogueTurn[]): string | null {
  // A merged turn can span several models. Only the source can disambiguate its last route.
  const models = new Map<string, DialogueModel>()
  let lastModel: DialogueModel | undefined
  const add = (value?: DialogueModel) => {
    if (!value) return
    const key = JSON.stringify(value).toLowerCase()
    if (!models.has(key)) models.set(key, value)
    lastModel = value
  }
  for (const model of doc.models ?? []) add(normalizeDialogueModel(model))
  for (const turn of turns) add(turn.model)
  add(normalizeDialogueModel(doc.lastModel))
  return lastModel ? JSON.stringify({ lastModel, models: [...models.values()] }) : null
}

function decodeModels(value: unknown): ModelMetadata {
  return typeof value === 'string' ? JSON.parse(value) as ModelMetadata : {}
}

function searchMetadata(meta: StoredDialogueMeta): string {
  const routes = meta.models?.map(formatDialogueModel).join('\n') ?? ''
  return `${meta.sourceKey}\n${meta.sessionId}\n${meta.harness}\n${meta.title}\n${meta.cwd}\n${routes}`.toLowerCase()
}

export function formatDialogueSlice(
  turns: readonly DialogueTurn[],
  options?: { offset?: number; tail?: number; maxChars?: number; collapseQuotes?: boolean },
): FormattedDialogueSlice {
  const numbered: Array<{ turnIdx: number; block: string }> = []
  let userIdx = 0
  let assistantIdx = 0
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!
    const body = turn.text.trim()
    if (body.length === 0) continue
    if (turn.role === 'user') {
      userIdx++
      const tags = userTags(turn)
      const source = tags.length ? ` · ${tags.join(' · ')}` : ''
      const display = options?.collapseQuotes ? foldQuotedUserText(body, turn.quoted, i) : body
      numbered.push({ turnIdx: i, block: `【用户 · ${userIdx}${source}】\n${display}` })
    } else if (turn.role === 'supervisor') {
      numbered.push({ turnIdx: i, block: `【监督者代发】\n${body}` })
    } else {
      assistantIdx++
      const route = turn.model ? ` ${formatDialogueModel(turn.model)}` : ''
      numbered.push({ turnIdx: i, block: `【助手 · ${assistantIdx}】${route}\n${body}` })
    }
  }

  const totalTurns = numbered.length
  const useTail = typeof options?.tail === 'number' && Number.isFinite(options.tail) && options.tail > 0
  const maxChars = typeof options?.maxChars === 'number' && Number.isFinite(options.maxChars) && options.maxChars > 0
    ? Math.max(500, Math.min(Math.floor(options.maxChars), 120_000))
    : undefined

  if (totalTurns === 0) {
    return { text: '', totalTurns: 0, startTurn: 0, endTurn: 0, truncated: false, mode: useTail ? 'tail' : 'offset' }
  }

  const startPos = useTail
    ? Math.max(0, totalTurns - Math.max(1, Math.floor(options!.tail!)))
    : Math.max(0, Math.min(totalTurns, Math.floor(options?.offset ?? 0)))
  const sliced = numbered.slice(startPos)
  const fullText = sliced.map(s => s.block).join('\n\n')

  if (maxChars === undefined || fullText.length <= maxChars) {
    return {
      text: fullText,
      totalTurns,
      startTurn: startPos,
      endTurn: totalTurns,
      truncated: false,
      mode: useTail ? 'tail' : 'offset',
    }
  }

  if (useTail) {
    const kept = fullText.slice(-maxChars)
    return {
      text: `[earlier turns in tail truncated to last ${maxChars} chars; increase maxChars or pass smaller tail / explicit offset]\n\n${kept}`,
      totalTurns,
      startTurn: startPos,
      endTurn: totalTurns,
      truncated: true,
      mode: 'tail',
    }
  }

  // Page on whole turns. Never advance the review cursor past the start of a clipped turn.
  let cursor = 0
  let shownCount = 0
  for (const { block } of sliced) {
    const blockLen = block.length + (shownCount ? 2 : 0)
    if (cursor + blockLen > maxChars) break
    shownCount++
    cursor += blockLen
  }
  const endTurn = startPos + shownCount
  const hint = shownCount
    ? `[truncated; pass offset=${endTurn} to continue]`
    : `[turn #${startPos + 1} clipped at ${maxChars} chars; retry offset=${startPos} with larger maxChars]`
  return {
    text: `${fullText.slice(0, cursor || maxChars)}\n\n${hint}`,
    totalTurns,
    startTurn: startPos,
    endTurn,
    truncated: true,
    mode: 'offset',
  }
}

/** Same review coordinates for the CLI and the dedicated maintenance tool. */
export function formatDialogueRead(
  dlg: StoredDialogue, options: { offset?: number; tail?: number; maxChars: number }, limit = dlg.turnCount,
): string {
  const slice = formatDialogueSlice(dlg.turns, options)
  const showing = slice.text ? `showing #${slice.startTurn + 1}-#${Math.max(slice.startTurn + 1, slice.endTurn)}` : 'none'
  const gap = slice.startTurn > dlg.reviewedTurns || (slice.mode === 'tail' && slice.truncated)
  const header = [
    `sourceKey: ${dlg.sourceKey}`,
    `harness: ${dlg.harness}`,
    dlg.lastModel ? `lastModel: ${formatDialogueModel(dlg.lastModel)}` : '',
    dlg.models && dlg.models.length > 1 ? `models: ${dlg.models.map(formatDialogueModel).join(', ')}` : '',
    `title: ${dlg.title}`,
    dlg.cwd ? `cwd: ${dlg.cwd}` : '',
    dlg.rawPath ? `rawPath: ${dlg.rawPath}` : '',
    `turns: ${dlg.turnCount} (${showing}, offset=${slice.startTurn})`,
    `reviewedTurns: ${dlg.reviewedTurns} (unread: ${dlg.turnCount - dlg.reviewedTurns}, new offset=${dlg.reviewedTurns})`,
    `throughTurns: ${Math.min(slice.endTurn, limit)}${gap ? ' (review skipped turns before marking)' : ''}`,
  ].filter(Boolean).join('\n')
  return `${header}\n\n${slice.text}`
}

export function formatPureDialogueText(
  doc: {
    title?: string
    harness?: string
    sessionId?: string
    cwd?: string
    turns: readonly DialogueTurn[]
  },
  options?: { offset?: number; tail?: number; maxChars?: number },
): string {
  return formatDialogueSlice(doc.turns, options).text
}

function compactCwd(rawCwd: string): string {
  const cleaned = rawCwd.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!cleaned) return ''
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length <= 2) return cleaned
  return parts.slice(-2).join('/')
}

export function formatLocalStamp(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Render the zero-token real-time recent dialogues sliding window for recall(). */
export function formatRecentDialoguesWindow(
  items: readonly RecentDialogueWindowItem[],
  options?: { scoped?: boolean },
): string {
  if (items.length === 0) return ''
  const heading = options?.scoped === false
    ? `[Recent Dialogues (last ${items.length} across harnesses)]`
    : `[Recent Dialogues (same workspace, last ${items.length})]`
  const lines = [heading]
  for (const item of items) {
    const stamp = formatLocalStamp(item.updatedAt)
    const dir = compactCwd(item.cwd)
    const head = [
      item.sourceKey,
      `[${item.harness}]`,
      formatDialogueModel(item.lastModel),
      stamp,
      dir,
    ].filter(Boolean).join(' | ')
    const normTitle = item.title.replace(/\s+/g, ' ').trim()
    const normLast = item.lastUserText.replace(/\s+/g, ' ').trim()
    const showLast = normLast.length > 0
      && normLast !== normTitle
      && !normTitle.startsWith(normLast.slice(0, 24))
      && !normLast.startsWith(normTitle.slice(0, 24))
    const detail = showLast
      ? `${normTitle} — 最近：${normLast}`
      : (normTitle || normLast || '(untitled)')
    lines.push(`- ${head} | ${detail}`)
  }
  return lines.join('\n')
}

export function normalizeCwdKey(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const resolved = path.resolve(trimmed).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isBroadContainerDir(norm: string): boolean {
  if (!norm || norm === '/' || /^[a-z]:$/i.test(norm)) return true
  const home = normalizeCwdKey(os.homedir())
  if (norm === home) return true
  const desktop = normalizeCwdKey(path.join(os.homedir(), 'Desktop'))
  if (norm === desktop) return true
  return false
}

/** True when `itemCwd` belongs to the same workspace/project as `targetCwd` (without matching broad home/Desktop parents). */
export function isSameWorkspaceCwd(itemCwd: string, targetCwd: string): boolean {
  const a = normalizeCwdKey(itemCwd)
  const b = normalizeCwdKey(targetCwd)
  if (!a || !b) return false
  if (a === b) return true
  if (!isBroadContainerDir(b) && a.startsWith(`${b}/`)) return true
  if (!isBroadContainerDir(a) && b.startsWith(`${a}/`)) return true
  return false
}

const TRIVIAL_ACK_RE = /^(?:ok|okay|yes|no|y|n|\d+|go|done|next|sure|好|好的|行|行吧|可|可以|继续|改|嗯|哦|是|对|不是|明白|了解|收到|谢谢|你装|你切)[.。!！?？]*$/i

function pickSubstantiveLastUserText(turns: readonly DialogueTurn[], maxChars: number): string {
  let fallback = ''
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!
    if (turn.role !== 'user') continue
    const cleaned = turn.text.replace(/\s+/g, ' ').trim()
    if (cleaned.length === 0) continue
    const labeled = attributedText(turn, cleaned)
    const clipped = labeled.length > maxChars ? `${labeled.slice(0, maxChars - 1)}…` : labeled
    if (!fallback) fallback = clipped
    if (turn.quoted && turn.quoted.ratio >= 0.85) continue
    if (cleaned.length >= 4 && !TRIVIAL_ACK_RE.test(cleaned)) {
      return clipped
    }
  }
  return fallback
}

function compressJson(value: unknown): Buffer {
  const raw = Buffer.from(JSON.stringify(value), 'utf8')
  return Buffer.from(zstdCompressSync(raw))
}

function decompressJson<T>(blob: Uint8Array): T {
  const raw = zstdDecompressSync(blob)
  return JSON.parse(raw.toString('utf8')) as T
}

export class MemorySqliteStore {
  readonly dbPath: string
  readonly readOnly: boolean
  readonly writerRejected: boolean
  private readonly db: DatabaseSync
  private facetCache?: { revision: string; facets: DialogueFacets }
  private closed = false

  constructor(dbPath: string, options?: { readOnly?: boolean }) {
    this.dbPath = dbPath
    let readOnly = options?.readOnly === true
    let writerRejected = false
    if (!readOnly && fs.existsSync(dbPath)) {
      let probe: DatabaseSync | undefined
      try {
        probe = new DatabaseSync(dbPath, { readOnly: true })
        const hasKv = probe.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'kv'").get()
        if (hasKv !== undefined) {
          const row = probe.prepare("SELECT value FROM kv WHERE key = 'min_writer_schema'").get() as { value?: string } | undefined
          const required = Number(row?.value ?? 0)
          if (Number.isFinite(required) && required > SCHEMA_WRITER_VERSION) {
            readOnly = true
            writerRejected = true
          }
        }
      } catch {
        // Leave normal open path to handle corrupt/new/locked files.
      } finally {
        probe?.close()
      }
    }
    this.readOnly = readOnly
    this.writerRejected = writerRejected
    if (this.readOnly) {
      this.db = new DatabaseSync(dbPath, { readOnly: true })
    } else {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true })
      this.db = new DatabaseSync(dbPath)
      this.initSchema()
    }
    // SQLite lower() is ASCII-only. Match both terms on one route, before reading any turn blobs.
    this.db.function('matches_dialogue_model', { deterministic: true, directOnly: true }, (json, model, provider, exact) =>
      Number(decodeModels(json).models?.some(m => {
        const id = m.model.toLowerCase()
        return (exact ? id === model : id.includes(String(model)))
          && (m.provider ?? '').toLowerCase().includes(String(provider))
      }) ?? false))
  }

  private hasTable(name: string): boolean {
    if (!this.readOnly) return true
    const row = this.db.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(name)
    return row !== undefined
  }

  private hasDialogueColumn(name: string): boolean {
    return this.db.prepare('PRAGMA table_info(dialogues)').all().some(r => r.name === name)
  }

  private get hasModels(): boolean {
    return !this.readOnly || this.hasDialogueColumn('models_json')
  }

  private get dialogueColumns(): string {
    // Read-only CLI/recall may open a pre-migration database. Do not select the blob for lists.
    const cursor = !this.readOnly || this.hasDialogueColumn('reviewed_turns') ? 'reviewed_turns'
      : 'CASE WHEN reviewed_at IS NULL THEN 0 ELSE turn_count END AS reviewed_turns'
    return `source_key, harness, session_id, title, cwd, raw_path,
            started_at, updated_at, turn_count, raw_chars, compressed_bytes,
            watermark, ingested_at, reviewed_at, ${cursor}${this.hasModels ? ', models_json' : ''}`
  }

  private get unreadFilter(): string {
    return !this.readOnly || this.hasDialogueColumn('reviewed_turns') ? 'turn_count > reviewed_turns' : 'reviewed_at IS NULL'
  }

  private writeTransaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS dialogues (
        source_key TEXT PRIMARY KEY,
        harness TEXT NOT NULL,
        session_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        raw_path TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        turn_count INTEGER NOT NULL DEFAULT 0,
        raw_chars INTEGER NOT NULL DEFAULT 0,
        compressed_bytes INTEGER NOT NULL DEFAULT 0,
        watermark TEXT NOT NULL DEFAULT '',
        ingested_at INTEGER NOT NULL,
        reviewed_at INTEGER,
        reviewed_turns INTEGER NOT NULL DEFAULT 0,
        models_json TEXT,
        turns_zstd BLOB NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dialogues_updated ON dialogues(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_dialogues_harness ON dialogues(harness, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_dialogues_session ON dialogues(session_id);
      CREATE INDEX IF NOT EXISTS idx_dialogues_unreviewed ON dialogues(reviewed_at, updated_at DESC);

      CREATE TABLE IF NOT EXISTS source_skips (
        source_key TEXT NOT NULL,
        harness TEXT NOT NULL,
        watermark TEXT NOT NULL,
        PRIMARY KEY(source_key, harness)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS sources (
        name TEXT PRIMARY KEY,
        script_path TEXT NOT NULL,
        command TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        description TEXT,
        registered_at INTEGER NOT NULL,
        last_run_at INTEGER,
        last_duration_ms INTEGER,
        last_error TEXT
      );

      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        files_json TEXT NOT NULL,
        compressed_bytes INTEGER NOT NULL,
        payload_zstd BLOB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS excluded_sessions (
        session_id TEXT PRIMARY KEY,
        reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS observer_cases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_key TEXT NOT NULL,
        reply_seq INTEGER NOT NULL,
        reviewed_at INTEGER,
        payload_zstd BLOB NOT NULL,
        UNIQUE(source_key, reply_seq)
      );

      CREATE TABLE IF NOT EXISTS supervisor_picks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_key TEXT NOT NULL REFERENCES dialogues(source_key) ON DELETE CASCADE,
        turn_offset INTEGER NOT NULL,
        reviewed_at INTEGER,
        work_zstd BLOB,
        UNIQUE(source_key, turn_offset)
      );

      CREATE TABLE IF NOT EXISTS research_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        backfill INTEGER NOT NULL DEFAULT 0,
        source_key TEXT NOT NULL UNIQUE REFERENCES dialogues(source_key) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_research_queue ON research_changes(backfill, id);

      CREATE TABLE IF NOT EXISTS supervisor_state (
        session_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL,
        auto INTEGER NOT NULL,
        web INTEGER NOT NULL,
        note TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS supervisor_timeline (
        id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES supervisor_state(session_id) ON DELETE CASCADE,
        payload_zstd BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_supervisor_timeline ON supervisor_timeline(session_id, id);

      CREATE TABLE IF NOT EXISTS dsh_tab_adoptions (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        adoption TEXT NOT NULL,
        PRIMARY KEY(session_id, message_id)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS assistant_line_hashes (
        hash TEXT NOT NULL,
        source_key TEXT NOT NULL REFERENCES dialogues(source_key) ON DELETE CASCADE,
        turn_idx INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(hash, source_key)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_asst_hash_source ON assistant_line_hashes(source_key);

      CREATE TABLE IF NOT EXISTS dialogue_links (
        from_key TEXT NOT NULL REFERENCES dialogues(source_key) ON DELETE CASCADE,
        to_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        from_turn INTEGER NOT NULL DEFAULT -1,
        to_turn INTEGER NOT NULL DEFAULT -1,
        chars INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(from_key, to_key, kind, from_turn)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_links_to ON dialogue_links(to_key);
    `)

    const hasDuration = () => this.db.prepare('PRAGMA table_info(sources)').all().some(r => r.name === 'last_duration_ms')
    if (!hasDuration()) this.writeTransaction(() => {
      if (!hasDuration()) this.db.exec('ALTER TABLE sources ADD COLUMN last_duration_ms INTEGER')
    })
    if (!this.hasDialogueColumn('reviewed_turns') || !this.hasDialogueColumn('models_json')) {
      this.writeTransaction(() => {
        // Another process may have finished the migration while this handle waited for the lock.
        if (!this.hasDialogueColumn('reviewed_turns')) this.db.exec(`
          ALTER TABLE dialogues ADD COLUMN reviewed_turns INTEGER NOT NULL DEFAULT 0;
          UPDATE dialogues SET reviewed_turns = turn_count WHERE reviewed_at IS NOT NULL;
        `)
        if (!this.hasDialogueColumn('models_json')) this.db.exec('ALTER TABLE dialogues ADD COLUMN models_json TEXT')
      })
    }

    // One-time migration: drop legacy uncompressed FTS5 copy (which bloated DB ~8x) and reclaim space.
    const legacyFts = this.db.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'dialogues_fts'",
    ).get()
    if (legacyFts !== undefined) {
      this.db.exec('DROP TABLE IF EXISTS dialogues_fts;')
      try {
        this.db.exec('VACUUM;')
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      } catch {
        // Non-fatal if another handle is concurrently open; pages are still marked free.
      }
    }

    // One-time migration: unlock legacy blanket-excluded maintainer sessions so real human conversations
    // inside memory sessions are preserved (synthetic wake turns are filtered at projection time).
    const migratedExclusions = this.db.prepare(
      "SELECT value FROM kv WHERE key = 'migrated_maintainer_exclusions_v1'",
    ).get() as { value?: string } | undefined
    if (migratedExclusions?.value !== '1') {
      this.db.prepare(
        "DELETE FROM excluded_sessions WHERE reason IN ('maintainer', 'maintainer-retired', 'maintainer-config')",
      ).run()
      this.setKv('migrated_maintainer_exclusions_v1', '1')
    }

    const currentMinWriter = Number(this.getKv('min_writer_schema') ?? 0)
    if (!Number.isFinite(currentMinWriter) || currentMinWriter < SCHEMA_WRITER_VERSION) {
      this.writeTransaction(() => {
        if (Number(this.getKv('min_writer_schema')) >= SCHEMA_WRITER_VERSION) return
        if (!this.db.prepare('PRAGMA table_info(supervisor_picks)').all().some(r => r.name === 'work_zstd')) {
          this.db.exec('ALTER TABLE supervisor_picks ADD COLUMN work_zstd BLOB')
        }
        this.queueResearchBacklog()
        this.setKv('min_writer_schema', String(SCHEMA_WRITER_VERSION))
      })
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  getKv(key: string): string | undefined {
    if (!this.hasTable('kv')) return undefined
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value
  }

  setKv(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO kv(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value)
  }

  /** Claim a whole sealed batch, also across multiple plugin processes sharing this database. */
  commitExam(keys: string[], serialized: string): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const key of new Set(keys)) {
        if (this.getKv(key)) throw new Error('该题已由另一场盲测使用。')
        this.setKv(key, '1')
      }
      this.setKv('exam:last', serialized)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  // A re-sync can rebuild a whole dialogue long after its 200-case comparison window expired.
  recordTabAdoption(sessionId: string, messageId: string, adoption: TabAdoption): void {
    this.db.prepare('INSERT OR IGNORE INTO dsh_tab_adoptions VALUES (?, ?, ?)').run(sessionId, messageId, adoption)
  }

  tabAdoptions(sessionId: string): Map<string, TabAdoption> {
    if (!this.hasTable('dsh_tab_adoptions')) return new Map()
    const rows = this.db.prepare('SELECT message_id, adoption FROM dsh_tab_adoptions WHERE session_id = ?')
      .all(sessionId) as Array<{ message_id: string; adoption: TabAdoption }>
    return new Map(rows.map(r => [r.message_id, r.adoption]))
  }

  saveObserverCase(sample: ObserverCase): void {
    if (sample.throughSeq >= sample.replySeq || sample.observedAt > sample.repliedAt) return
    this.db.prepare(`INSERT OR IGNORE INTO observer_cases(source_key, reply_seq, payload_zstd)
      VALUES (?, ?, ?)`).run(sample.sourceKey, sample.replySeq, compressJson(sample))
    this.db.exec(`DELETE FROM observer_cases WHERE id <=
      (SELECT id FROM observer_cases ORDER BY id DESC LIMIT 1 OFFSET 200)`)
  }

  observerCases(limit = 10, pending = false): Array<ObserverCase & { id: number }> {
    if (!this.hasTable('observer_cases')) return []
    const rows = this.db.prepare(`SELECT id, payload_zstd FROM observer_cases
      ${pending ? 'WHERE reviewed_at IS NULL ORDER BY id' : 'ORDER BY id DESC'} LIMIT ?`)
      .all(Math.max(1, Math.min(200, Math.trunc(limit))))
    const lookup = this.hasTable('assistant_line_hashes')
      ? (hashes: readonly string[]) => this.lookupAssistantLineHashes(hashes)
      : undefined
    const dialogueTurnsCache = new Map<string, readonly DialogueTurn[] | null>()
    return rows.map(r => {
      const id = Number(r.id)
      const base: ObserverCase = decompressJson<ObserverCase>(r.payload_zstd as Uint8Array)
      const enriched = base.replyQuoted || base.replySource === 'relay' ? undefined : this.enrichObserverCase(base, lookup, dialogueTurnsCache)
      return { ...(enriched ?? base), id }
    })
  }

  private enrichObserverCase(
    sample: ObserverCase,
    lookup?: (hashes: readonly string[]) => Map<string, readonly AssistantLineHit[]>,
    turnsCache?: Map<string, readonly DialogueTurn[] | null>,
  ): ObserverCase | undefined {
    if (sample.replyQuoted || !sample.reply || sample.reply.length < 150) return undefined
    let quoted: DialogueQuote | undefined
    let sourceText: string | undefined
    let sourceTurnIdx = -1

    // Prefer the full pre-truncation user turn from the stored dialogue so ratio and lineRange stay exact.
    if (sample.sourceKey && this.hasTable('dialogues') && !sample.reply.includes('[已折叠转贴')) {
      let turns = turnsCache?.get(sample.sourceKey)
      if (turns === undefined) {
        const row = this.db.prepare('SELECT turns_zstd FROM dialogues WHERE source_key = ?').get(sample.sourceKey) as
          | { turns_zstd: Uint8Array }
          | undefined
        try {
          turns = row ? decompressJson<DialogueTurn[]>(row.turns_zstd) : null
        } catch {
          turns = null
        }
        turnsCache?.set(sample.sourceKey, turns)
      }
      if (turns) {
        const needle = sample.reply.slice(0, 120).replace(/\r\n/g, '\n').trim()
        if (needle.length >= 20) {
          for (let i = 0; i < turns.length; i++) {
            const t = turns[i]!
            if (t.role !== 'user') continue
            const normText = t.text.replace(/\r\n/g, '\n').trim()
            if (normText.startsWith(needle) || sample.reply.replace(/\r\n/g, '\n').trim().startsWith(normText.slice(0, 120))) {
              sourceText = t.text
              sourceTurnIdx = i
              quoted = t.quoted ?? detectQuotedUserTurn(t.text, sample.sourceKey, t.timestamp ?? sample.repliedAt, lookup)
              break
            }
          }
        }
      }
    }

    if (!quoted) {
      quoted = detectQuotedUserTurn(sample.reply, sample.sourceKey, sample.repliedAt, lookup)
    }
    if (!quoted) return undefined

    const nextSource = (!sample.replySource || sample.replySource === 'manual') && quoted.ratio >= 0.7
      ? 'quoted'
      : sample.replySource
    const rawForFold = sourceText ?? sample.reply
    const folded = !sample.reply.includes('[已折叠转贴') && quoted.chars >= 400
      ? foldQuotedUserText(rawForFold, quoted, sourceTurnIdx >= 0 ? sourceTurnIdx : -1, 400).slice(0, 2000)
      : sample.reply
    return {
      ...sample,
      ...(nextSource ? { replySource: nextSource } : {}),
      replyQuoted: quoted,
      reply: folded,
    }
  }

  markObserverCasesReviewed(ids: readonly number[]): void {
    if (!ids.length) return
    this.db.prepare(`UPDATE observer_cases SET reviewed_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`)
      .run(Date.now(), ...ids)
  }

  supervisorEnabled(sessionId: string): boolean {
    if (!this.hasTable('supervisor_state')) return false
    return this.db.prepare('SELECT enabled FROM supervisor_state WHERE session_id = ?').get(sessionId)?.enabled === 1
  }

  supervisorState(sessionId: string): (SupervisorSettings & { timeline: SupervisorTimelineEntry[] }) | undefined {
    if (!this.hasTable('supervisor_state')) return undefined
    // One snapshot, ordered by insertion even for events sharing a clock tick.
    const rows = this.db.prepare(`SELECT enabled, auto, web, note, payload_zstd
      FROM supervisor_state LEFT JOIN supervisor_timeline USING (session_id)
      WHERE session_id = ? ORDER BY id`).iterate(sessionId)
    let settings: SupervisorSettings | undefined
    const timeline: SupervisorTimelineEntry[] = []
    for (const row of rows) {
      settings ??= { enabled: row.enabled === 1, auto: row.auto === 1, web: row.web === 1, note: String(row.note) }
      if (row.payload_zstd !== null) timeline.push(decompressJson<SupervisorTimelineEntry>(row.payload_zstd as Uint8Array))
    }
    return settings && { ...settings, timeline }
  }

  saveSupervisorState(sessionId: string, state: SupervisorSettings, entry?: SupervisorTimelineEntry, cwd?: string): void {
    this.writeTransaction(() => {
      this.db.prepare(`INSERT INTO supervisor_state(session_id, enabled, auto, web, note) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET enabled = excluded.enabled, auto = excluded.auto,
          web = excluded.web, note = excluded.note`)
        .run(sessionId, Number(state.enabled), Number(state.auto), Number(state.web), state.note)
      if (!entry) return
      const { kind, text, at } = entry
      const event = this.db.prepare('INSERT INTO supervisor_timeline(session_id, payload_zstd) VALUES (?, ?)')
        .run(sessionId, compressJson({ kind, text, at }))
      if (kind !== 'user' || !text.trim()) return

      // Only human input leaves the private timeline. Never append to the re-syncable dsh: projection.
      const sourceKey = `${SUPERVISOR_HARNESS}:${sessionId}`
      const previous = this.getDialogue(sourceKey)
      const turns: DialogueTurn[] = [...previous?.turns ?? [], { role: 'user', text, timestamp: at }]
      this.writeDialogue({
        sourceKey, harness: SUPERVISOR_HARNESS, sessionId, title: `副驾真人原话 · 主会话 dsh:${sessionId}`,
        cwd: cwd || previous?.cwd || '', startedAt: previous?.startedAt ?? at, updatedAt: at, turns,
      }, `supervisor:${event.lastInsertRowid}`, turns, compressJson(turns))
      this.db.prepare('INSERT INTO supervisor_picks(source_key, turn_offset) VALUES (?, ?)').run(sourceKey, turns.length - 1)
    })
  }

  clearSupervisorState(sessionId: string): void {
    this.writeTransaction(() => {
      // Cascading foreign keys remove the timeline and its research pointers respectively.
      this.db.prepare('DELETE FROM supervisor_state WHERE session_id = ?').run(sessionId)
      this.db.prepare('DELETE FROM observer_cases WHERE source_key = ?').run(`dsh:${sessionId}`)
      this.deleteDialogue(`${SUPERVISOR_HARNESS}:${sessionId}`)
    })
  }

  /** Only original material crosses the maintainer boundary, never the picker's interpretation. */
  pendingPicksCount(): number {
    if (!this.hasTable('supervisor_picks')) return 0
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM supervisor_picks WHERE reviewed_at IS NULL').get() as { n: number } | undefined
    return Number(row?.n ?? 0)
  }

  pendingPicks(limit = 24, exclude: readonly string[] = []) {
    if (!this.hasTable('supervisor_picks')) return []
    const where = exclude.length ? ` AND source_key NOT IN (${exclude.map(() => '?').join(',')})` : ''
    return this.db.prepare(`SELECT *
      FROM supervisor_picks WHERE reviewed_at IS NULL${where} ORDER BY id LIMIT ?`)
      .all(...exclude, Math.max(1, Math.min(100, Math.trunc(limit))))
      .map(row => ({ id: Number(row.id), sourceKey: String(row.source_key), offset: Number(row.turn_offset),
        ...(row.work_zstd ? { excerpts: decompressJson<{ before?: string; after?: string }>(row.work_zstd as Uint8Array) } : {}) }))
  }

  acknowledgePicks(ids: readonly number[]): void {
    if (!ids.length) return
    this.db.prepare(`UPDATE supervisor_picks SET reviewed_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`)
      .run(Date.now(), ...ids)
  }

  private queueResearchBacklog(): void {
    // The old wall-clock cursor can't prove what was shown. Revisit it behind live changes.
    this.db.prepare(`INSERT OR IGNORE INTO research_changes(source_key, backfill)
      SELECT source_key, 1 FROM dialogues WHERE harness <> ? ORDER BY ingested_at DESC, source_key`).run(SUPERVISOR_HARNESS)
  }

  pendingResearch(exclude: readonly string[] = []) {
    return this.db.prepare(`SELECT r.id, d.source_key AS sourceKey, d.harness, d.title, d.turn_count AS turns
      FROM research_changes r JOIN dialogues d USING(source_key)
      WHERE r.source_key NOT IN (SELECT value FROM json_each(?)) ORDER BY r.backfill, r.id LIMIT 12`)
      .all(JSON.stringify(exclude)) as Array<{ id: number; sourceKey: string; harness: string; title: string; turns: number }>
  }

  acknowledgeResearch(ids: readonly number[]): void {
    if (ids.length) this.db.prepare('DELETE FROM research_changes WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids))
  }

  addExcludedSession(sessionId: string, reason = 'maintainer'): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO excluded_sessions(session_id, reason, created_at) VALUES (?, ?, ?)
    `).run(sessionId, reason, Date.now())
  }

  isSessionExcluded(sessionId: string): boolean {
    const row = this.db.prepare('SELECT 1 AS ok FROM excluded_sessions WHERE session_id = ?').get(sessionId)
    return row !== undefined
  }

  getWatermark(sourceKey: string): string | undefined {
    if (!this.hasTable('dialogues')) return undefined
    const row = this.db.prepare('SELECT watermark FROM dialogues WHERE source_key = ?').get(sourceKey) as
      | { watermark: string }
      | undefined
    return row?.watermark
  }

  updateWatermark(sourceKey: string, watermark: string): void {
    this.db.prepare('UPDATE dialogues SET watermark = ? WHERE source_key = ?').run(watermark, sourceKey)
  }

  /** Extractor state is unpaginated and includes non-dialogue files, not just browseable sessions. */
  sourceWatermarks(harness: string): Record<string, string> {
    const tables = ['source_skips', 'dialogues'].filter(table => this.hasTable(table))
    if (!tables.length) return {}
    const sql = tables.map(table => `SELECT source_key, watermark FROM ${table} WHERE harness = ?`).join(' UNION ALL ')
    const rows = this.db.prepare(sql).all(...tables.map(() => harness))
    return Object.fromEntries(rows.map(row => [String(row.source_key), String(row.watermark)]))
  }

  saveSourceSkips(harness: string, rows: readonly { sourceKey: string; watermark: string }[]): void {
    if (!rows.length) return
    this.writeTransaction(() => {
      const save = this.db.prepare(`
        INSERT INTO source_skips(source_key, harness, watermark)
        SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM dialogues WHERE source_key = ?)
        ON CONFLICT(source_key, harness) DO UPDATE SET watermark = excluded.watermark
        WHERE source_skips.watermark <> excluded.watermark
      `)
      for (const row of rows) save.run(row.sourceKey, harness, row.watermark, row.sourceKey)
    })
  }

  /** A bounded runner batch commits atomically. Count only inserted/updated projections. */
  upsertDialogues(inputs: readonly UpsertDialogueInput[]): number {
    if (!inputs.length) return 0
    return this.writeTransaction(() => {
      let count = 0
      for (const input of inputs) if (this.upsertDialogue(input).changed) count++
      return count
    })
  }

  upsertDialogue({ doc, watermark }: UpsertDialogueInput): { changed: boolean; compressedBytes: number; rawChars: number } {
    if (doc.harness === SUPERVISOR_HARNESS || doc.sourceKey.startsWith(`${SUPERVISOR_HARNESS}:`)) {
      throw new Error(`${SUPERVISOR_HARNESS} 是副驾真人输入的保留来源。`)
    }
    if (this.getWatermark(doc.sourceKey) === watermark) {
      return { changed: false, compressedBytes: 0, rawChars: 0 }
    }
    const cleanedTurns: DialogueTurn[] = []
    for (const t of doc.turns) {
      const text = t.text.trim()
      if (!text) continue
      const model = normalizeDialogueModel(t.model)
      const quoted = t.role === 'user' ? normalizeDialogueQuote(t.quoted) : undefined
      cleanedTurns.push({
        role: t.role,
        text,
        ...(model ? { model } : {}),
        ...(t.origin ? { origin: t.origin } : {}),
        ...(t.adoption ? { adoption: t.adoption } : {}),
        ...(quoted ? { quoted } : {}),
        ...(t.timestamp !== undefined ? { timestamp: t.timestamp } : {}),
      })
    }
    // Serialize reading the old prefix, quote matching, pruning picks and updating the row with markReviewed.
    const write = () => this.writeDialogue(doc, watermark, cleanedTurns)
    return this.db.isTransaction ? write() : this.writeTransaction(write)
  }

  private lookupAssistantLineHashes(hashes: readonly string[]): Map<string, readonly AssistantLineHit[]> {
    const out = new Map<string, AssistantLineHit[]>()
    if (!hashes.length || !this.hasTable('assistant_line_hashes')) return out
    const rows = this.db.prepare(`
      SELECT hash, source_key, turn_idx, updated_at
      FROM assistant_line_hashes
      WHERE hash IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(hashes)) as Array<Record<string, unknown>>
    for (const row of rows) {
      const hash = String(row.hash)
      const list = out.get(hash) ?? []
      list.push({
        sourceKey: String(row.source_key),
        turnIdx: Number(row.turn_idx),
        updatedAt: Number(row.updated_at),
      })
      out.set(hash, list)
    }
    return out
  }

  /** Detect pasted local assistant output or known external wrapper on a single user reply. */
  detectQuote(text: string, ownSourceKey: string, ownUpdatedAt: number): DialogueQuote | undefined {
    if (ownSourceKey.startsWith(`${SUPERVISOR_HARNESS}:`)) return undefined
    const lookup = this.hasTable('assistant_line_hashes')
      ? (hashes: readonly string[]) => this.lookupAssistantLineHashes(hashes)
      : undefined
    return detectQuotedUserTurn(text, ownSourceKey, ownUpdatedAt, lookup)
  }

  /** Annotate user turns that embed pasted local assistant output or known external paste wrappers. */
  annotateTurnQuotes(turns: readonly DialogueTurn[], ownSourceKey: string, ownUpdatedAt: number): DialogueTurn[] {
    if (ownSourceKey.startsWith(`${SUPERVISOR_HARNESS}:`)) return [...turns]
    const lookup = this.hasTable('assistant_line_hashes')
      ? (hashes: readonly string[]) => this.lookupAssistantLineHashes(hashes)
      : undefined
    return turns.map(turn => {
      if (turn.role !== 'user' || turn.quoted) return turn
      const turnTs = turn.timestamp && turn.timestamp > 0 ? turn.timestamp : ownUpdatedAt
      const quoted = detectQuotedUserTurn(turn.text, ownSourceKey, turnTs, lookup)
      return quoted ? { ...turn, quoted } : turn
    })
  }

  private indexDialogueProvenance(
    sourceKey: string,
    updatedAt: number,
    startedAt: number,
    turns: readonly DialogueTurn[],
    references?: readonly DialogueReference[],
  ): { newHashes: string[]; minNewHashTs: number } {
    const newHashes: string[] = []
    let minNewHashTs = 0
    if (this.readOnly || sourceKey.startsWith(`${SUPERVISOR_HARNESS}:`)) return { newHashes, minNewHashTs }
    if (this.hasTable('assistant_line_hashes')) {
      const existingRows = this.db.prepare(
        'SELECT hash, turn_idx, updated_at FROM assistant_line_hashes WHERE source_key = ?',
      ).all(sourceKey) as Array<{ hash: string; turn_idx: number; updated_at: number }>
      const existing = new Map<string, { turnIdx: number; updatedAt: number }>()
      for (const r of existingRows) {
        existing.set(String(r.hash), { turnIdx: Number(r.turn_idx), updatedAt: Number(r.updated_at) })
      }
      const fallbackTs = startedAt > 0 && startedAt <= updatedAt ? startedAt : updatedAt
      const extracted = extractAssistantLineHashes(turns)
      const currentHashes = new Set<string>(extracted.map(e => e.hash))

      const delHash = this.db.prepare('DELETE FROM assistant_line_hashes WHERE source_key = ? AND hash = ?')
      for (const oldHash of existing.keys()) {
        if (!currentHashes.has(oldHash)) delHash.run(sourceKey, oldHash)
      }
      const insertHash = this.db.prepare(
        'INSERT OR IGNORE INTO assistant_line_hashes(hash, source_key, turn_idx, updated_at) VALUES (?, ?, ?, ?)',
      )
      const updateHash = this.db.prepare(
        'UPDATE assistant_line_hashes SET turn_idx = ?, updated_at = ? WHERE source_key = ? AND hash = ?',
      )
      for (const item of extracted) {
        const old = existing.get(item.hash)
        const explicitTs = item.timestamp && item.timestamp > 0 ? item.timestamp : undefined
        if (old) {
          // Preserve earliest known timestamp so continuing a parallel session never hides earlier quotes.
          const nextTs = explicitTs !== undefined && explicitTs < old.updatedAt ? explicitTs : old.updatedAt
          if (old.turnIdx !== item.turnIdx || nextTs !== old.updatedAt) {
            updateHash.run(item.turnIdx, nextTs, sourceKey, item.hash)
          }
        } else {
          const ts = explicitTs ?? fallbackTs
          insertHash.run(item.hash, sourceKey, item.turnIdx, ts)
          newHashes.push(item.hash)
          if (ts > 0 && (minNewHashTs === 0 || ts < minNewHashTs)) minNewHashTs = ts
        }
      }
    }
    if (this.hasTable('dialogue_links')) {
      this.db.prepare('DELETE FROM dialogue_links WHERE from_key = ?').run(sourceKey)
      const insertLink = this.db.prepare(`
        INSERT OR REPLACE INTO dialogue_links(from_key, to_key, kind, from_turn, to_turn, chars)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      for (let i = 0; i < turns.length; i++) {
        const q = turns[i]!.quoted
        if (q?.sourceKey && q.sourceKey !== sourceKey) {
          insertLink.run(sourceKey, q.sourceKey, 'quote', i, q.turn ?? -1, q.chars)
        }
      }
      for (const ref of references ?? []) {
        const target = ref.sourceKey.trim()
        if (!target || target === sourceKey) continue
        const fromTurn = typeof ref.turn === 'number' && Number.isSafeInteger(ref.turn) && ref.turn >= 0 ? ref.turn : -1
        insertLink.run(sourceKey, target, 'reference', fromTurn, -1, 0)
      }
    }
    return { newHashes, minNewHashTs }
  }

  /**
   * When a source dialogue introduces new assistant line hashes after a quoting peer was already
   * synced, retroactively annotate matching unquoted user turns without disturbing review cursors.
   */
  private backfillPeerQuotesForNewSource(sourceKey: string, minHashTs: number, newHashes: readonly string[]): number {
    if (this.readOnly || !newHashes.length || !this.hasTable('dialogues') || !this.hasTable('assistant_line_hashes')) return 0
    const minUpdatedAt = minHashTs > 0 ? Math.max(0, minHashTs - QUOTE_CLOCK_SKEW_MS) : 0
    const rows = this.db.prepare(`
      SELECT source_key, updated_at, turns_zstd
      FROM dialogues
      WHERE source_key <> ? AND harness <> ? AND raw_chars >= ? AND updated_at >= ?
    `).all(sourceKey, SUPERVISOR_HARNESS, MIN_USER_CHARS_FOR_QUOTE, minUpdatedAt) as Array<Record<string, unknown>>
    if (!rows.length) return 0

    const lookup = (hashes: readonly string[]) => this.lookupAssistantLineHashes(hashes)
    const updateRow = this.db.prepare(
      'UPDATE dialogues SET turns_zstd = ?, compressed_bytes = ? WHERE source_key = ?',
    )
    const insertLink = this.hasTable('dialogue_links')
      ? this.db.prepare(`
          INSERT OR REPLACE INTO dialogue_links(from_key, to_key, kind, from_turn, to_turn, chars)
          VALUES (?, ?, 'quote', ?, ?, ?)
        `)
      : undefined
    let updated = 0
    for (const row of rows) {
      const peerKey = String(row.source_key)
      const peerUpdatedAt = Number(row.updated_at ?? 0)
      let turns: DialogueTurn[]
      try {
        turns = decompressJson<DialogueTurn[]>(row.turns_zstd as Uint8Array)
      } catch {
        continue
      }
      let changed = false
      const nextTurns = turns.map((turn, i) => {
        if (turn.role !== 'user' || turn.quoted || turn.text.length < MIN_USER_CHARS_FOR_QUOTE) return turn
        const turnTs = turn.timestamp && turn.timestamp > 0 ? turn.timestamp : peerUpdatedAt
        const detected = detectQuotedUserTurn(turn.text, peerKey, turnTs, lookup)
        if (!detected) return turn
        changed = true
        if (detected.sourceKey && detected.sourceKey !== peerKey) {
          insertLink?.run(peerKey, detected.sourceKey, i, detected.turn ?? -1, detected.chars)
        }
        return { ...turn, quoted: detected }
      })
      if (changed) {
        const blob = compressJson(nextTurns)
        updateRow.run(blob, blob.byteLength, peerKey)
        updated++
      }
    }
    return updated
  }

  /** One-time chronological backfill of line hashes, quote attribution, clean titles, and quote links. */
  ensureProvenanceIndex(): number {
    if (this.readOnly || !this.hasTable('dialogues') || this.getKv(PROVENANCE_INDEX_KEY) === '1') return 0
    return this.backfillProvenance()
  }

  backfillProvenance(): number {
    if (this.readOnly || !this.hasTable('dialogues')) return 0
    return this.writeTransaction(() => {
      // Preserve earliest known per-hash timestamp across parallel conversations.
      const prevTimestamps = new Map<string, number>()
      if (this.hasTable('assistant_line_hashes')) {
        const oldHashes = this.db.prepare('SELECT hash, source_key, updated_at FROM assistant_line_hashes').all() as Array<{
          hash: string; source_key: string; updated_at: number
        }>
        for (const h of oldHashes) {
          const k = `${h.source_key}\0${h.hash}`
          const ts = Number(h.updated_at ?? 0)
          if (ts > 0) prevTimestamps.set(k, ts)
        }
      }

      const rows = this.db.prepare(`
        SELECT source_key, harness, title, started_at, updated_at, turns_zstd
        FROM dialogues
        WHERE harness <> ?
        ORDER BY updated_at ASC
      `).all(SUPERVISOR_HARNESS) as Array<Record<string, unknown>>

      this.db.prepare('DELETE FROM assistant_line_hashes').run()
      this.db.prepare("DELETE FROM dialogue_links WHERE kind = 'quote'").run()

      const insertHash = this.db.prepare(
        'INSERT OR IGNORE INTO assistant_line_hashes(hash, source_key, turn_idx, updated_at) VALUES (?, ?, ?, ?)',
      )
      const insertLink = this.db.prepare(`
        INSERT OR REPLACE INTO dialogue_links(from_key, to_key, kind, from_turn, to_turn, chars)
        VALUES (?, ?, 'quote', ?, ?, ?)
      `)
      const updateRow = this.db.prepare(
        'UPDATE dialogues SET title = ?, turns_zstd = ?, compressed_bytes = ? WHERE source_key = ?',
      )

      // Pass 1: build the full order-independent assistant hash index using per-turn / earliest timestamps.
      const decoded: Array<{ sourceKey: string; oldTitle: string; updatedAt: number; turns: DialogueTurn[] }> = []
      const memIndex = new Map<string, AssistantLineHit[]>()
      for (const row of rows) {
        const sourceKey = String(row.source_key)
        const updatedAt = Number(row.updated_at ?? 0)
        const startedAt = Number(row.started_at ?? 0)
        const oldTitle = String(row.title ?? '')
        let turns: DialogueTurn[]
        try {
          turns = decompressJson<DialogueTurn[]>(row.turns_zstd as Uint8Array)
        } catch {
          continue
        }
        decoded.push({ sourceKey, oldTitle, updatedAt, turns })
        const fallbackTs = startedAt > 0 && startedAt <= updatedAt ? startedAt : updatedAt
        for (const item of extractAssistantLineHashes(turns)) {
          const prevTs = prevTimestamps.get(`${sourceKey}\0${item.hash}`)
          let ts: number
          if (item.timestamp && item.timestamp > 0) {
            ts = item.timestamp
          } else if (prevTs && fallbackTs > 0) {
            ts = Math.min(prevTs, fallbackTs)
          } else {
            ts = prevTs || fallbackTs
          }
          insertHash.run(item.hash, sourceKey, item.turnIdx, ts)
          const list = memIndex.get(item.hash) ?? []
          list.push({ sourceKey, turnIdx: item.turnIdx, updatedAt: ts })
          memIndex.set(item.hash, list)
        }
      }

      const lookup = (hashes: readonly string[]) => {
        const out = new Map<string, readonly AssistantLineHit[]>()
        for (const h of hashes) {
          const hits = memIndex.get(h)
          if (hits) out.set(h, hits)
        }
        return out
      }

      // Pass 2: match every user turn using its own timestamp against the full index.
      let updated = 0
      const turnsCache = new Map<string, readonly DialogueTurn[] | null>()
      for (const item of decoded) {
        const { sourceKey, oldTitle, updatedAt, turns } = item
        let changed = false
        const nextTurns = turns.map((turn, i) => {
          if (turn.role !== 'user') return turn
          const turnTs = turn.timestamp && turn.timestamp > 0 ? turn.timestamp : updatedAt
          const detected = detectQuotedUserTurn(turn.text, sourceKey, turnTs, lookup)
          if (detected?.sourceKey && detected.sourceKey !== sourceKey) {
            insertLink.run(sourceKey, detected.sourceKey, i, detected.turn ?? -1, detected.chars)
          }
          if (!sameDialogueQuote(turn.quoted, detected)) {
            changed = true
            const { quoted: _old, ...rest } = turn
            return detected ? { ...rest, quoted: detected } : rest
          }
          return turn
        })
        turnsCache.set(sourceKey, nextTurns)
        const nextTitle = cleanDialogueTitle(oldTitle, nextTurns)
        if (nextTitle !== oldTitle) changed = true
        if (changed) {
          const blob = compressJson(nextTurns)
          updateRow.run(nextTitle, blob, blob.byteLength, sourceKey)
          updated++
        }
      }

      // Pass 3: backfill existing observer_cases (<= 200 rows) so pasted replies never masquerade as manual.
      if (this.hasTable('observer_cases')) {
        const caseRows = this.db.prepare('SELECT id, payload_zstd FROM observer_cases ORDER BY id DESC LIMIT 200').all() as Array<{
          id: number; payload_zstd: Uint8Array
        }>
        const updateCase = this.db.prepare('UPDATE observer_cases SET payload_zstd = ? WHERE id = ?')
        for (const cr of caseRows) {
          let parsed: ObserverCase
          try {
            parsed = decompressJson<ObserverCase>(cr.payload_zstd)
          } catch {
            continue
          }
          const enriched = this.enrichObserverCase(parsed, lookup, turnsCache)
          if (enriched) {
            updateCase.run(compressJson(enriched), cr.id)
          }
        }
      }

      this.setKv(PROVENANCE_INDEX_KEY, '1')
      return updated
    })
  }

  /** Return incoming/outgoing quote & reference links, plus newer 2-hop continuations via shared references. */
  relatedDialogues(sourceKey: string, limit = 6): DialogueLink[] {
    if (!this.hasTable('dialogues') || !this.hasTable('dialogue_links')) return []
    const own = this.db.prepare('SELECT updated_at FROM dialogues WHERE source_key = ?').get(sourceKey) as
      | { updated_at: number }
      | undefined
    if (!own) return []
    const ownUpdatedAt = Number(own.updated_at ?? 0)

    const metaCols = `d.source_key, d.harness, d.title, d.updated_at${this.hasModels ? ', d.models_json' : ''}`
    const incomingRows = this.db.prepare(`
      SELECT l.from_key AS peer_key, l.kind, l.from_turn, l.to_turn, l.chars, ${metaCols}
      FROM dialogue_links l
      JOIN dialogues d ON d.source_key = l.from_key
      WHERE l.to_key = ? AND l.from_key <> ? AND d.harness <> ?
      ORDER BY d.updated_at DESC
    `).all(sourceKey, sourceKey, SUPERVISOR_HARNESS) as Array<Record<string, unknown>>

    const outgoingRows = this.db.prepare(`
      SELECT l.to_key AS peer_key, l.kind, l.from_turn, l.to_turn, l.chars, ${metaCols}
      FROM dialogue_links l
      JOIN dialogues d ON d.source_key = l.to_key
      WHERE l.from_key = ? AND l.to_key <> ? AND d.harness <> ?
      ORDER BY d.updated_at DESC
    `).all(sourceKey, sourceKey, SUPERVISOR_HARNESS) as Array<Record<string, unknown>>

    const toLink = (
      row: Record<string, unknown>,
      direction: 'incoming' | 'outgoing',
      hops: 1 | 2,
      kindOverride?: DialogueLink['kind'],
      viaSourceKey?: string,
    ): DialogueLink => {
      const models = decodeModels(row.models_json)
      const fromTurn = Number(row.from_turn ?? -1)
      const toTurn = Number(row.to_turn ?? -1)
      const chars = Number(row.chars ?? 0)
      return {
        sourceKey: String(row.peer_key),
        direction,
        kind: kindOverride ?? (row.kind === 'reference' ? 'reference' : 'quote'),
        hops,
        ...(viaSourceKey ? { viaSourceKey } : {}),
        ...(fromTurn >= 0 ? { fromTurn } : {}),
        ...(toTurn >= 0 ? { toTurn } : {}),
        ...(chars > 0 ? { chars } : {}),
        harness: String(row.harness),
        title: String(row.title ?? ''),
        updatedAt: Number(row.updated_at ?? 0),
        ...(models.lastModel ? { lastModel: models.lastModel } : {}),
      }
    }

    const seen = new Set<string>([sourceKey])
    const incoming: DialogueLink[] = []
    for (const row of incomingRows) {
      const peer = String(row.peer_key)
      if (seen.has(peer)) continue
      seen.add(peer)
      incoming.push(toLink(row, 'incoming', 1))
    }

    const outgoing: DialogueLink[] = []
    for (const row of outgoingRows) {
      const peer = String(row.peer_key)
      if (seen.has(peer)) continue
      seen.add(peer)
      outgoing.push(toLink(row, 'outgoing', 1))
    }

    // 2-hop continuations: newer dialogues referencing/quoting one of this dialogue's direct neighbors
    // (e.g. GPT session <-> AGY overview <- Gemini continuation session).
    const continuations: DialogueLink[] = []
    const neighborKeys = [...outgoing, ...incoming].map(l => l.sourceKey).slice(0, 6)
    const maxWindowMs = 14 * 86_400_000
    if (neighborKeys.length > 0 && ownUpdatedAt > 0) {
      const hopRows = this.db.prepare(`
        SELECT l.from_key AS peer_key, l.to_key AS via_key, l.kind, l.from_turn, l.to_turn, l.chars, ${metaCols}
        FROM dialogue_links l
        JOIN dialogues d ON d.source_key = l.from_key
        WHERE l.to_key IN (SELECT value FROM json_each(?))
          AND l.from_key <> ?
          AND d.harness <> ?
          AND d.updated_at > ?
          AND d.updated_at <= ?
        ORDER BY d.updated_at DESC
        LIMIT 8
      `).all(
        JSON.stringify(neighborKeys),
        sourceKey,
        SUPERVISOR_HARNESS,
        ownUpdatedAt,
        ownUpdatedAt + maxWindowMs,
      ) as Array<Record<string, unknown>>
      for (const row of hopRows) {
        const peer = String(row.peer_key)
        if (seen.has(peer)) continue
        seen.add(peer)
        continuations.push(toLink(row, 'incoming', 2, 'continuation', String(row.via_key)))
        if (continuations.length >= 2) break
      }
    }

    return [...incoming, ...continuations, ...outgoing].slice(0, Math.max(1, limit))
  }

  /** Count unreviewed non-supervisor dialogues updated after `sinceMs` matching any given workspace directory. */
  countUnreadDialoguesAfter(sinceMs: number, workspaces: readonly string[]): number {
    if (!this.hasTable('dialogues') || !workspaces.length || !Number.isFinite(sinceMs)) return 0
    const roots = workspaces
      .map(ws => expandHome(ws))
      .filter(ws => !isBroadContainerDir(normalizeCwdKey(ws)))
    if (!roots.length) return 0
    const rows = this.db.prepare(`
      SELECT cwd FROM dialogues
      WHERE harness <> ? AND updated_at > ? AND ${this.unreadFilter}
    `).all(SUPERVISOR_HARNESS, Math.trunc(sinceMs)) as Array<{ cwd: string }>
    let count = 0
    for (const row of rows) {
      if (!row.cwd) continue
      if (roots.some(root => isSameWorkspaceCwd(row.cwd, root))) count++
    }
    return count
  }

  private writeDialogue(doc: PureDialogueDocument, watermark: string, rawTurns: readonly DialogueTurn[], preBlob?: Buffer) {
    // Private material is append-only and has its own study queue, not a memory review cursor.
    const supervisor = doc.harness === SUPERVISOR_HARNESS
    const existing = supervisor ? undefined : this.db.prepare(`
      SELECT harness, watermark, title, cwd, raw_path, updated_at, turn_count, raw_chars, reviewed_turns, reviewed_at, models_json, turns_zstd
      FROM dialogues WHERE source_key = ?
    `).get(doc.sourceKey)
    // Recheck under the write lock. An old extractor may already own an unqualified alias.
    if (existing && (existing.harness !== doc.harness || existing.watermark === watermark)) {
      return { changed: false, compressedBytes: 0, rawChars: 0 }
    }
    this.db.prepare('DELETE FROM source_skips WHERE source_key = ?').run(doc.sourceKey)
    const effectiveUpdatedAt = existing ? Math.max(Number(existing.updated_at ?? 0), doc.updatedAt) : doc.updatedAt
    const cleanedTurns = supervisor ? rawTurns : this.annotateTurnQuotes(rawTurns, doc.sourceKey, effectiveUpdatedAt)
    const blob = preBlob && cleanedTurns === rawTurns ? preBlob : compressJson(cleanedTurns)
    const rawChars = cleanedTurns.map(t => t.text).join('\n').length
    const compressedBytes = blob.byteLength
    const now = Date.now()
    const title = cleanDialogueTitle(doc.title, cleanedTurns).slice(0, 200)
    const cwd = doc.cwd ?? ''
    const rawPath = doc.rawPath ?? ''
    const startedAt = doc.startedAt ?? doc.updatedAt
    const modelsJson = encodeModels(doc, cleanedTurns)

    let reviewedTurns = supervisor ? cleanedTurns.length : 0
    if (existing) {
      const sameSize = existing.turn_count === cleanedTurns.length && existing.raw_chars === rawChars
      const picks = this.db.prepare('SELECT id, turn_offset FROM supervisor_picks WHERE source_key = ?').all(doc.sourceKey)
      if (sameSize || existing.reviewed_turns || picks.length) {
        const before = decompressJson<DialogueTurn[]>(existing.turns_zstd as Uint8Array)
        // Timestamps, route attribution and quote provenance do not invalidate an existing review or a pick.
        let metaChanged = existing.models_json !== modelsJson
        let prefix = 0
        while (prefix < before.length && prefix < cleanedTurns.length) {
          const a = before[prefix]!, b = cleanedTurns[prefix]!
          if (a.role !== b.role || a.text !== b.text || a.adoption !== b.adoption || a.origin !== b.origin) break
          if (a.model?.model !== b.model?.model || a.model?.provider !== b.model?.provider) metaChanged = true
          if (!sameDialogueQuote(a.quoted, b.quoted)) metaChanged = true
          prefix++
        }
        if (sameSize && prefix === cleanedTurns.length) {
          // Re-indexing an unchanged conversation must not make it the latest conversation.
          if (metaChanged || existing.title !== title || existing.cwd !== cwd || existing.raw_path !== rawPath) {
            this.db.prepare(`UPDATE dialogues SET title = ?, cwd = ?, raw_path = ?, models_json = ?,
              turns_zstd = ?, compressed_bytes = ?, watermark = ?, ingested_at = ? WHERE source_key = ?`)
              .run(title, cwd, rawPath, modelsJson, blob, compressedBytes, watermark, now, doc.sourceKey)
            const idx = this.indexDialogueProvenance(doc.sourceKey, Number(existing.updated_at ?? doc.updatedAt), startedAt, cleanedTurns, doc.references)
            if (idx.newHashes.length) this.backfillPeerQuotesForNewSource(doc.sourceKey, idx.minNewHashTs, idx.newHashes)
            return { changed: true, compressedBytes, rawChars }
          }
          this.updateWatermark(doc.sourceKey, watermark)
          if (doc.references?.length) {
            const idx = this.indexDialogueProvenance(doc.sourceKey, Number(existing.updated_at ?? doc.updatedAt), startedAt, cleanedTurns, doc.references)
            if (idx.newHashes.length) this.backfillPeerQuotesForNewSource(doc.sourceKey, idx.minNewHashTs, idx.newHashes)
          }
          return { changed: false, compressedBytes: 0, rawChars: 0 }
        }
        reviewedTurns = Math.min(Number(existing.reviewed_turns), prefix)
        // An edit or truncation must not silently retarget a previously selected turn.
        for (const pick of picks) {
          const i = Number(pick.turn_offset)
          const turn = cleanedTurns[i]
          if (turn?.role !== 'user' || turn.adoption || turn.origin !== before[i]?.origin || turn.text !== before[i]?.text) {
            this.db.prepare('DELETE FROM supervisor_picks WHERE id = ?').run(pick.id!)
          }
        }
      }
    }

    this.db.prepare(`
      INSERT INTO dialogues (
        source_key, harness, session_id, title, cwd, raw_path,
        started_at, updated_at, turn_count, raw_chars, compressed_bytes,
        watermark, ingested_at, reviewed_at, reviewed_turns, models_json, turns_zstd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_key) DO UPDATE SET
        harness = excluded.harness,
        session_id = excluded.session_id,
        title = excluded.title,
        cwd = excluded.cwd,
        raw_path = excluded.raw_path,
        started_at = excluded.started_at,
        updated_at = excluded.updated_at,
        turn_count = excluded.turn_count,
        raw_chars = excluded.raw_chars,
        compressed_bytes = excluded.compressed_bytes,
        watermark = excluded.watermark,
        ingested_at = excluded.ingested_at,
        reviewed_at = excluded.reviewed_at,
        reviewed_turns = excluded.reviewed_turns,
        models_json = excluded.models_json,
        turns_zstd = excluded.turns_zstd
    `).run(
      doc.sourceKey,
      doc.harness,
      doc.sessionId,
      title,
      cwd,
      rawPath,
      startedAt,
      doc.updatedAt,
      cleanedTurns.length,
      rawChars,
      compressedBytes,
      watermark,
      now,
      reviewedTurns === cleanedTurns.length ? existing?.reviewed_at ?? now : null,
      reviewedTurns,
      modelsJson,
      blob,
    )
    // A newer revision supersedes its pending pointer, never an in-flight acknowledgement.
    if (!supervisor) this.db.prepare('INSERT OR REPLACE INTO research_changes(source_key) VALUES (?)').run(doc.sourceKey)
    const idx = this.indexDialogueProvenance(doc.sourceKey, doc.updatedAt, startedAt, cleanedTurns, doc.references)
    if (idx.newHashes.length) this.backfillPeerQuotesForNewSource(doc.sourceKey, idx.minNewHashTs, idx.newHashes)
    return { changed: true, compressedBytes, rawChars }
  }

  getDialogue(sourceKey: string): StoredDialogue | undefined {
    if (!this.hasTable('dialogues')) return undefined
    const row = this.db.prepare(`
      SELECT ${this.dialogueColumns}, turns_zstd
      FROM dialogues WHERE source_key = ?
    `).get(sourceKey) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    const turns = decompressJson<DialogueTurn[]>(row.turns_zstd as Uint8Array)
    return {
      ...rowToMeta(row),
      turns,
    }
  }

  /**
   * Resolve a dialogue by exact sourceKey, exact sessionId, unique prefix (e.g. `f8220f1a` or
   * `antigravity:f8220f1a`), or unique sessionId substring (>=6 chars, e.g. `a9c29357` for `session-a9c29357-...`).
   */
  resolveDialogue(sourceKeyOrId: string): DialogueResolution {
    if (!this.hasTable('dialogues')) return { status: 'not_found' }
    const needle = sourceKeyOrId.trim()
    if (!needle) return { status: 'not_found' }

    const exact = this.getDialogue(needle)
    if (exact !== undefined) return { status: 'found', dialogue: exact }

    const selectCols = `SELECT ${this.dialogueColumns}, turns_zstd FROM dialogues`
    const hydrate = (rows: Array<Record<string, unknown>>): DialogueResolution => {
      if (rows.length === 1) {
        const row = rows[0]!
        const turns = decompressJson<DialogueTurn[]>(row.turns_zstd as Uint8Array)
        return { status: 'found', dialogue: { ...rowToMeta(row), turns } }
      }
      if (rows.length > 1) {
        return { status: 'ambiguous', matches: rows.map(rowToMeta) }
      }
      return { status: 'not_found' }
    }

    // The side conversation shares the parent id for search, but must never shadow an id lookup.
    const bySessionId = this.db.prepare(
      `${selectCols} WHERE session_id = ? AND harness <> ? ORDER BY updated_at DESC LIMIT 10`,
    ).all(needle, SUPERVISOR_HARNESS) as Array<Record<string, unknown>>
    if (bySessionId.length > 0) return hydrate(bySessionId)

    if (needle.length >= 4) {
      const escaped = escapeSqlLike(needle.toLowerCase())
      const byPrefix = this.db.prepare(
        `${selectCols} WHERE LOWER(source_key) LIKE ? ESCAPE '\\' OR (harness <> ? AND LOWER(session_id) LIKE ? ESCAPE '\\') ORDER BY updated_at DESC LIMIT 10`,
      ).all(`${escaped}%`, SUPERVISOR_HARNESS, `${escaped}%`) as Array<Record<string, unknown>>
      if (byPrefix.length > 0) return hydrate(byPrefix)
    }

    if (needle.length >= 6) {
      const escaped = escapeSqlLike(needle.toLowerCase())
      const bySub = this.db.prepare(
        `${selectCols} WHERE harness <> ? AND LOWER(session_id) LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 10`,
      ).all(SUPERVISOR_HARNESS, `%${escaped}%`) as Array<Record<string, unknown>>
      if (bySub.length > 0) return hydrate(bySub)
    }

    return { status: 'not_found' }
  }

  /** Resolve exclusions against the whole index, never a page of results or a decompressed body. */
  private excludedKeys(values: readonly string[]): string[] {
    const keys = new Set<string>()
    const byKey = this.db.prepare('SELECT 1 FROM dialogues WHERE source_key = ?')
    const bySession = this.db.prepare('SELECT source_key FROM dialogues WHERE session_id = ?')
    const byPrefix = this.db.prepare(`SELECT source_key FROM dialogues WHERE source_key LIKE ? ESCAPE '\\'
      OR (harness <> ? AND session_id LIKE ? ESCAPE '\\') LIMIT 2`)
    for (const raw of new Set(values)) {
      const key = raw.trim()
      if (!key) continue
      if (byKey.get(key)) {
        keys.add(key)
        continue
      }
      const sessions = bySession.all(key)
      if (sessions.length) {
        for (const row of sessions) keys.add(String(row.source_key))
      } else if (key.length >= 4) {
        const prefix = `${escapeSqlLike(key)}%`
        const matches = byPrefix.all(prefix, SUPERVISOR_HARNESS, prefix)
        if (matches.length === 1) keys.add(String(matches[0]!.source_key))
      }
    }
    return [...keys]
  }

  /** Read only distinct metadata, never the compressed turns. Invalidate on local or external writes. */
  dialogueFacets(): DialogueFacets {
    if (!this.hasTable('dialogues')) return { harnesses: [], models: [] }
    const revision = String(this.db.prepare(`
      SELECT total_changes() || ':' || data_version AS revision FROM pragma_data_version
    `).get()!.revision)
    if (this.facetCache?.revision === revision) return this.facetCache.facets

    const harnesses = this.db.prepare('SELECT DISTINCT harness FROM dialogues ORDER BY harness')
      .all().map(row => String(row.harness))
    const ids = new Map<string, string>()
    if (this.hasModels) {
      const rows = this.db.prepare('SELECT DISTINCT models_json FROM dialogues WHERE models_json IS NOT NULL')
      for (const row of rows.iterate()) {
        for (const { model } of decodeModels(row.models_json).models ?? []) {
          const key = model.toLowerCase()
          if (!ids.has(key)) ids.set(key, model)
        }
      }
    }
    const facets = { harnesses, models: [...ids.values()].sort((a, b) => a.localeCompare(b)) }
    this.facetCache = { revision, facets }
    return facets
  }

  private dialogueWhere(options?: DialogueQueryOptions, omitSupervisor = false) {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (omitSupervisor) {
      clauses.push('harness <> ?')
      params.push(SUPERVISOR_HARNESS)
    }
    if (options?.harness) {
      clauses.push('harness = ?')
      params.push(options.harness)
    }
    if (options?.onlyUnreviewed) clauses.push(this.unreadFilter)
    if (options?.since !== undefined) {
      clauses.push('updated_at >= ?')
      params.push(options.since)
    }
    if (options?.until !== undefined) {
      clauses.push('updated_at < ?')
      params.push(options.until)
    }
    const model = options?.model?.trim().toLowerCase() ?? ''
    const provider = options?.provider?.trim().toLowerCase() ?? ''
    if (model || provider) {
      if (this.hasModels) {
        clauses.push('models_json IS NOT NULL AND matches_dialogue_model(models_json, ?, ?, ?)')
        params.push(model, provider, model && options?.exactModel ? 1 : 0)
      } else clauses.push('0')
    }
    if (options?.excludeSourceKeys?.length) {
      const keys = this.excludedKeys(options.excludeSourceKeys)
      if (keys.length) {
        clauses.push('source_key NOT IN (SELECT value FROM json_each(?))')
        params.push(JSON.stringify(keys))
      }
    }
    return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params }
  }

  listDialogues(options?: DialogueQueryOptions & { sort?: 'recent' | 'longest' }): StoredDialogueMeta[] {
    if (!this.hasTable('dialogues')) return []
    const { where, params } = this.dialogueWhere(options)
    const orderBy = options?.sort === 'longest'
      ? 'ORDER BY turn_count DESC, raw_chars DESC, updated_at DESC'
      : 'ORDER BY updated_at DESC, rowid'
    const limit = Math.max(1, Math.min(options?.limit ?? 50, 500))
    const offset = Math.max(0, options?.offset ?? 0)
    params.push(limit, offset)
    const rows = this.db.prepare(`
      SELECT ${this.dialogueColumns}
      FROM dialogues
      ${where}
      ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...params) as Array<Record<string, unknown>>
    return rows.map(rowToMeta)
  }

  /**
   * Return the most recent dialogues across all harnesses with the latest substantive user turn,
   * optionally filtered to the same workspace directory (`cwdFilter`) to prevent unrelated noise.
   */
  listRecentWindow(options?: DialogueFilters & {
    harness?: string
    limit?: number
    cwdFilter?: string
    excludeSourceKey?: string
    maxLastUserChars?: number
  }): RecentDialogueWindowItem[] {
    if (!this.hasTable('dialogues')) return []
    const limit = Math.max(0, Math.min(options?.limit ?? 3, 20))
    if (limit === 0) return []
    const maxChars = Math.max(20, Math.min(options?.maxLastUserChars ?? 80, 300))
    const cwdFilter = options?.cwdFilter?.trim() || undefined
    const { where, params } = this.dialogueWhere(options, true)

    const stmt = this.db.prepare(`
      SELECT source_key, harness, title, cwd, updated_at, turn_count, turns_zstd${this.hasModels ? ', models_json' : ''}
      FROM dialogues ${where}
      ORDER BY updated_at DESC
    `)

    const items: RecentDialogueWindowItem[] = []
    for (const row of stmt.iterate(...params) as IterableIterator<Record<string, unknown>>) {
      const sourceKey = String(row.source_key)
      if (options?.excludeSourceKey && sourceKey === options.excludeSourceKey) continue
      const rowCwd = String(row.cwd ?? '')
      if (cwdFilter !== undefined && !isSameWorkspaceCwd(rowCwd, cwdFilter)) continue

      let lastUserText = ''
      try {
        const turns = decompressJson<DialogueTurn[]>(row.turns_zstd as Uint8Array)
        lastUserText = pickSubstantiveLastUserText(turns, maxChars)
      } catch {}
      items.push({
        sourceKey,
        harness: String(row.harness),
        title: String(row.title ?? ''),
        cwd: rowCwd,
        updatedAt: Number(row.updated_at ?? 0),
        turnCount: Number(row.turn_count ?? 0),
        ...decodeModels(row.models_json),
        lastUserText,
      })
      if (items.length >= limit) break
    }
    return items
  }

  /**
   * Stream-scan compressed zstd dialogues without storing an uncompressed FTS5 mirror.
   * Keeps SQLite ~8x smaller while matching arbitrary CJK/ASCII substrings, IDs, and ranked multi-term queries.
   */
  searchDialogues(query: string, options?: DialogueQueryOptions & {
    deepRecallCwd?: string
    latest?: boolean
  }): DialogueSearchHit[] {
    const trimmed = query.trim()
    const target = options?.deepRecallCwd
    // Literal searches need room for a full library page plus one lookahead hit.
    const limit = Math.max(1, Math.min(options?.limit ?? 20, target === undefined ? 500 : 100))
    const offset = Math.max(0, options?.offset ?? 0)
    const end = offset + limit
    if (!trimmed && !target && !options?.latest) {
      return this.listDialogues({ ...options, limit }).map(meta => ({ ...meta, snippet: meta.title }))
    }
    if (!this.hasTable('dialogues')) return []
    const { where, params } = this.dialogueWhere(options, options?.latest)

    if (!trimmed) {
      const preferWorkspace = !!target && !options?.latest
      if (!preferWorkspace) params.push(limit, offset)
      const stmt = this.db.prepare(`
        SELECT ${this.dialogueColumns}
        FROM dialogues
        ${where}
        ORDER BY updated_at DESC, rowid
        ${preferWorkspace ? '' : 'LIMIT ? OFFSET ?'}
      `)
      const local: DialogueSearchHit[] = []
      const other: DialogueSearchHit[] = []
      for (const row of stmt.iterate(...params) as IterableIterator<Record<string, unknown>>) {
        const meta = rowToMeta(row)
        if (!preferWorkspace || isSameWorkspaceCwd(meta.cwd, target)) {
          local.push({ ...meta, snippet: meta.title })
          if (local.length >= end) break
        } else if (other.length < end) {
          other.push({ ...meta, snippet: meta.title })
        }
      }
      return preferWorkspace ? [...local, ...other].slice(offset, end) : local
    }

    const stmt = this.db.prepare(`
      SELECT ${this.dialogueColumns}, turns_zstd
      FROM dialogues
      ${where}
      ORDER BY updated_at DESC, rowid
    `)

    // Literal mode (`dialogues search`): require every whitespace-separated term, matching IDs + metadata + body.
    if (target === undefined) {
      const terms = trimmed.toLowerCase().split(/\s+/).filter(Boolean)
      if (terms.length === 0) return []
      const hits: DialogueSearchHit[] = []
      // Skip matches, not SQL rows: some hits only match inside their compressed turns.
      let matched = 0
      for (const row of stmt.iterate(...params) as IterableIterator<Record<string, unknown>>) {
        const meta = rowToMeta(row)
        const metaHaystack = searchMetadata(meta)
        if (terms.every(t => metaHaystack.includes(t))) {
          if (matched++ < offset) continue
          hits.push({ ...meta, snippet: meta.title })
          if (hits.length >= limit) break
          continue
        }
        let turns: DialogueTurn[]
        try {
          turns = decompressJson<DialogueTurn[]>(row.turns_zstd as Uint8Array)
        } catch {
          continue
        }
        const joined = turns.map(t => t.text).join('\n')
        const fullLower = `${metaHaystack}\n${joined.toLowerCase()}`
        if (!terms.every(t => fullLower.includes(t))) continue
        if (matched++ < offset) continue
        const best = findBestMatchingTurn(turns, terms, [])
        const snippet = best.text ? extractMatchSnippet(best.text, best.matchedTerms.length > 0 ? best.matchedTerms : terms) : (extractMatchSnippet(joined, terms) || meta.title)
        hits.push({
          ...meta,
          snippet: attributedText(turns[best.turnIndex ?? -1], snippet),
          ...(best.turnIndex !== undefined ? { matchedTurn: best.turnIndex } : {}),
        })
        if (hits.length >= limit) break
      }
      return hits
    }

    // DeepRecall ranked mode: exact/prefix ID > all terms > partial multi-term / Chinese bigram coverage + workspace boost.
    const { terms, pairs } = tokenizeQuery(trimmed)
    if (terms.length === 0) return []

    const ranked: Array<{ hit: DialogueSearchHit; score: number }> = []
    for (const row of stmt.iterate(...params) as IterableIterator<Record<string, unknown>>) {
      const meta = rowToMeta(row)
      const sourceKeyLower = meta.sourceKey.toLowerCase()
      const sessionIdLower = meta.sessionId.toLowerCase()
      const metaHaystack = searchMetadata(meta)
      const same = !options?.latest && target.length > 0 && isSameWorkspaceCwd(meta.cwd, target)

      let idBonus = 0
      const metaMatched = new Set<string>()
      for (const t of terms) {
        if (t === sourceKeyLower || t === sessionIdLower) {
          idBonus = Math.max(idBonus, 100)
          metaMatched.add(t)
        } else if (t.length >= 4 && (sourceKeyLower.startsWith(t) || sessionIdLower.startsWith(t))) {
          idBonus = Math.max(idBonus, 60)
          metaMatched.add(t)
        } else if (t.length >= 6 && sessionIdLower.includes(t)) {
          idBonus = Math.max(idBonus, 40)
          metaMatched.add(t)
        } else if (metaHaystack.includes(t)) {
          metaMatched.add(t)
        }
      }

      if (idBonus >= 60 && terms.length === 1) {
        const score = idBonus + 30 + 23 + metaMatched.size * 4 + (same ? 12 : 0)
        ranked.push({ hit: { ...meta, snippet: meta.title }, score })
        if (options?.latest && ranked.length >= end) break
        continue
      }

      let turns: DialogueTurn[]
      try {
        turns = decompressJson<DialogueTurn[]>(row.turns_zstd as Uint8Array)
      } catch {
        continue
      }

      const matchedSet = new Set<string>(metaMatched)
      const best = findBestMatchingTurn(turns, terms, pairs, matchedSet)
      const matchedCount = matchedSet.size
      const allTermsMatched = matchedCount === terms.length

      let keep = false
      if (idBonus > 0 || allTermsMatched || best.phraseCov > 0) {
        keep = true
      } else if (terms.length >= 2 && matchedCount >= 2) {
        keep = true
      } else if (terms.length >= 2 && matchedCount === 1) {
        const onlyTerm = [...matchedSet][0]!
        if (onlyTerm.length >= 2) keep = true
      }
      if (!keep) continue

      let score = idBonus
      if (allTermsMatched) score += 30
      score += 20 * (matchedCount / terms.length) + Math.min(matchedCount, 5) * 3
      score += metaMatched.size * 4
      if (best.matchedTerms.length > 1) score += best.matchedTerms.length * 3
      score += 15 * best.phraseCov
      if (same) score += 12

      const snippet = best.text
        ? extractMatchSnippet(best.text, best.matchedTerms.length > 0 ? best.matchedTerms : pairs, 180)
        : meta.title
      ranked.push({
        hit: {
          ...meta,
          snippet: attributedText(turns[best.turnIndex ?? -1], snippet || meta.title),
          ...(best.turnIndex !== undefined ? { matchedTurn: best.turnIndex } : {}),
        },
        score,
      })
      if (options?.latest && ranked.length >= end) break // SQL is already ordered by time.
    }

    if (!options?.latest) ranked.sort((a, b) => b.score - a.score || b.hit.updatedAt - a.hit.updatedAt)
    return ranked.slice(offset, end).map(item => item.hit)
  }

  markReviewed(
    sourceKeys: readonly string[], timestamp = Date.now(), pickUsers: readonly number[] = [],
    throughTurns?: number, reviewLimits?: ReadonlyMap<string, number>,
  ): number {
    if (pickUsers.length && sourceKeys.length !== 1) throw new Error('挑选原话时请指定一个完整 sourceKey。')
    if (throughTurns !== undefined && sourceKeys.length !== 1) throw new Error('throughTurns 需要一个完整 sourceKey。')
    if (sourceKeys.length === 0) return 0
    return this.writeTransaction(() => {
      const current = this.db.prepare('SELECT turn_count, reviewed_turns FROM dialogues WHERE source_key = ?')
      const update = this.db.prepare('UPDATE dialogues SET reviewed_turns = ?, reviewed_at = ? WHERE source_key = ?')
      let count = 0
      for (const key of sourceKeys) {
        const limit = reviewLimits?.get(key)
        if (reviewLimits && limit === undefined) throw new Error(`不在本轮维护范围：${key}`)
        const row = current.get(key)
        if (!row) {
          if (throughTurns !== undefined || reviewLimits || pickUsers.length) throw new Error(`找不到对话：${key}`)
          continue
        }
        const total = Number(row.turn_count)
        const through = throughTurns !== undefined ? throughTurns : limit ?? total
        if (!Number.isSafeInteger(through) || through < 0 || through > total || (limit !== undefined && through > limit)) {
          throw new Error(`throughTurns 超出有效范围 0..${Math.min(total, limit ?? total)}：${key}`)
        }
        if (through < Number(row.reviewed_turns)) continue // A newer acknowledgement already won.
        count += Number(update.run(through, through === total ? timestamp : null, key).changes)
      }
      if (pickUsers.length) {
        const key = sourceKeys[0]!
        const doc = this.getDialogue(key)
        if (!doc) throw new Error(`找不到对话：${key}`)
        const through = throughTurns ?? reviewLimits?.get(key) ?? doc.turnCount
        // Use the visible 【用户 · N】 labels, not raw turn offsets or assistant numbers.
        const users = doc.turns.flatMap((turn, i) => turn.role === 'user' ? [i] : [])
        const insert = this.db.prepare('INSERT OR IGNORE INTO supervisor_picks(source_key, turn_offset, work_zstd) VALUES (?, ?, ?)')
        for (const n of pickUsers) {
          const offset = users[n - 1]
          if (!Number.isSafeInteger(n) || offset === undefined) throw new Error(`无效的用户发言编号：${n}`)
          if (offset >= through) throw new Error(`用户 · ${n} 超出 throughTurns 已阅范围。`)
          if (doc.turns[offset]!.adoption) throw new Error(`用户 · ${n} 来自 Tab，改动请从 observations 研究。`)
          const origin = doc.turns[offset]!.origin
          if (origin && origin !== 'manual') throw new Error(`用户 · ${n} 为自动化输入或来源未核实，不能作为真人原话挑选。`)
          const quoted = doc.turns[offset]!.quoted
          if (quoted && quoted.ratio >= 0.75) {
            throw new Error(`用户 · ${n} 主体为转贴内容（${quoteLabel(quoted)}），请勿当作真人原话挑选。`)
          }
          // Freeze only the immediately adjacent visible drafts inside the reviewed prefix.
          const prev = doc.turns[offset - 1], next = offset + 1 < through ? doc.turns[offset + 1] : undefined
          const before = prev?.role === 'assistant' ? prev.text.slice(-1500) : undefined
          const after = next?.role === 'assistant' ? next.text.slice(-1500) : undefined
          insert.run(key, offset, before || after ? compressJson({ before, after }) : null)
        }
      }
      return count
    })
  }

  deleteDialogue(sourceKey: string): boolean {
    if (this.hasTable('assistant_line_hashes')) {
      this.db.prepare('DELETE FROM assistant_line_hashes WHERE source_key = ?').run(sourceKey)
    }
    if (this.hasTable('dialogue_links')) {
      this.db.prepare('DELETE FROM dialogue_links WHERE from_key = ? OR to_key = ?').run(sourceKey, sourceKey)
    }
    const res = this.db.prepare('DELETE FROM dialogues WHERE source_key = ?').run(sourceKey)
    return Number(res.changes ?? 0) > 0
  }

  /** Reset all stored dialogues and observer cases to unreviewed for a clean-slate memory rebuild. */
  resetAllReviewed(): { dialoguesReset: number; observationsReset: number } {
    this.db.exec('BEGIN')
    try {
      const d = this.db.prepare(`UPDATE dialogues SET reviewed_at = NULL, reviewed_turns = 0
        WHERE harness <> ? AND (reviewed_at IS NOT NULL OR reviewed_turns > 0)`).run(SUPERVISOR_HARNESS)
      const o = this.db.prepare('UPDATE observer_cases SET reviewed_at = NULL WHERE reviewed_at IS NOT NULL').run()
      // Memory picks will be selected anew. Supervisor inputs bypass that pass, so requeue them here.
      this.db.prepare(`DELETE FROM supervisor_picks WHERE source_key NOT IN
        (SELECT source_key FROM dialogues WHERE harness = ?)`).run(SUPERVISOR_HARNESS)
      this.db.exec('UPDATE supervisor_picks SET reviewed_at = NULL')
      this.db.exec('DELETE FROM research_changes')
      this.queueResearchBacklog()
      for (const key of [
        'memory_initialized', 'last_auto_maintain_at', 'last_auto_study_at', 'research_recent_topics', 'research_last_study',
        'supervisor_seen_at', 'maintainer_session_id', 'maintainer_session_id:memory', 'maintainer_session_id:supervisor',
      ]) {
        this.db.prepare('DELETE FROM kv WHERE key = ?').run(key)
      }
      this.db.exec('COMMIT')
      return {
        dialoguesReset: Number(d.changes ?? 0),
        observationsReset: Number(o.changes ?? 0),
      }
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  stats(): {
    dialogueCount: number
    nativeCount: number
    unreviewedCount: number
    totalCompressedBytes: number
    totalRawChars: number
    dbBytes: number
  } {
    const row = this.db.prepare(`
      SELECT
        COUNT(*) AS dialogue_count,
        COUNT(*) FILTER (WHERE harness = 'dsh') AS native_count,
        SUM(CASE WHEN ${this.unreadFilter} THEN 1 ELSE 0 END) AS unreviewed_count,
        COALESCE(SUM(compressed_bytes), 0) AS total_compressed,
        COALESCE(SUM(raw_chars), 0) AS total_raw
      FROM dialogues
    `).get() as Record<string, number | null>
    let dbBytes = 0
    try {
      dbBytes = fs.statSync(this.dbPath).size
    } catch {}
    return {
      dialogueCount: Number(row.dialogue_count ?? 0),
      nativeCount: Number(row.native_count ?? 0),
      unreviewedCount: Number(row.unreviewed_count ?? 0),
      totalCompressedBytes: Number(row.total_compressed ?? 0),
      totalRawChars: Number(row.total_raw ?? 0),
      dbBytes,
    }
  }

  // --- External source registry (populated by Maintenance Agent, never hardcoded by plugin) ---

  registerSource(input: {
    name: string
    scriptPath: string
    command?: string
    description?: string
    enabled?: boolean
  }): RegisteredSource {
    const now = Date.now()
    const enabled = input.enabled !== false ? 1 : 0
    this.db.prepare(`
      INSERT INTO sources(name, script_path, command, enabled, description, registered_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        script_path = excluded.script_path,
        command = excluded.command,
        enabled = excluded.enabled,
        description = COALESCE(excluded.description, sources.description)
    `).run(input.name, input.scriptPath, input.command ?? null, enabled, input.description ?? null, now)
    return this.listSources().find(s => s.name === input.name)!
  }

  setSourceEnabled(name: string, enabled: boolean): boolean {
    const res = this.db.prepare('UPDATE sources SET enabled = ? WHERE name = ?').run(enabled ? 1 : 0, name)
    return Number(res.changes ?? 0) > 0
  }

  removeSource(name: string): boolean {
    const res = this.db.prepare('DELETE FROM sources WHERE name = ?').run(name)
    return Number(res.changes ?? 0) > 0
  }

  recordSourceRun(name: string, error: string | null, durationMs?: number): void {
    this.db.prepare('UPDATE sources SET last_run_at = ?, last_duration_ms = ?, last_error = ? WHERE name = ?').run(
      Date.now(),
      durationMs ?? null,
      error,
      name,
    )
  }

  listSources(): RegisteredSource[] {
    if (!this.hasTable('sources')) return []
    const hasDialogues = this.hasTable('dialogues')
    const rows = this.db.prepare(hasDialogues
      ? `
      SELECT s.*,
             (SELECT COUNT(*) FROM dialogues d WHERE d.harness = s.name) AS session_count
      FROM sources s
      ORDER BY s.registered_at ASC
    `
      : `
      SELECT s.*,
             0 AS session_count
      FROM sources s
      ORDER BY s.registered_at ASC
    `).all() as Array<Record<string, unknown>>
    return rows.map(r => ({
      name: String(r.name),
      scriptPath: String(r.script_path),
      ...(typeof r.command === 'string' ? { command: r.command } : {}),
      enabled: Number(r.enabled) !== 0,
      ...(typeof r.description === 'string' ? { description: r.description } : {}),
      registeredAt: Number(r.registered_at),
      lastRunAt: r.last_run_at === null ? null : Number(r.last_run_at),
      ...(typeof r.last_duration_ms === 'number' ? { lastDurationMs: r.last_duration_ms } : {}),
      lastError: r.last_error === null ? null : String(r.last_error),
      sessionCount: Number(r.session_count ?? 0),
    }))
  }

  // --- Compressed memory snapshots for one-click rollback ---

  saveSnapshot(reason: string, files: SnapshotFiles, maxKeep = 50): SnapshotRecord {
    const names = Object.keys(files).sort()
    const blob = compressJson({ version: 2, files })
    const now = Date.now()
    const res = this.db.prepare(`
      INSERT INTO snapshots(reason, created_at, files_json, compressed_bytes, payload_zstd)
      VALUES (?, ?, ?, ?, ?)
    `).run(reason, now, JSON.stringify(names), blob.byteLength, blob)

    const id = Number(res.lastInsertRowid)
    this.db.prepare(`
      DELETE FROM snapshots WHERE id NOT IN (
        SELECT id FROM snapshots ORDER BY id DESC LIMIT ?
      )
    `).run(Math.max(1, maxKeep))

    return {
      id,
      reason,
      createdAt: now,
      files: names,
      compressedBytes: blob.byteLength,
    }
  }

  listSnapshots(limit = 20): SnapshotRecord[] {
    if (!this.hasTable('snapshots')) return []
    const rows = this.db.prepare(`
      SELECT id, reason, created_at, files_json, compressed_bytes
      FROM snapshots
      ORDER BY id DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(limit, 100))) as Array<Record<string, unknown>>
    return rows.map(r => ({
      id: Number(r.id),
      reason: String(r.reason),
      createdAt: Number(r.created_at),
      files: JSON.parse(String(r.files_json)) as string[],
      compressedBytes: Number(r.compressed_bytes),
    }))
  }

  loadSnapshot(id: number): { meta: SnapshotRecord; files: SnapshotFiles; complete: boolean } | undefined {
    if (!this.hasTable('snapshots')) return undefined
    const row = this.db.prepare(`
      SELECT id, reason, created_at, files_json, compressed_bytes, payload_zstd
      FROM snapshots WHERE id = ?
    `).get(id) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    const payload = decompressJson<(SnapshotFiles & { version?: never }) | { version: 2; files: SnapshotFiles }>(row.payload_zstd as Uint8Array)
    const complete = payload.version === 2
    const files = complete ? payload.files : payload
    const names = JSON.parse(String(row.files_json)) as string[]
    if (complete && JSON.stringify(Object.keys(files).sort()) !== JSON.stringify(names)) {
      throw new Error(`Snapshot #${id} has an incomplete manifest`)
    }
    return {
      complete,
      meta: {
        id: Number(row.id),
        reason: String(row.reason),
        createdAt: Number(row.created_at),
        files: names,
        compressedBytes: Number(row.compressed_bytes),
      },
      files,
    }
  }
}

function rowToMeta(r: Record<string, unknown>): StoredDialogueMeta {
  return {
    sourceKey: String(r.source_key),
    harness: String(r.harness),
    sessionId: String(r.session_id),
    title: String(r.title ?? ''),
    cwd: String(r.cwd ?? ''),
    rawPath: String(r.raw_path ?? ''),
    startedAt: Number(r.started_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
    ...decodeModels(r.models_json),
    turnCount: Number(r.turn_count ?? 0),
    rawChars: Number(r.raw_chars ?? 0),
    compressedBytes: Number(r.compressed_bytes ?? 0),
    watermark: String(r.watermark ?? ''),
    ingestedAt: Number(r.ingested_at ?? 0),
    reviewedAt: r.reviewed_at === null || r.reviewed_at === undefined ? null : Number(r.reviewed_at),
    reviewedTurns: Number(r.reviewed_turns),
  }
}

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, ch => `\\${ch}`)
}

function findBestMatchingTurn(
  turns: readonly DialogueTurn[],
  terms: readonly string[],
  pairs: readonly string[],
  matchedTermAccumulator?: Set<string>,
): { turnIndex?: number; text: string; matchedTerms: string[]; phraseCov: number } {
  let bestTurnIdx: number | undefined
  let bestScore = 0
  let bestText = ''
  let bestMatchedTerms: string[] = []
  let bestPhraseCov = 0

  for (let i = 0; i < turns.length; i++) {
    const text = turns[i]!.text
    const lower = text.toLowerCase()
    const turnTerms: string[] = []
    for (const term of terms) {
      if (lower.includes(term)) {
        turnTerms.push(term)
        matchedTermAccumulator?.add(term)
      }
    }
    const cov = pairs.length >= 2 ? phraseCoverage(lower, pairs) : 0
    if (turnTerms.length === 0 && cov === 0) continue
    const score = turnTerms.length * 10 + cov * 15
    if (score >= bestScore) {
      bestScore = score
      bestTurnIdx = i
      bestText = text
      bestMatchedTerms = turnTerms
      bestPhraseCov = cov
    }
  }

  return {
    ...(bestTurnIdx !== undefined ? { turnIndex: bestTurnIdx } : {}),
    text: bestText,
    matchedTerms: bestMatchedTerms,
    phraseCov: bestPhraseCov,
  }
}

function extractMatchSnippet(text: string, terms: readonly string[], maxChars = 160): string {
  const lower = text.toLowerCase()
  let bestIdx = -1
  let bestTerm = terms[0] ?? ''
  for (const term of terms) {
    const idx = lower.indexOf(term)
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx
      bestTerm = term
    }
  }
  if (bestIdx === -1) return ''
  const before = Math.floor(maxChars * 0.35)
  const after = Math.max(40, maxChars - before)
  const start = Math.max(0, bestIdx - before)
  const end = Math.min(text.length, bestIdx + bestTerm.length + after)
  const raw = text.slice(start, end).replace(/\s+/g, ' ').trim()
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${raw}${suffix}`
}

/** Single-file SQLite store with Node 24 native zstd per-row pure-dialogue compression. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { phraseCoverage, tokenizeQuery } from './recall-query.ts'
import type {
  DialogueTurn,
  PureDialogueDocument,
  RegisteredSource,
  SnapshotRecord,
  StoredDialogue,
  StoredDialogueMeta,
  TabAdoption,
} from '../contracts/types.ts'

export interface DialogueSearchHit extends StoredDialogueMeta {
  readonly snippet: string
  readonly matchedTurn?: number
}

/** A prediction made BEFORE input, not a new dialogue or an implicit user rating. */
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
  replySource?: 'manual' | TabAdoption
}

export function adoptionLabel(adoption: TabAdoption): string {
  return adoption === 'tab' ? 'Tab 原样采纳' : 'Tab 修改后发送'
}

function attributedText(turn: DialogueTurn | undefined, text: string): string {
  return turn?.adoption ? `[${adoptionLabel(turn.adoption)}] ${text}` : text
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
  readonly lastUserText: string
}

export interface UpsertDialogueInput {
  readonly doc: PureDialogueDocument
  readonly watermark: string
}

export function formatDialogueSlice(
  turns: readonly DialogueTurn[],
  options?: { offset?: number; tail?: number; maxChars?: number },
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
      const source = turn.adoption ? ` · ${adoptionLabel(turn.adoption)}` : ''
      numbered.push({ turnIdx: i, block: `【用户 · ${userIdx}${source}】\n${body}` })
    } else if (turn.role === 'supervisor') {
      numbered.push({ turnIdx: i, block: `【监督者代发】\n${body}` })
    } else {
      assistantIdx++
      numbered.push({ turnIdx: i, block: `【助手 · ${assistantIdx}】\n${body}` })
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

function formatLocalStamp(ms: number): string {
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
  private readonly db: DatabaseSync
  private closed = false

  constructor(dbPath: string, options?: { readOnly?: boolean }) {
    this.dbPath = dbPath
    this.readOnly = options?.readOnly === true
    if (this.readOnly) {
      this.db = new DatabaseSync(dbPath, { readOnly: true })
    } else {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true })
      this.db = new DatabaseSync(dbPath)
      this.initSchema()
    }
  }

  private hasTable(name: string): boolean {
    if (!this.readOnly) return true
    const row = this.db.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(name)
    return row !== undefined
  }

  private hasReviewCursor(): boolean {
    return this.db.prepare('PRAGMA table_info(dialogues)').all().some(r => r.name === 'reviewed_turns')
  }

  private get dialogueColumns(): string {
    // Read-only CLI/recall may open a pre-migration database. Do not select the blob for lists.
    const cursor = !this.readOnly || this.hasReviewCursor() ? 'reviewed_turns'
      : 'CASE WHEN reviewed_at IS NULL THEN 0 ELSE turn_count END AS reviewed_turns'
    return `source_key, harness, session_id, title, cwd, raw_path,
            started_at, updated_at, turn_count, raw_chars, compressed_bytes,
            watermark, ingested_at, reviewed_at, ${cursor}`
  }

  private get unreadFilter(): string {
    return !this.readOnly || this.hasReviewCursor() ? 'turn_count > reviewed_turns' : 'reviewed_at IS NULL'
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
        turns_zstd BLOB NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dialogues_updated ON dialogues(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_dialogues_harness ON dialogues(harness, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_dialogues_unreviewed ON dialogues(reviewed_at, updated_at DESC);

      CREATE TABLE IF NOT EXISTS sources (
        name TEXT PRIMARY KEY,
        script_path TEXT NOT NULL,
        command TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        description TEXT,
        registered_at INTEGER NOT NULL,
        last_run_at INTEGER,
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
        UNIQUE(source_key, turn_offset)
      );

      CREATE TABLE IF NOT EXISTS dsh_tab_adoptions (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        adoption TEXT NOT NULL,
        PRIMARY KEY(session_id, message_id)
      ) WITHOUT ROWID;
    `)

    if (!this.hasReviewCursor()) {
      this.writeTransaction(() => {
        // Another process may have finished the migration while this handle waited for the lock.
        if (!this.hasReviewCursor()) this.db.exec(`
          ALTER TABLE dialogues ADD COLUMN reviewed_turns INTEGER NOT NULL DEFAULT 0;
          UPDATE dialogues SET reviewed_turns = turn_count WHERE reviewed_at IS NOT NULL;
        `)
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

  /** Claim a whole sealed batch, also across multiple plugin processes sharing a space. */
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
    return rows.map(r => ({ ...decompressJson<ObserverCase>(r.payload_zstd as Uint8Array), id: Number(r.id) }))
  }

  markObserverCasesReviewed(ids: readonly number[]): void {
    if (!ids.length) return
    this.db.prepare(`UPDATE observer_cases SET reviewed_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`)
      .run(Date.now(), ...ids)
  }

  /** Only pointers cross the maintainer boundary. The supervisor reads the actual exchange. */
  pendingPicksCount(): number {
    if (!this.hasTable('supervisor_picks')) return 0
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM supervisor_picks WHERE reviewed_at IS NULL').get() as { n: number } | undefined
    return Number(row?.n ?? 0)
  }

  pendingPicks(limit = 24, exclude: readonly string[] = []): Array<{ id: number; sourceKey: string; offset: number }> {
    if (!this.hasTable('supervisor_picks')) return []
    const where = exclude.length ? ` AND source_key NOT IN (${exclude.map(() => '?').join(',')})` : ''
    return this.db.prepare(`SELECT id, source_key AS sourceKey, turn_offset AS offset
      FROM supervisor_picks WHERE reviewed_at IS NULL${where} ORDER BY id LIMIT ?`)
      .all(...exclude, Math.max(1, Math.min(100, Math.trunc(limit))))
      .map(row => ({ id: Number(row.id), sourceKey: String(row.sourceKey), offset: Number(row.offset) }))
  }

  acknowledgePicks(ids: readonly number[]): void {
    if (!ids.length) return
    this.db.prepare(`UPDATE supervisor_picks SET reviewed_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`)
      .run(Date.now(), ...ids)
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

  upsertDialogue({ doc, watermark }: UpsertDialogueInput): { changed: boolean; compressedBytes: number; rawChars: number } {
    if (this.getWatermark(doc.sourceKey) === watermark) {
      return { changed: false, compressedBytes: 0, rawChars: 0 }
    }
    const cleanedTurns = doc.turns
      .map(t => ({
        role: t.role,
        text: t.text.trim(),
        ...(t.adoption ? { adoption: t.adoption } : {}),
        ...(t.timestamp !== undefined ? { timestamp: t.timestamp } : {}),
      }))
      .filter(t => t.text.length > 0)
    const blob = compressJson(cleanedTurns)
    // Serialize reading the old prefix, pruning picks and updating the row with markReviewed.
    return this.writeTransaction(() => this.writeDialogue(doc, watermark, cleanedTurns, blob))
  }

  private writeDialogue(doc: PureDialogueDocument, watermark: string, cleanedTurns: readonly DialogueTurn[], blob: Buffer) {
    const existing = this.db.prepare(
      'SELECT turn_count, raw_chars, reviewed_turns, reviewed_at, turns_zstd FROM dialogues WHERE source_key = ?',
    ).get(doc.sourceKey) as
      | { turn_count: number; raw_chars: number; reviewed_turns: number; reviewed_at: number | null; turns_zstd: Uint8Array }
      | undefined
    const rawChars = cleanedTurns.map(t => t.text).join('\n').length
    const compressedBytes = blob.byteLength
    const now = Date.now()
    const title = (doc.title ?? deriveTitle(cleanedTurns)).slice(0, 200)
    const cwd = doc.cwd ?? ''
    const rawPath = doc.rawPath ?? ''
    const startedAt = doc.startedAt ?? doc.updatedAt

    let reviewedTurns = 0
    if (existing) {
      const sameSize = existing.turn_count === cleanedTurns.length && existing.raw_chars === rawChars
      const picks = this.db.prepare('SELECT id, turn_offset FROM supervisor_picks WHERE source_key = ?').all(doc.sourceKey)
      if (sameSize || existing.reviewed_turns || picks.length) {
        const before = decompressJson<DialogueTurn[]>(existing.turns_zstd)
        // Ignore timestamp drift, not changes to speaker, wording or Tab attribution.
        let prefix = 0
        while (prefix < before.length && prefix < cleanedTurns.length) {
          const a = before[prefix]!, b = cleanedTurns[prefix]!
          if (a.role !== b.role || a.text !== b.text || a.adoption !== b.adoption) break
          prefix++
        }
        if (sameSize && prefix === cleanedTurns.length) {
          this.updateWatermark(doc.sourceKey, watermark)
          return { changed: false, compressedBytes: 0, rawChars: 0 }
        }
        reviewedTurns = Math.min(existing.reviewed_turns, prefix)
        // An edit or truncation must not silently retarget a previously selected turn.
        for (const pick of picks) {
          const i = Number(pick.turn_offset)
          const turn = cleanedTurns[i]
          if (turn?.role !== 'user' || turn.adoption || turn.text !== before[i]?.text) {
            this.db.prepare('DELETE FROM supervisor_picks WHERE id = ?').run(pick.id!)
          }
        }
      }
    }

    this.db.prepare(`
      INSERT INTO dialogues (
        source_key, harness, session_id, title, cwd, raw_path,
        started_at, updated_at, turn_count, raw_chars, compressed_bytes,
        watermark, ingested_at, reviewed_at, reviewed_turns, turns_zstd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      blob,
    )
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

    const bySessionId = this.db.prepare(
      `${selectCols} WHERE session_id = ? ORDER BY updated_at DESC LIMIT 10`,
    ).all(needle) as Array<Record<string, unknown>>
    if (bySessionId.length > 0) return hydrate(bySessionId)

    if (needle.length >= 4) {
      const escaped = escapeSqlLike(needle.toLowerCase())
      const byPrefix = this.db.prepare(
        `${selectCols} WHERE LOWER(source_key) LIKE ? ESCAPE '\\' OR LOWER(session_id) LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 10`,
      ).all(`${escaped}%`, `${escaped}%`) as Array<Record<string, unknown>>
      if (byPrefix.length > 0) return hydrate(byPrefix)
    }

    if (needle.length >= 6) {
      const escaped = escapeSqlLike(needle.toLowerCase())
      const bySub = this.db.prepare(
        `${selectCols} WHERE LOWER(session_id) LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 10`,
      ).all(`%${escaped}%`) as Array<Record<string, unknown>>
      if (bySub.length > 0) return hydrate(bySub)
    }

    return { status: 'not_found' }
  }

  listDialogues(options?: {
    harness?: string
    onlyUnreviewed?: boolean
    sort?: 'recent' | 'longest'
    limit?: number
    offset?: number
  }): StoredDialogueMeta[] {
    if (!this.hasTable('dialogues')) return []
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (options?.harness) {
      clauses.push('harness = ?')
      params.push(options.harness)
    }
    if (options?.onlyUnreviewed) {
      clauses.push(this.unreadFilter)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const orderBy = options?.sort === 'longest'
      ? 'ORDER BY turn_count DESC, raw_chars DESC, updated_at DESC'
      : 'ORDER BY updated_at DESC'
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
  listRecentWindow(options?: {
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

    const stmt = this.db.prepare(`
      SELECT source_key, harness, title, cwd, updated_at, turn_count, turns_zstd
      FROM dialogues
      ORDER BY updated_at DESC
    `)

    const items: RecentDialogueWindowItem[] = []
    for (const row of stmt.iterate() as IterableIterator<Record<string, unknown>>) {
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
  searchDialogues(query: string, options?: { harness?: string; limit?: number; deepRecallCwd?: string }): DialogueSearchHit[] {
    if (!this.hasTable('dialogues')) return []
    const trimmed = query.trim()
    const target = options?.deepRecallCwd
    const limit = Math.max(1, Math.min(options?.limit ?? 20, 100))

    if (!trimmed) {
      if (target === undefined) {
        return this.listDialogues({
          ...(options?.harness !== undefined ? { harness: options.harness } : {}),
          limit,
        }).map(m => ({ ...m, snippet: m.title }))
      }
      const params: Array<string | number> = []
      const where = options?.harness ? 'WHERE harness = ?' : ''
      if (options?.harness) params.push(options.harness)
      const stmt = this.db.prepare(`
        SELECT ${this.dialogueColumns}
        FROM dialogues
        ${where}
        ORDER BY updated_at DESC
      `)
      const local: DialogueSearchHit[] = []
      const other: DialogueSearchHit[] = []
      for (const row of stmt.iterate(...params) as IterableIterator<Record<string, unknown>>) {
        const meta = rowToMeta(row)
        const same = target.length > 0 && isSameWorkspaceCwd(meta.cwd, target)
        if (same) {
          local.push({ ...meta, snippet: meta.title })
          if (local.length >= limit) break
        } else if (other.length < limit) {
          other.push({ ...meta, snippet: meta.title })
        }
      }
      return [...local, ...other].slice(0, limit)
    }

    const params: Array<string | number> = []
    const where = options?.harness ? 'WHERE harness = ?' : ''
    if (options?.harness) params.push(options.harness)

    const stmt = this.db.prepare(`
      SELECT ${this.dialogueColumns}, turns_zstd
      FROM dialogues
      ${where}
      ORDER BY updated_at DESC
    `)

    // Literal mode (`dialogues search`): require every whitespace-separated term, matching IDs + metadata + body.
    if (target === undefined) {
      const terms = trimmed.toLowerCase().split(/\s+/).filter(Boolean)
      if (terms.length === 0) return []
      const hits: DialogueSearchHit[] = []
      for (const row of stmt.iterate(...params) as IterableIterator<Record<string, unknown>>) {
        const sourceKey = String(row.source_key ?? '')
        const sessionId = String(row.session_id ?? '')
        const harness = String(row.harness ?? '')
        const title = String(row.title ?? '')
        const cwd = String(row.cwd ?? '')
        const metaHaystack = `${sourceKey}\n${sessionId}\n${harness}\n${title}\n${cwd}`.toLowerCase()
        if (terms.every(t => metaHaystack.includes(t))) {
          hits.push({ ...rowToMeta(row), snippet: title })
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
        const best = findBestMatchingTurn(turns, terms, [])
        const snippet = best.text ? extractMatchSnippet(best.text, best.matchedTerms.length > 0 ? best.matchedTerms : terms) : (extractMatchSnippet(joined, terms) || title)
        hits.push({
          ...rowToMeta(row),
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
      const sourceKey = String(row.source_key ?? '')
      const sessionId = String(row.session_id ?? '')
      const harness = String(row.harness ?? '')
      const title = String(row.title ?? '')
      const cwd = String(row.cwd ?? '')
      const sourceKeyLower = sourceKey.toLowerCase()
      const sessionIdLower = sessionId.toLowerCase()
      const metaHaystack = `${sourceKeyLower}\n${sessionIdLower}\n${harness.toLowerCase()}\n${title.toLowerCase()}\n${cwd.toLowerCase()}`
      const same = target.length > 0 && isSameWorkspaceCwd(cwd, target)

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
        ranked.push({ hit: { ...rowToMeta(row), snippet: title }, score })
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
        : title
      ranked.push({
        hit: {
          ...rowToMeta(row),
          snippet: attributedText(turns[best.turnIndex ?? -1], snippet || title),
          ...(best.turnIndex !== undefined ? { matchedTurn: best.turnIndex } : {}),
        },
        score,
      })
    }

    ranked.sort((a, b) => b.score - a.score || b.hit.updatedAt - a.hit.updatedAt)
    return ranked.slice(0, limit).map(item => item.hit)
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
        const insert = this.db.prepare('INSERT OR IGNORE INTO supervisor_picks(source_key, turn_offset) VALUES (?, ?)')
        for (const n of pickUsers) {
          const offset = users[n - 1]
          if (!Number.isSafeInteger(n) || offset === undefined) throw new Error(`无效的用户发言编号：${n}`)
          if (offset >= through) throw new Error(`用户 · ${n} 超出 throughTurns 已阅范围。`)
          if (doc.turns[offset]!.adoption) throw new Error(`用户 · ${n} 来自 Tab，改动请从 observations 研究。`)
          insert.run(key, offset)
        }
      }
      return count
    })
  }

  deleteDialogue(sourceKey: string): boolean {
    const res = this.db.prepare('DELETE FROM dialogues WHERE source_key = ?').run(sourceKey)
    return Number(res.changes ?? 0) > 0
  }

  /** Reset all stored dialogues and observer cases to unreviewed for a clean-slate memory rebuild. */
  resetAllReviewed(): { dialoguesReset: number; observationsReset: number } {
    this.db.exec('BEGIN')
    try {
      const d = this.db.prepare(`UPDATE dialogues SET reviewed_at = NULL, reviewed_turns = 0
        WHERE reviewed_at IS NOT NULL OR reviewed_turns > 0`).run()
      const o = this.db.prepare('UPDATE observer_cases SET reviewed_at = NULL WHERE reviewed_at IS NOT NULL').run()
      this.db.exec('DELETE FROM supervisor_picks')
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
    unreviewedCount: number
    totalCompressedBytes: number
    totalRawChars: number
    dbBytes: number
  } {
    const row = this.db.prepare(`
      SELECT
        COUNT(*) AS dialogue_count,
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

  recordSourceRun(name: string, error: string | null): void {
    this.db.prepare('UPDATE sources SET last_run_at = ?, last_error = ? WHERE name = ?').run(
      Date.now(),
      error,
      name,
    )
  }

  listSources(): RegisteredSource[] {
    if (!this.hasTable('sources')) return []
    const hasDialogues = this.hasTable('dialogues')
    const rows = this.db.prepare(hasDialogues
      ? `
      SELECT s.name, s.script_path, s.command, s.enabled, s.description,
             s.registered_at, s.last_run_at, s.last_error,
             (SELECT COUNT(*) FROM dialogues d WHERE d.harness = s.name) AS session_count
      FROM sources s
      ORDER BY s.registered_at ASC
    `
      : `
      SELECT s.name, s.script_path, s.command, s.enabled, s.description,
             s.registered_at, s.last_run_at, s.last_error,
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
      lastError: r.last_error === null ? null : String(r.last_error),
      sessionCount: Number(r.session_count ?? 0),
    }))
  }

  // --- Compressed space snapshots for one-click rollback ---

  saveSnapshot(reason: string, files: Record<string, string>, maxKeep = 50): SnapshotRecord {
    const names = Object.keys(files).sort()
    const blob = compressJson(files)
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

  loadSnapshot(id: number): { meta: SnapshotRecord; files: Record<string, string> } | undefined {
    if (!this.hasTable('snapshots')) return undefined
    const row = this.db.prepare(`
      SELECT id, reason, created_at, files_json, compressed_bytes, payload_zstd
      FROM snapshots WHERE id = ?
    `).get(id) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    const files = decompressJson<Record<string, string>>(row.payload_zstd as Uint8Array)
    return {
      meta: {
        id: Number(row.id),
        reason: String(row.reason),
        createdAt: Number(row.created_at),
        files: JSON.parse(String(row.files_json)) as string[],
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
    turnCount: Number(r.turn_count ?? 0),
    rawChars: Number(r.raw_chars ?? 0),
    compressedBytes: Number(r.compressed_bytes ?? 0),
    watermark: String(r.watermark ?? ''),
    ingestedAt: Number(r.ingested_at ?? 0),
    reviewedAt: r.reviewed_at === null || r.reviewed_at === undefined ? null : Number(r.reviewed_at),
    reviewedTurns: Number(r.reviewed_turns),
  }
}

function deriveTitle(turns: readonly DialogueTurn[]): string {
  const firstUser = turns.find(t => t.role === 'user')?.text ?? turns[0]?.text ?? ''
  const firstLine = firstUser.split(/\r?\n/).find(l => l.trim().length > 0)?.trim() ?? 'Untitled'
  return firstLine.slice(0, 80)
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

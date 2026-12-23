/** Single-file SQLite store with Node 24 native zstd per-row pure-dialogue compression. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import type {
  DialogueTurn,
  PureDialogueDocument,
  RegisteredSource,
  SnapshotRecord,
  StoredDialogue,
  StoredDialogueMeta,
} from '../contracts/types.ts'

export interface DialogueSearchHit extends StoredDialogueMeta {
  readonly snippet: string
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

export function formatPureDialogueText(doc: {
  title?: string
  harness?: string
  sessionId?: string
  cwd?: string
  turns: readonly DialogueTurn[]
}): string {
  const lines: string[] = []
  let userIdx = 0
  let assistantIdx = 0
  for (const turn of doc.turns) {
    const body = turn.text.trim()
    if (body.length === 0) continue
    if (turn.role === 'user') {
      userIdx++
      lines.push(`【用户 · ${userIdx}】\n${body}`)
    } else {
      assistantIdx++
      lines.push(`【助手 · ${assistantIdx}】\n${body}`)
    }
  }
  return lines.join('\n\n')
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
    if (turns[i]!.role !== 'user') continue
    const cleaned = turns[i]!.text.replace(/\s+/g, ' ').trim()
    if (cleaned.length === 0) continue
    const clipped = cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned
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
  private readonly db: DatabaseSync
  private closed = false

  constructor(dbPath: string) {
    this.dbPath = dbPath
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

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
    `)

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
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  getKv(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value
  }

  setKv(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO kv(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value)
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
    const row = this.db.prepare('SELECT watermark FROM dialogues WHERE source_key = ?').get(sourceKey) as
      | { watermark: string }
      | undefined
    return row?.watermark
  }

  upsertDialogue({ doc, watermark }: UpsertDialogueInput): { changed: boolean; compressedBytes: number; rawChars: number } {
    const cleanedTurns = doc.turns
      .map(t => ({
        role: t.role,
        text: t.text.trim(),
        ...(t.timestamp !== undefined ? { timestamp: t.timestamp } : {}),
      }))
      .filter(t => t.text.length > 0)

    const existingWatermark = this.getWatermark(doc.sourceKey)
    if (existingWatermark !== undefined && existingWatermark === watermark) {
      return { changed: false, compressedBytes: 0, rawChars: 0 }
    }

    const bodyText = cleanedTurns.map(t => t.text).join('\n')
    const rawChars = bodyText.length
    const blob = compressJson(cleanedTurns)
    const compressedBytes = blob.byteLength
    const now = Date.now()
    const title = (doc.title ?? deriveTitle(cleanedTurns)).slice(0, 200)
    const cwd = doc.cwd ?? ''
    const rawPath = doc.rawPath ?? ''
    const startedAt = doc.startedAt ?? doc.updatedAt

    this.db.prepare(`
      INSERT INTO dialogues (
        source_key, harness, session_id, title, cwd, raw_path,
        started_at, updated_at, turn_count, raw_chars, compressed_bytes,
        watermark, ingested_at, reviewed_at, turns_zstd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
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
        reviewed_at = NULL,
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
      blob,
    )
    return { changed: true, compressedBytes, rawChars }
  }

  getDialogue(sourceKey: string): StoredDialogue | undefined {
    const row = this.db.prepare(`
      SELECT source_key, harness, session_id, title, cwd, raw_path,
             started_at, updated_at, turn_count, raw_chars, compressed_bytes,
             watermark, ingested_at, reviewed_at, turns_zstd
      FROM dialogues WHERE source_key = ?
    `).get(sourceKey) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    const turns = decompressJson<DialogueTurn[]>(row.turns_zstd as Uint8Array)
    return {
      ...rowToMeta(row),
      turns,
    }
  }

  listDialogues(options?: {
    harness?: string
    onlyUnreviewed?: boolean
    sort?: 'recent' | 'longest'
    limit?: number
    offset?: number
  }): StoredDialogueMeta[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (options?.harness) {
      clauses.push('harness = ?')
      params.push(options.harness)
    }
    if (options?.onlyUnreviewed) {
      clauses.push('reviewed_at IS NULL')
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const orderBy = options?.sort === 'longest'
      ? 'ORDER BY turn_count DESC, raw_chars DESC, updated_at DESC'
      : 'ORDER BY updated_at DESC'
    const limit = Math.max(1, Math.min(options?.limit ?? 50, 500))
    const offset = Math.max(0, options?.offset ?? 0)
    params.push(limit, offset)
    const rows = this.db.prepare(`
      SELECT source_key, harness, session_id, title, cwd, raw_path,
             started_at, updated_at, turn_count, raw_chars, compressed_bytes,
             watermark, ingested_at, reviewed_at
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
   * Keeps SQLite ~8x smaller while matching arbitrary CJK/ASCII substrings accurately.
   */
  searchDialogues(query: string, options?: { harness?: string; limit?: number }): DialogueSearchHit[] {
    const trimmed = query.trim()
    if (trimmed.length === 0) {
      return this.listDialogues({
        ...(options?.harness !== undefined ? { harness: options.harness } : {}),
        limit: options?.limit ?? 20,
      }).map(m => ({ ...m, snippet: m.title }))
    }
    const limit = Math.max(1, Math.min(options?.limit ?? 20, 100))
    const terms = trimmed.toLowerCase().split(/\s+/).filter(Boolean)
    const params: Array<string | number> = []
    const where = options?.harness ? 'WHERE harness = ?' : ''
    if (options?.harness) params.push(options.harness)

    const stmt = this.db.prepare(`
      SELECT source_key, harness, session_id, title, cwd, raw_path,
             started_at, updated_at, turn_count, raw_chars, compressed_bytes,
             watermark, ingested_at, reviewed_at, turns_zstd
      FROM dialogues
      ${where}
      ORDER BY updated_at DESC
    `)

    const hits: DialogueSearchHit[] = []
    for (const row of stmt.iterate(...params) as IterableIterator<Record<string, unknown>>) {
      const title = String(row.title ?? '')
      const cwd = String(row.cwd ?? '')
      const metaHaystack = `${title}\n${cwd}`.toLowerCase()
      const metaMatchesAll = terms.every(t => metaHaystack.includes(t))

      let snippet = ''
      let matched = metaMatchesAll
      if (!matched) {
        let turns: DialogueTurn[]
        try {
          turns = decompressJson<DialogueTurn[]>(row.turns_zstd as Uint8Array)
        } catch {
          continue
        }
        const joined = turns.map(t => t.text).join('\n')
        const fullLower = `${metaHaystack}\n${joined.toLowerCase()}`
        if (terms.every(t => fullLower.includes(t))) {
          matched = true
          snippet = extractMatchSnippet(joined, terms) || title
        }
      } else {
        snippet = title
      }

      if (matched) {
        hits.push({
          ...rowToMeta(row),
          snippet,
        })
        if (hits.length >= limit) break
      }
    }
    return hits
  }

  markReviewed(sourceKeys: readonly string[], timestamp = Date.now()): number {
    if (sourceKeys.length === 0) return 0
    const stmt = this.db.prepare('UPDATE dialogues SET reviewed_at = ? WHERE source_key = ?')
    let count = 0
    this.db.exec('BEGIN')
    try {
      for (const key of sourceKeys) {
        const res = stmt.run(timestamp, key)
        count += Number(res.changes ?? 0)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return count
  }

  deleteDialogue(sourceKey: string): boolean {
    const res = this.db.prepare('DELETE FROM dialogues WHERE source_key = ?').run(sourceKey)
    return Number(res.changes ?? 0) > 0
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
        SUM(CASE WHEN reviewed_at IS NULL THEN 1 ELSE 0 END) AS unreviewed_count,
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
    const rows = this.db.prepare(`
      SELECT s.name, s.script_path, s.command, s.enabled, s.description,
             s.registered_at, s.last_run_at, s.last_error,
             (SELECT COUNT(*) FROM dialogues d WHERE d.harness = s.name) AS session_count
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
  }
}

function deriveTitle(turns: readonly DialogueTurn[]): string {
  const firstUser = turns.find(t => t.role === 'user')?.text ?? turns[0]?.text ?? ''
  const firstLine = firstUser.split(/\r?\n/).find(l => l.trim().length > 0)?.trim() ?? 'Untitled'
  return firstLine.slice(0, 80)
}

function extractMatchSnippet(text: string, terms: readonly string[]): string {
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
  const start = Math.max(0, bestIdx - 48)
  const end = Math.min(text.length, bestIdx + bestTerm.length + 72)
  const raw = text.slice(start, end).replace(/\s+/g, ' ').trim()
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${raw}${suffix}`
}

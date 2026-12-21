/** Single-file SQLite store with Node 24 native zstd per-row pure-dialogue compression. */
import fs from 'node:fs'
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

      CREATE VIRTUAL TABLE IF NOT EXISTS dialogues_fts USING fts5(
        source_key UNINDEXED,
        title,
        cwd,
        body,
        tokenize = 'unicode61'
      );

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

    this.db.exec('BEGIN')
    try {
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

      this.db.prepare('DELETE FROM dialogues_fts WHERE source_key = ?').run(doc.sourceKey)
      this.db.prepare('INSERT INTO dialogues_fts(source_key, title, cwd, body) VALUES (?, ?, ?, ?)').run(
        doc.sourceKey,
        title,
        cwd,
        buildSearchableText(bodyText),
      )
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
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
    const limit = Math.max(1, Math.min(options?.limit ?? 50, 500))
    const offset = Math.max(0, options?.offset ?? 0)
    params.push(limit, offset)
    const rows = this.db.prepare(`
      SELECT source_key, harness, session_id, title, cwd, raw_path,
             started_at, updated_at, turn_count, raw_chars, compressed_bytes,
             watermark, ingested_at, reviewed_at
      FROM dialogues
      ${where}
      ORDER BY updated_at DESC
      LIMIT ? OFFSET ?
    `).all(...params) as Array<Record<string, unknown>>
    return rows.map(rowToMeta)
  }

  searchDialogues(query: string, options?: { harness?: string; limit?: number }): DialogueSearchHit[] {
    const trimmed = query.trim()
    if (trimmed.length === 0) {
      return this.listDialogues({
        ...(options?.harness !== undefined ? { harness: options.harness } : {}),
        limit: options?.limit ?? 20,
      }).map(m => ({ ...m, snippet: m.title }))
    }
    const limit = Math.max(1, Math.min(options?.limit ?? 20, 100))
    const ftsQuery = toSafeFtsQuery(trimmed)
    const params: Array<string | number> = [ftsQuery]
    let harnessClause = ''
    if (options?.harness) {
      harnessClause = 'AND d.harness = ?'
      params.push(options.harness)
    }
    params.push(limit)

    try {
      const rows = this.db.prepare(`
        SELECT d.source_key, d.harness, d.session_id, d.title, d.cwd, d.raw_path,
               d.started_at, d.updated_at, d.turn_count, d.raw_chars, d.compressed_bytes,
               d.watermark, d.ingested_at, d.reviewed_at,
               snippet(dialogues_fts, 3, '[', ']', '…', 24) AS snippet
        FROM dialogues_fts
        JOIN dialogues d ON d.source_key = dialogues_fts.source_key
        WHERE dialogues_fts MATCH ? ${harnessClause}
        ORDER BY bm25(dialogues_fts), d.updated_at DESC
        LIMIT ?
      `).all(...params) as Array<Record<string, unknown>>
      if (rows.length > 0) {
        return rows.map(r => ({
          ...rowToMeta(r),
          snippet: String(r.snippet ?? ''),
        }))
      }
    } catch {
      // Fall back to LIKE below on unusual query syntax.
    }

    const likePattern = `%${trimmed}%`
    const fbParams: Array<string | number> = [likePattern, likePattern]
    let fbHarness = ''
    if (options?.harness) {
      fbHarness = 'AND harness = ?'
      fbParams.push(options.harness)
    }
    fbParams.push(limit)
    const rows = this.db.prepare(`
      SELECT source_key, harness, session_id, title, cwd, raw_path,
             started_at, updated_at, turn_count, raw_chars, compressed_bytes,
             watermark, ingested_at, reviewed_at
      FROM dialogues
      WHERE (title LIKE ? OR cwd LIKE ?) ${fbHarness}
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(...fbParams) as Array<Record<string, unknown>>
    return rows.map(r => {
      const meta = rowToMeta(r)
      return { ...meta, snippet: meta.title }
    })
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
    this.db.exec('BEGIN')
    try {
      const res = this.db.prepare('DELETE FROM dialogues WHERE source_key = ?').run(sourceKey)
      this.db.prepare('DELETE FROM dialogues_fts WHERE source_key = ?').run(sourceKey)
      this.db.exec('COMMIT')
      return Number(res.changes ?? 0) > 0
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

/** Add space-separated CJK bigrams so SQLite unicode61 FTS5 matches Chinese phrases cleanly. */
function buildSearchableText(text: string): string {
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g)
  if (!cjkRuns) return text
  const bigrams: string[] = []
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      bigrams.push(run.slice(i, i + 2))
    }
    if (bigrams.length > 8000) break
  }
  return bigrams.length > 0 ? `${text}\n${bigrams.join(' ')}` : text
}

function toSafeFtsQuery(input: string): string {
  const terms: string[] = []
  for (const raw of input.trim().split(/\s+/)) {
    if (!raw) continue
    if (/^[\u4e00-\u9fff]{3,}$/.test(raw)) {
      for (let i = 0; i < raw.length - 1; i++) {
        terms.push(`"${raw.slice(i, i + 2)}"`)
      }
    } else {
      const cleaned = raw.replace(/"/g, '')
      if (cleaned) terms.push(`"${cleaned}"`)
    }
  }
  return terms.join(' AND ')
}

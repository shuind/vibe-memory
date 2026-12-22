/**
 * Standalone read-only DSH v4 disk sync (`~/.dsh/sessions/** /session.v4.jsonl.zstd`).
 * Used when `vibe-memory dialogues sync` runs outside DSH (e.g. from Codex, Claude Code,
 * Antigravity, Pi, or plain terminal) without an in-process `ctx.sessionQuery`.
 */
import fs from 'node:fs'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { resolveDshHomeDir } from '../storage/shared-config.ts'
import type { MemorySqliteStore } from '../storage/sqlite-store.ts'
import { projectDshEventsToDialogue, type DshSyncResult } from './dsh-dialogue.ts'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** Decode a buffer containing one or more concatenated zstd frames (as written by DSH v4 logs). */
export function decompressConcatenatedZstd(buf: Buffer): Buffer {
  const chunks: Buffer[] = []
  let pos = 0
  while (pos < buf.length) {
    const start = buf.indexOf(ZSTD_MAGIC, pos)
    if (start === -1) break
    let searchFrom = start + 4
    let decoded: Buffer | undefined
    let nextPos = buf.length
    while (true) {
      const nextMagic = buf.indexOf(ZSTD_MAGIC, searchFrom)
      const end = nextMagic === -1 ? buf.length : nextMagic
      try {
        decoded = Buffer.from(zstdDecompressSync(buf.subarray(start, end)))
        nextPos = end
        break
      } catch (err) {
        if (nextMagic === -1) throw err
        searchFrom = nextMagic + 4
      }
    }
    if (decoded !== undefined) chunks.push(decoded)
    pos = nextPos
  }
  return Buffer.concat(chunks)
}

function readCachedDshTitle(dshHome: string, sessionId: string): string | undefined {
  const projPath = path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  if (!fs.existsSync(projPath)) return undefined
  try {
    const parsed = JSON.parse(fs.readFileSync(projPath, 'utf8')) as {
      record?: { rows?: { title?: { val?: unknown } } }
    }
    const val = parsed?.record?.rows?.title?.val
    if (typeof val === 'string' && val.trim().length > 0) return val.trim()
    if (val && typeof val === 'object' && typeof (val as { title?: unknown }).title === 'string') {
      const t = (val as { title: string }).title.trim()
      if (t.length > 0) return t
    }
  } catch {}
  return undefined
}

function collectDshSessionFiles(sessionsRoot: string): string[] {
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

export function syncDshSessionsFromDisk(
  store: MemorySqliteStore,
  options?: {
    dshHome?: string
    spaceCwdMatcher?: (cwd: string | undefined) => boolean
    signal?: AbortSignal
  },
): DshSyncResult {
  const dshHome = options?.dshHome ?? resolveDshHomeDir()
  const sessionsRoot = path.join(dshHome, 'sessions')
  const files = collectDshSessionFiles(sessionsRoot)

  let scanned = 0
  let ingested = 0
  let skipped = 0
  const errors: string[] = []

  for (const filePath of files) {
    if (options?.signal?.aborted) break
    let stat: fs.Stats
    try {
      stat = fs.statSync(filePath)
    } catch {
      skipped++
      continue
    }
    const dirId = path.basename(path.dirname(filePath))
    const quickKey = `dsh:${dirId}`
    const quickWatermark = `dsh2-disk:${stat.size}:${Math.trunc(stat.mtimeMs)}`
    if (store.isSessionExcluded(dirId) || store.getWatermark(quickKey) === quickWatermark) {
      skipped++
      continue
    }

    scanned++
    try {
      const raw = fs.readFileSync(filePath)
      const text = decompressConcatenatedZstd(raw).toString('utf8')
      const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0)
      if (lines.length === 0) {
        skipped++
        continue
      }
      const headerObj = JSON.parse(lines[0]!) as {
        id?: string
        createdAt?: number
        cwd?: string
        isSeeded?: boolean
        origin?: string
      }
      const sessionId = String(headerObj.id || dirId)
      if (headerObj.origin === 'subagent' || store.isSessionExcluded(sessionId)) {
        skipped++
        continue
      }
      if (options?.spaceCwdMatcher !== undefined && !options.spaceCwdMatcher(headerObj.cwd)) {
        skipped++
        continue
      }

      const sourceKey = `dsh:${sessionId}`
      if (store.getWatermark(sourceKey) === quickWatermark) {
        skipped++
        continue
      }

      const events: SessionEvent[] = []
      for (let i = 1; i < lines.length; i++) {
        try {
          events.push(JSON.parse(lines[i]!) as SessionEvent)
        } catch {}
      }

      const header: SessionHeader = {
        id: sessionId as SessionId,
        createdAt: typeof headerObj.createdAt === 'number' ? headerObj.createdAt : Math.trunc(stat.mtimeMs),
        ...(typeof headerObj.cwd === 'string' && headerObj.cwd.length > 0 ? { cwd: headerObj.cwd } : {}),
        isSeeded: Boolean(headerObj.isSeeded),
      } as SessionHeader

      const title = readCachedDshTitle(dshHome, sessionId)
      const doc = {
        ...projectDshEventsToDialogue(header, events, title),
        rawPath: filePath,
      }
      if (doc.turns.length === 0) {
        skipped++
        continue
      }
      const res = store.upsertDialogue({ doc, watermark: quickWatermark })
      if (res.changed) ingested++
      else skipped++
    } catch (err) {
      errors.push(`dsh:${dirId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { scanned, ingested, skipped, errors }
}

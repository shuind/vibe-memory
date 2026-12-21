/**
 * Generic external-source script runner.
 *
 * The plugin does NOT hardcode any external harness paths or parsers.
 * The Maintenance Agent discovers external harnesses on the machine, writes a small
 * extractor script into `.meta/sources/`, and registers it via `memory_register_source`.
 *
 * Script contract:
 * - Receives env vars:
 *   - DSH_MEMORY_SPACE_DIR: memory space root directory
 *   - DSH_MEMORY_SOURCE_NAME: registered harness/source name
 *   - DSH_MEMORY_WATERMARKS_FILE: path to a JSON file mapping `{ [sourceKey]: watermark }`
 * - Prints NDJSON (one JSON object per line) or a single JSON array to stdout:
 *   `{ sessionId, title?, cwd?, rawPath?, startedAt?, updatedAt, watermark?, turns: [{ role, text, timestamp? }] }`
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DialogueTurn, PureDialogueDocument, RegisteredSource } from '../contracts/types.ts'
import type { MemorySqliteStore } from '../storage/sqlite-store.ts'

export interface ScriptRunResult {
  readonly source: string
  readonly ingested: number
  readonly skipped: number
  readonly error?: string
}

interface RawExtractedRecord {
  sourceKey?: unknown
  sessionId?: unknown
  title?: unknown
  cwd?: unknown
  rawPath?: unknown
  startedAt?: unknown
  updatedAt?: unknown
  watermark?: unknown
  turns?: unknown
}

function resolveInvocation(source: RegisteredSource, spaceDir: string): { file: string; args: string[] } {
  const absScript = path.isAbsolute(source.scriptPath)
    ? source.scriptPath
    : path.resolve(spaceDir, source.scriptPath)

  if (source.command && source.command.trim().length > 0) {
    const parts = source.command.trim().split(/\s+/)
    const [file, ...rest] = parts
    return { file: file!, args: [...rest, absScript] }
  }

  const ext = path.extname(absScript).toLowerCase()
  if (ext === '.mjs' || ext === '.cjs' || ext === '.js') {
    return { file: process.execPath, args: [absScript] }
  }
  if (ext === '.py') {
    return { file: process.platform === 'win32' ? 'python' : 'python3', args: [absScript] }
  }
  if (ext === '.ps1') {
    return { file: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', absScript] }
  }
  if (ext === '.sh') {
    return { file: 'bash', args: [absScript] }
  }
  return { file: absScript, args: [] }
}

function parseExtractedOutput(stdout: string): RawExtractedRecord[] {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return []
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown
    if (!Array.isArray(parsed)) throw new Error('Extractor JSON output must be an array or NDJSON')
    return parsed as RawExtractedRecord[]
  }
  const records: RawExtractedRecord[] = []
  for (const line of trimmed.split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    records.push(JSON.parse(s) as RawExtractedRecord)
  }
  return records
}

function normalizeRecord(sourceName: string, raw: RawExtractedRecord): { doc: PureDialogueDocument; watermark: string } | null {
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim().length > 0
    ? raw.sessionId.trim()
    : ''
  if (!sessionId) return null

  const rawTurns = Array.isArray(raw.turns) ? raw.turns : []
  const turns: DialogueTurn[] = []
  for (const t of rawTurns) {
    if (!t || typeof t !== 'object') continue
    const item = t as { role?: unknown; text?: unknown; timestamp?: unknown }
    if (item.role !== 'user' && item.role !== 'assistant') continue
    if (typeof item.text !== 'string' || item.text.trim().length === 0) continue
    turns.push({
      role: item.role,
      text: item.text.trim(),
      ...(typeof item.timestamp === 'number' && Number.isFinite(item.timestamp) ? { timestamp: item.timestamp } : {}),
    })
  }
  if (turns.length === 0) return null

  const sourceKey = typeof raw.sourceKey === 'string' && raw.sourceKey.trim().length > 0
    ? raw.sourceKey.trim()
    : `${sourceName}:${sessionId}`
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
    ? raw.updatedAt
    : Date.now()
  const startedAt = typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt)
    ? raw.startedAt
    : updatedAt
  const watermark = typeof raw.watermark === 'string' && raw.watermark.trim().length > 0
    ? raw.watermark.trim()
    : `${updatedAt}:${turns.length}`

  return {
    doc: {
      sourceKey,
      harness: sourceName,
      sessionId,
      ...(typeof raw.title === 'string' && raw.title.trim().length > 0 ? { title: raw.title.trim() } : {}),
      ...(typeof raw.cwd === 'string' && raw.cwd.trim().length > 0 ? { cwd: raw.cwd.trim() } : {}),
      ...(typeof raw.rawPath === 'string' && raw.rawPath.trim().length > 0 ? { rawPath: raw.rawPath.trim() } : {}),
      startedAt,
      updatedAt,
      turns,
    },
    watermark,
  }
}

export async function runRegisteredSourceScript(
  source: RegisteredSource,
  spaceDir: string,
  store: MemorySqliteStore,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<ScriptRunResult> {
  const timeoutMs = options?.timeoutMs ?? 60_000
  const watermarks: Record<string, string> = {}
  for (const row of store.listDialogues({ harness: source.name, limit: 500 })) {
    watermarks[row.sourceKey] = row.watermark
  }

  const wmFile = path.join(os.tmpdir(), `dsh-mem-wm-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
  fs.writeFileSync(wmFile, JSON.stringify(watermarks), 'utf8')

  try {
    const { file, args } = resolveInvocation(source, spaceDir)
    const stdout = await execCaptureStdout(file, args, {
      cwd: spaceDir,
      env: {
        ...process.env,
        DSH_MEMORY_SPACE_DIR: spaceDir,
        DSH_MEMORY_SOURCE_NAME: source.name,
        DSH_MEMORY_WATERMARKS_FILE: wmFile,
      },
      timeoutMs,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    })

    const records = parseExtractedOutput(stdout)
    let ingested = 0
    let skipped = 0
    for (const raw of records) {
      const normalized = normalizeRecord(source.name, raw)
      if (!normalized) {
        skipped++
        continue
      }
      const res = store.upsertDialogue(normalized)
      if (res.changed) ingested++
      else skipped++
    }
    store.recordSourceRun(source.name, null)
    return { source: source.name, ingested, skipped }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    store.recordSourceRun(source.name, message)
    return { source: source.name, ingested: 0, skipped: 0, error: message }
  } finally {
    try { fs.rmSync(wmFile, { force: true }) } catch {}
  }
}

function execCaptureStdout(
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    const MAX_STDOUT = 32 * 1024 * 1024

    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`Source script timed out after ${options.timeoutMs}ms`))
    }, options.timeoutMs)

    const onAbort = () => {
      child.kill()
      reject(new Error('Source script aborted'))
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.byteLength
      if (outBytes > MAX_STDOUT) {
        child.kill()
        reject(new Error('Source script stdout exceeded 32 MiB limit'))
        return
      }
      outChunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (errChunks.length < 32) errChunks.push(chunk)
    })
    child.on('error', err => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.on('close', code => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim()
        reject(new Error(`Source script exited with code ${code}${stderr ? `: ${stderr.slice(0, 400)}` : ''}`))
        return
      }
      resolve(Buffer.concat(outChunks).toString('utf8'))
    })
  })
}

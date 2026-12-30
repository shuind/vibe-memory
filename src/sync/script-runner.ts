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
 *   `{ sessionId, title?, cwd?, rawPath?, startedAt?, updatedAt, watermark?, lastModel?, models?, turns: [{ role, text, timestamp?, model?, origin?, adoption?, quoted? }] }`
 *   Use role=supervisor for relays. For user turns: origin=manual|automated|unknown, adoption=tab|tab-edited.
 *   Models may be strings or `{ model, provider? }`. Emit `{ sessionId, watermark, skip: true }`
 *   to checkpoint an intentionally empty session. Only newline-terminated records survive interruption.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DialogueReference, DialogueTurn, RegisteredSource } from '../contracts/types.ts'
import { normalizeDialogueQuote } from '../storage/dialogue-provenance.ts'
import { normalizeDialogueModel, SUPERVISOR_HARNESS, type MemorySqliteStore, type UpsertDialogueInput } from '../storage/sqlite-store.ts'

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
  skip?: unknown
  lastModel?: unknown
  models?: unknown
  references?: unknown
  turns?: unknown
}

interface SourceSkip { sourceKey: string; watermark: string }

const MIB = 1024 * 1024
const MAX_RECORD_BYTES = 32 * MIB // One NDJSON line or one legacy JSON array.
const MAX_STDOUT_BYTES = 512 * MIB
const BATCH_SIZE = 64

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

function normalizeRecord(sourceName: string, value: unknown): UpsertDialogueInput | SourceSkip | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as RawExtractedRecord
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
  if (!sessionId || sessionId.includes('\0')) return null
  const canonicalKey = `${sourceName}:${sessionId}`
  const sourceKey = typeof raw.sourceKey === 'string' && raw.sourceKey.trim() ? raw.sourceKey.trim() : canonicalKey
  const watermark = typeof raw.watermark === 'string' ? raw.watermark.trim() : ''
  if (raw.skip === true) {
    // A skip is not a dialogue: never infer it from missing/invalid turns or accept arbitrary aliases.
    if (sourceKey !== canonicalKey || !watermark || watermark.includes('\0')) return null
    return { sourceKey, watermark }
  }
  // Preserve bare legacy aliases and custom suffixes, but never enter another harness's namespace.
  if (sourceKey.includes('\0') || (sourceKey.includes(':') && !sourceKey.startsWith(`${sourceName}:`))) return null

  const rawTurns = Array.isArray(raw.turns) ? raw.turns : []
  const turns: DialogueTurn[] = []
  for (const t of rawTurns) {
    if (!t || typeof t !== 'object') continue
    const item = t as Record<string, unknown>
    if (item.role !== 'user' && item.role !== 'assistant' && item.role !== 'supervisor') continue
    if (typeof item.text !== 'string' || item.text.trim().length === 0) continue
    const model = normalizeDialogueModel(item.model)
    const adoption = item.adoption === 'tab' || item.adoption === 'tab-edited' ? item.adoption : undefined
    const origin = item.origin === 'automated' ? 'automated'
      : adoption ? undefined : item.origin === 'manual' && item.adoption == null ? 'manual' : 'unknown'
    const quoted = item.role === 'user' ? normalizeDialogueQuote(item.quoted) : undefined
    turns.push({
      role: item.role,
      text: item.text.trim(),
      ...(item.role === 'user' && origin ? { origin } : {}),
      ...(item.role === 'user' && adoption && origin !== 'automated' ? { adoption } : {}),
      ...(quoted ? { quoted } : {}),
      ...(model ? { model } : {}),
      ...(typeof item.timestamp === 'number' && Number.isFinite(item.timestamp) ? { timestamp: item.timestamp } : {}),
    })
  }
  if (turns.length === 0) return null

  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
    ? raw.updatedAt
    : Date.now()
  const startedAt = typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt)
    ? raw.startedAt
    : updatedAt
  const lastModel = normalizeDialogueModel(raw.lastModel)
  const models = (Array.isArray(raw.models) ? raw.models : [raw.models])
    .map(normalizeDialogueModel).filter(model => model !== undefined)
  const references: DialogueReference[] = []
  if (Array.isArray(raw.references)) {
    const seenRefs = new Set<string>()
    for (const item of raw.references) {
      if (!item || typeof item !== 'object') continue
      const ref = item as { sourceKey?: unknown; title?: unknown; turn?: unknown }
      const refKey = typeof ref.sourceKey === 'string' ? ref.sourceKey.trim() : ''
      if (!refKey || refKey.includes('\0') || refKey === sourceKey) continue
      const refTurn = typeof ref.turn === 'number' && Number.isSafeInteger(ref.turn) && ref.turn >= 0 ? ref.turn : undefined
      const dedup = `${refKey}@${refTurn ?? -1}`
      if (seenRefs.has(dedup)) continue
      seenRefs.add(dedup)
      const refTitle = typeof ref.title === 'string' && ref.title.trim() ? ref.title.trim().slice(0, 160) : undefined
      references.push({
        sourceKey: refKey,
        ...(refTitle ? { title: refTitle } : {}),
        ...(refTurn !== undefined ? { turn: refTurn } : {}),
      })
    }
  }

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
      ...(lastModel ? { lastModel } : {}),
      ...(models.length ? { models } : {}),
      ...(references.length ? { references } : {}),
      turns,
    },
    watermark: watermark || `${updatedAt}:${turns.length}`,
  }
}

/** Hold at most one line (or a legacy array). Never parse a final fragment on failure. */
function outputReader(accept: (value: unknown, bytes: number) => void) {
  let format: 'array' | 'ndjson' | undefined
  let pending = ''
  let pendingBytes = 0
  let totalBytes = 0
  let line = 0
  let firstInvalid = 0

  function readLine() {
    line++
    const text = pending.trim()
    if (text) {
      let value: unknown
      try {
        value = JSON.parse(text)
      } catch {
        // Do not put a JSON.parse exception (which can quote private text) into the registry.
        firstInvalid ||= line
      }
      accept(value, pendingBytes)
    }
    pending = ''
    pendingBytes = 0
  }

  function write(chunk: string) {
    totalBytes += Buffer.byteLength(chunk)
    if (totalBytes > MAX_STDOUT_BYTES) throw new Error(`Source script stdout exceeded ${MAX_STDOUT_BYTES / MIB} MiB limit`)
    if (!format) {
      const first = chunk.trimStart()[0]
      if (first) format = first === '[' ? 'array' : 'ndjson'
    }
    if (format === 'array') {
      if (totalBytes > MAX_RECORD_BYTES) throw new Error(`Source script array exceeded ${MAX_RECORD_BYTES / MIB} MiB limit`)
      pending += chunk
      return
    }
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf('\n', start)
      const part = newline < 0 ? chunk.slice(start) : chunk.slice(start, newline)
      pendingBytes += Buffer.byteLength(part)
      if (pendingBytes > MAX_RECORD_BYTES) throw new Error(`Source script line ${line + 1} exceeded ${MAX_RECORD_BYTES / MIB} MiB limit`)
      pending += part
      if (newline < 0) break
      readLine()
      start = newline + 1
    }
  }

  function end() {
    if (format === 'array') {
      let array: unknown
      try { array = JSON.parse(pending.trim()) } catch {}
      if (!Array.isArray(array)) throw new Error('Invalid source script JSON array')
      for (const value of array) accept(value, 0)
    } else if (pending) {
      readLine()
    }
    if (firstInvalid) throw new Error(`Invalid source script NDJSON at line ${firstInvalid}`)
  }

  return { write, end }
}

export async function runRegisteredSourceScript(
  source: RegisteredSource,
  spaceDir: string,
  store: MemorySqliteStore,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<ScriptRunResult> {
  const { name } = source
  const started = performance.now()
  const docs: UpsertDialogueInput[] = []
  const skips: SourceSkip[] = []
  let batchBytes = 0
  let ingested = 0
  let skipped = 0
  function flush() {
    if (docs.length) {
      const batch = docs.splice(0)
      const changed = store.upsertDialogues(batch)
      ingested += changed
      skipped += batch.length - changed
    }
    if (skips.length) {
      const batch = skips.splice(0)
      store.saveSourceSkips(name, batch)
      skipped += batch.length
    }
    batchBytes = 0
  }

  const reader = outputReader((value, bytes) => {
    const record = normalizeRecord(name, value)
    if (!record) { skipped++; return }
    if ('doc' in record) docs.push(record)
    else skips.push(record)
    batchBytes += bytes
    if (docs.length + skips.length >= BATCH_SIZE || batchBytes >= MIB) flush()
  })

  let wmDir: string | undefined
  let error: string | undefined
  try {
    if (options?.signal?.aborted) throw new Error('Source script aborted')
    if (!name || name !== name.trim() || /[:\0]/.test(name) || name === 'dsh' || name === SUPERVISOR_HARNESS) {
      throw new Error('Invalid or reserved external source name')
    }
    const { file, args } = resolveInvocation(source, spaceDir)
    wmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-wm-'))
    const wmFile = path.join(wmDir, 'watermarks.json')
    fs.writeFileSync(wmFile, JSON.stringify(store.sourceWatermarks(name)), { mode: 0o600 })
    try {
      await streamStdout(file, args, {
        cwd: spaceDir,
        env: {
          ...process.env,
          DSH_MEMORY_SPACE_DIR: spaceDir,
          DSH_MEMORY_SOURCE_NAME: name,
          DSH_MEMORY_WATERMARKS_FILE: wmFile,
        },
        timeoutMs: options?.timeoutMs ?? 60_000,
        signal: options?.signal,
      }, reader.write)
      reader.end()
    } finally {
      // Even on timeout, abort or nonzero exit, checkpoint all complete lines already received.
      flush()
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err)
  } finally {
    if (wmDir) try { fs.rmSync(wmDir, { recursive: true, force: true }) } catch {}
  }
  store.recordSourceRun(name, error ?? null, Math.round(performance.now() - started))
  return { source: name, ingested, skipped, ...(error ? { error } : {}) }
}

function streamStdout(
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal: AbortSignal | undefined },
  write: (chunk: string) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      // Never persist stderr (scripts can include credentials or raw dialogue in diagnostics).
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    let stopped = false
    const onAbort = () => stop(new Error('Source script aborted'))
    const timer = setTimeout(() => {
      stop(new Error(`Source script timed out after ${options.timeoutMs}ms`))
    }, options.timeoutMs)
    function stop(error?: unknown) {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (error === undefined) { resolve(); return }
      child.stdout.destroy()
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      reject(error)
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', stop)
    child.stdout.on('error', stop)
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stopped) return
      try { write(chunk) } catch (err) { stop(err) }
    })
    child.on('close', (code, signal) => {
      if (signal) stop(new Error(`Source script terminated by ${signal}`))
      else if (code !== 0) stop(new Error(`Source script exited with code ${code}`))
      else stop()
    })
  })
}

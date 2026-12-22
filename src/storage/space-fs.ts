/** Multi-space filesystem manager with hard MEMORY.md budget, AGENTS.md guide, and LRU export cache. */
import fs from 'node:fs'
import path from 'node:path'
import type { MemorySettings, MemorySpaceConfig } from '../contracts/types.ts'
import { expandHome, resolveDefaultMemoriesRoot } from './shared-config.ts'
import { estimateTokens } from './tokens.ts'

export interface SpacePaths {
  readonly id: string
  readonly rootDir: string
  readonly memoryFile: string
  readonly agentsFile: string
  readonly libraryDir: string
  readonly archiveDir: string
  readonly metaDir: string
  readonly dbFile: string
  readonly sourcesDir: string
  readonly exportCacheDir: string
}

export class MemoryBudgetError extends Error {
  readonly currentTokens: number
  readonly limitTokens: number
  readonly bytes: number

  constructor(currentTokens: number, limitTokens: number, bytes: number) {
    super(
      `MEMORY.md exceeds budget: ${currentTokens} / ${limitTokens} tokens (${bytes} bytes). `
      + `Condense MEMORY.md or move detailed material into library/ before saving.`,
    )
    this.name = 'MemoryBudgetError'
    this.currentTokens = currentTokens
    this.limitTokens = limitTokens
    this.bytes = bytes
  }
}

export function resolveMemoriesRoot(settings: MemorySettings): string {
  if (settings.rootDir && settings.rootDir.trim().length > 0) {
    return path.resolve(expandHome(settings.rootDir.trim()))
  }
  return resolveDefaultMemoriesRoot()
}

export function resolveSpacePaths(settings: MemorySettings, space: MemorySpaceConfig): SpacePaths {
  const rootDir = space.path && space.path.trim().length > 0
    ? path.resolve(expandHome(space.path.trim()))
    : path.join(resolveMemoriesRoot(settings), space.id)
  const metaDir = path.join(rootDir, '.meta')
  return {
    id: space.id,
    rootDir,
    memoryFile: path.join(rootDir, 'MEMORY.md'),
    agentsFile: path.join(rootDir, 'AGENTS.md'),
    libraryDir: path.join(rootDir, 'library'),
    archiveDir: path.join(rootDir, 'archive'),
    metaDir,
    dbFile: path.join(metaDir, 'state.sqlite'),
    sourcesDir: path.join(metaDir, 'sources'),
    exportCacheDir: path.join(metaDir, 'export-cache'),
  }
}

export function ensureSpaceLayout(
  paths: SpacePaths,
  options?: { agentsGuide?: string; forceRefreshGuide?: boolean },
): void {
  fs.mkdirSync(paths.rootDir, { recursive: true })
  fs.mkdirSync(paths.libraryDir, { recursive: true })
  fs.mkdirSync(paths.archiveDir, { recursive: true })
  fs.mkdirSync(paths.metaDir, { recursive: true })
  fs.mkdirSync(paths.sourcesDir, { recursive: true })
  fs.mkdirSync(paths.exportCacheDir, { recursive: true })
  if (!fs.existsSync(paths.memoryFile)) {
    atomicWriteText(paths.memoryFile, '')
  }
  if (options?.agentsGuide !== undefined) {
    if (options.forceRefreshGuide === true || !fs.existsSync(paths.agentsFile)) {
      atomicWriteText(paths.agentsFile, options.agentsGuide)
    }
  }
}

export function atomicWriteText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  fs.writeFileSync(tmp, content, 'utf8')
  try {
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw err
  }
}

export function readMemoryText(paths: SpacePaths): string {
  if (!fs.existsSync(paths.memoryFile)) return ''
  return fs.readFileSync(paths.memoryFile, 'utf8')
}

export function writeMemoryTextEnforced(
  paths: SpacePaths,
  content: string,
  tokenLimit: number,
): { tokens: number; bytes: number } {
  const normalized = content.replace(/\r\n/g, '\n')
  const tokens = estimateTokens(normalized)
  const bytes = Buffer.byteLength(normalized, 'utf8')
  if (tokens > tokenLimit) {
    throw new MemoryBudgetError(tokens, tokenLimit, bytes)
  }
  ensureSpaceLayout(paths)
  atomicWriteText(paths.memoryFile, normalized)
  return { tokens, bytes }
}

/** Ensure a relative path resolves strictly inside the given root directory (no traversal). */
export function resolveSafeSpacePath(rootDir: string, relPath: string): string {
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const resolved = path.resolve(rootDir, cleaned)
  const normalizedRoot = path.resolve(rootDir)
  const rel = path.relative(normalizedRoot, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes memory space root: ${relPath}`)
  }
  return resolved
}

/** List relative POSIX file paths inside `library/` (sorted, bounded for concise recall() signposts). */
export function listLibraryFiles(paths: SpacePaths, maxItems = 60): string[] {
  const results: string[] = []
  const walk = (absDir: string, prefix: string): void => {
    if (!fs.existsSync(absDir) || results.length >= maxItems) return
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const abs = path.join(absDir, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(abs, rel)
      } else if (entry.isFile()) {
        results.push(rel)
        if (results.length >= maxItems) return
      }
    }
  }
  walk(paths.libraryDir, '')
  return results.sort()
}

/** Collect all user-facing memory files (MEMORY.md, AGENTS.md, library/**, archive/**) as relative POSIX paths. */
export function listSpaceContentFiles(paths: SpacePaths): string[] {
  const results: string[] = []
  if (fs.existsSync(paths.memoryFile)) results.push('MEMORY.md')
  if (fs.existsSync(paths.agentsFile)) results.push('AGENTS.md')
  const walk = (absDir: string, prefix: string): void => {
    if (!fs.existsSync(absDir)) return
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const abs = path.join(absDir, entry.name)
      const rel = `${prefix}/${entry.name}`
      if (entry.isDirectory()) walk(abs, rel)
      else if (entry.isFile()) results.push(rel)
    }
  }
  walk(paths.libraryDir, 'library')
  walk(paths.archiveDir, 'archive')
  return results.sort()
}

export function captureSpaceSnapshotFiles(paths: SpacePaths): Record<string, string> {
  const files: Record<string, string> = {}
  for (const rel of listSpaceContentFiles(paths)) {
    const abs = resolveSafeSpacePath(paths.rootDir, rel)
    try {
      const stat = fs.statSync(abs)
      if (stat.size <= 512 * 1024) {
        files[rel] = fs.readFileSync(abs, 'utf8')
      }
    } catch {}
  }
  return files
}

export function restoreSpaceSnapshotFiles(paths: SpacePaths, files: Record<string, string>): void {
  ensureSpaceLayout(paths)
  const existing = new Set(listSpaceContentFiles(paths))
  for (const rel of existing) {
    if (!(rel in files) && rel !== 'MEMORY.md' && rel !== 'AGENTS.md') {
      const abs = resolveSafeSpacePath(paths.rootDir, rel)
      try { fs.rmSync(abs, { force: true }) } catch {}
    }
  }
  for (const [rel, content] of Object.entries(files)) {
    if (rel !== 'MEMORY.md' && !rel.startsWith('library/') && !rel.startsWith('archive/')) continue
    const abs = resolveSafeSpacePath(paths.rootDir, rel)
    atomicWriteText(abs, content)
  }
  if (!('MEMORY.md' in files)) {
    atomicWriteText(paths.memoryFile, '')
  }
}

/** Write a clean pure-dialogue text file into .meta/export-cache/ and prune oldest files over budget. */
export function writeExportCacheFile(
  paths: SpacePaths,
  fileBaseName: string,
  content: string,
  maxCacheBytes: number,
): string {
  fs.mkdirSync(paths.exportCacheDir, { recursive: true })
  const safeBase = fileBaseName.replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]+/g, '-').slice(0, 80) || 'dialogue'
  const outPath = path.join(paths.exportCacheDir, `${safeBase}.txt`)
  atomicWriteText(outPath, content)
  pruneExportCache(paths.exportCacheDir, maxCacheBytes, outPath)
  return outPath
}

export function pruneExportCache(cacheDir: string, maxBytes: number, keepPath?: string): void {
  if (!fs.existsSync(cacheDir)) return
  const entries = fs.readdirSync(cacheDir, { withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => {
      const full = path.join(cacheDir, e.name)
      const stat = fs.statSync(full)
      return { full, size: stat.size, mtimeMs: stat.mtimeMs }
    })
    .sort((a, b) => a.mtimeMs - b.mtimeMs)

  let total = entries.reduce((sum, e) => sum + e.size, 0)
  for (const entry of entries) {
    if (total <= maxBytes) break
    if (keepPath !== undefined && path.resolve(entry.full) === path.resolve(keepPath)) continue
    try {
      fs.rmSync(entry.full, { force: true })
      total -= entry.size
    } catch {}
  }
}

/** Pick the memory space matching cwd by longest workspacePrefix, else defaultSpace. */
export function resolveSpaceForCwd(settings: MemorySettings, cwd?: string): MemorySpaceConfig {
  const normalizedCwd = cwd ? normalizePathForPrefix(cwd) : ''
  let best: { space: MemorySpaceConfig; len: number } | undefined
  if (normalizedCwd.length > 0) {
    for (const space of settings.spaces) {
      for (const prefix of space.workspacePrefixes) {
        const normPrefix = normalizePathForPrefix(expandHome(prefix))
        if (normPrefix.length === 0) continue
        if (normalizedCwd === normPrefix || normalizedCwd.startsWith(`${normPrefix}/`)) {
          if (best === undefined || normPrefix.length > best.len) {
            best = { space, len: normPrefix.length }
          }
        }
      }
    }
  }
  if (best !== undefined) return best.space
  return settings.spaces.find(s => s.id === settings.defaultSpace) ?? settings.spaces[0]!
}

function normalizePathForPrefix(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

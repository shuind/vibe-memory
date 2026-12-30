/** Multi-space filesystem manager with hard MEMORY.md budget, mergeable AGENTS.md guide, and LRU export cache. */
import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MemorySettings, MemorySpaceConfig, SnapshotFiles } from '../contracts/types.ts'
import { expandHome, resolveDefaultMemoriesRoot } from './shared-config.ts'
import { estimateTokens } from './tokens.ts'

export const AGENTS_MANAGED_START = '<!-- vibe-memory:managed:start -->'
export const AGENTS_MANAGED_END = '<!-- vibe-memory:managed:end -->'

const DEFAULT_CUSTOM_SECTION = [
  '## 补充约定',
  '',
].join('\n')

/** A fresh space starts empty: anything a bare model would already do is not worth writing down. */
export const DEFAULT_SUPERVISOR_BRIEF = ''

/** Two maintainers with separate working directories, guides, sessions and progress cursors. */
export type MaintainerRole = 'memory' | 'supervisor'
export const MAINTAINER_ROLES: readonly MaintainerRole[] = ['memory', 'supervisor']

export interface SpacePaths {
  readonly id: string
  readonly rootDir: string
  readonly memoryDir: string
  readonly memoryFile: string
  readonly supervisorDir: string
  readonly supervisorFile: string
  /** Parent of the two maintainer directories. It must never hold an AGENTS.md (parent guides are inherited). */
  readonly maintainerDir: string
  readonly memoryMaintainerDir: string
  readonly memoryAgentsFile: string
  readonly memoryAgentsUpstreamFile: string
  readonly supervisorMaintainerDir: string
  readonly supervisorAgentsFile: string
  readonly supervisorAgentsUpstreamFile: string
  /** Alias for `memoryAgentsFile`. */
  readonly agentsFile: string
  /** Alias for `memoryAgentsUpstreamFile`. */
  readonly agentsUpstreamFile: string
  readonly questionsFile: string
  /** Alias for `memoryDir` kept for recall/UI contract compatibility. */
  readonly libraryDir: string
  readonly archiveDir: string
  readonly metaDir: string
  readonly dbFile: string
  readonly sourcesDir: string
  readonly exportCacheDir: string
}

export type BriefTarget = 'memory' | 'supervisor'

export class MemoryBudgetError extends Error {
  readonly currentTokens: number
  readonly limitTokens: number
  readonly bytes: number

  constructor(currentTokens: number, limitTokens: number, bytes: number, label = 'MEMORY.md') {
    super(
      `${label} exceeds budget: ${currentTokens} / ${limitTokens} tokens (${bytes} bytes). `
      + `Condense ${label} or move detailed material into memory/ or supervisor/ files before saving.`,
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
  const memoryDir = path.join(rootDir, 'memory')
  const supervisorDir = path.join(rootDir, 'supervisor')
  const maintainerDir = path.join(rootDir, 'maintainer')
  const memoryMaintainerDir = path.join(maintainerDir, 'memory')
  const supervisorMaintainerDir = path.join(maintainerDir, 'supervisor')
  const metaDir = path.join(rootDir, '.meta')
  const memoryAgentsFile = path.join(memoryMaintainerDir, 'AGENTS.md')
  const memoryAgentsUpstreamFile = path.join(metaDir, 'AGENTS.memory.upstream.md')
  return {
    id: space.id,
    rootDir,
    memoryDir,
    memoryFile: path.join(memoryDir, 'MEMORY.md'),
    supervisorDir,
    supervisorFile: path.join(supervisorDir, 'SUPERVISOR.md'),
    maintainerDir,
    memoryMaintainerDir,
    memoryAgentsFile,
    memoryAgentsUpstreamFile,
    supervisorMaintainerDir,
    supervisorAgentsFile: path.join(supervisorMaintainerDir, 'AGENTS.md'),
    supervisorAgentsUpstreamFile: path.join(metaDir, 'AGENTS.supervisor.upstream.md'),
    agentsFile: memoryAgentsFile,
    agentsUpstreamFile: memoryAgentsUpstreamFile,
    questionsFile: path.join(supervisorMaintainerDir, 'QUESTIONS.md'),
    libraryDir: memoryDir,
    archiveDir: path.join(rootDir, 'archive'),
    metaDir,
    dbFile: path.join(metaDir, 'state.sqlite'),
    sourcesDir: path.join(metaDir, 'sources'),
    exportCacheDir: path.join(metaDir, 'export-cache'),
  }
}

export function maintainerLayout(paths: SpacePaths, role: MaintainerRole): {
  readonly dir: string
  readonly agentsFile: string
  readonly upstreamFile: string
  readonly relAgentsFile: string
} {
  return role === 'supervisor'
    ? { dir: paths.supervisorMaintainerDir, agentsFile: paths.supervisorAgentsFile, upstreamFile: paths.supervisorAgentsUpstreamFile, relAgentsFile: 'maintainer/supervisor/AGENTS.md' }
    : { dir: paths.memoryMaintainerDir, agentsFile: paths.memoryAgentsFile, upstreamFile: paths.memoryAgentsUpstreamFile, relAgentsFile: 'maintainer/memory/AGENTS.md' }
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex')
}

export function wrapManagedAgentsGuide(managedBody: string, tail = DEFAULT_CUSTOM_SECTION): string {
  const cleanBody = managedBody.replace(/\r\n/g, '\n').trim()
  const cleanTail = tail.replace(/\r\n/g, '\n').trimStart()
  return `${AGENTS_MANAGED_START}\n${cleanBody}\n${AGENTS_MANAGED_END}\n\n${cleanTail}${cleanTail.endsWith('\n') ? '' : '\n'}`
}

export interface AgentsGuideSyncStore {
  getKv(key: string): string | undefined
  setKv(key: string, value: string): void
  saveSnapshot?(reason: string, files: SnapshotFiles): unknown
}

export type AgentsGuideSyncOutcome =
  | 'created'
  | 'unchanged'
  | 'merged'
  | 'migrated'
  | 'refreshed'
  | 'staged-upstream'
  | 'skipped-older'

const guideKv = (role: MaintainerRole) => ({
  managedSha: `agents_managed_sha256:${role}`,
  upstreamSha: `agents_upstream_sha256:${role}`,
  managedVersion: `agents_managed_version:${role}`,
})

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

function parseSemver(raw: string | undefined): ParsedSemver | undefined {
  if (!raw) return undefined
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim())
  if (m === null) return undefined
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  }
}

/** Compare two semver strings (-1 if a < b, 0 if equal, 1 if a > b); returns undefined if either is invalid. */
export function compareSemver(a: string | undefined, b: string | undefined): number | undefined {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return undefined
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i++) {
    const x = pa.prerelease[i]
    const y = pb.prerelease[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) return Number(x) < Number(y) ? -1 : 1
    if (xNum) return -1
    if (yNum) return 1
    return x < y ? -1 : 1
  }
  return 0
}

let cachedPackageVersion: string | null | undefined

/** Read the current `@shuind/vibe-memory` package version once (works from both src/ and bundled lib/). */
export function readPackageVersion(): string | undefined {
  if (cachedPackageVersion !== undefined) return cachedPackageVersion ?? undefined
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 5; depth++) {
    const pkgPath = path.join(dir, 'package.json')
    if (fs.existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: unknown; version?: unknown }
        if (typeof parsed.version === 'string' && parseSemver(parsed.version) !== undefined) {
          if (parsed.name === '@shuind/vibe-memory' || depth >= 2) {
            cachedPackageVersion = parsed.version
            return cachedPackageVersion
          }
        }
      } catch {}
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  cachedPackageVersion = null
  return undefined
}

function encodeManagedSha(sha: string, version?: string): string {
  // Prefixing with `v2:` intentionally fails strict equality (`currentSha === savedManagedSha`)
  // in already-shipped v0.2.2/v0.2.3 binaries so they cannot silently overwrite a newer AGENTS.md.
  return `v2:${version ?? ''}:${sha}`
}

function parseSavedManagedSha(raw: string | undefined): { sha?: string; version?: string } {
  if (!raw) return {}
  if (raw.startsWith('v2:')) {
    const rest = raw.slice(3)
    const idx = rest.indexOf(':')
    if (idx !== -1) {
      const ver = rest.slice(0, idx).trim()
      const sha = rest.slice(idx + 1).trim()
      return {
        ...(sha ? { sha } : {}),
        ...(ver ? { version: ver } : {}),
      }
    }
  }
  return { sha: raw }
}

/**
 * Sync `<space>/AGENTS.md` with the latest plugin guide without ever losing user edits:
 * - Unmodified managed block + user edits outside markers -> deterministic instant merge (replaces only managed block).
 * - Legacy pre-marker `# Vibe Memory · ` file -> snapshots first, migrates cleanly into managed + custom layout.
 * - Inline edits inside the managed block (or custom markerless file) -> preserves user file and stages
 *   `.meta/AGENTS.upstream.md` so the Maintainer Agent can semantically fuse the upstream changes with user edits.
 * - Cross-harness version guard: an older plugin/CLI binary never downgrades a newer `AGENTS.md` unless `forceRefresh: true`,
 *   and `v2:` encoding prevents already-shipped v0.2.2/v0.2.3 binaries from blindly overwriting a newer `AGENTS.md`.
 */
export function syncAgentsGuideFile(
  paths: SpacePaths,
  store: AgentsGuideSyncStore,
  managedBody: string,
  options?: { forceRefresh?: boolean; packageVersion?: string; role?: MaintainerRole },
): AgentsGuideSyncOutcome {
  const { agentsFile, upstreamFile } = maintainerLayout(paths, options?.role ?? 'memory')
  const kv = guideKv(options?.role ?? 'memory')
  const cleanBody = managedBody.replace(/\r\n/g, '\n').trim()
  const nextSha = sha256Text(cleanBody)
  const incomingVersion = options?.packageVersion ?? readPackageVersion()
  const rawSavedSha = store.getKv(kv.managedSha)
  const parsedSaved = parseSavedManagedSha(rawSavedSha)
  const savedManagedSha = parsedSaved.sha
  const savedVersion = store.getKv(kv.managedVersion) ?? parsedSaved.version
  const persistManagedRecord = (): void => {
    const effectiveVersion = incomingVersion ?? savedVersion
    store.setKv(kv.managedSha, encodeManagedSha(nextSha, effectiveVersion))
    store.setKv(kv.upstreamSha, nextSha)
    if (incomingVersion && (options?.forceRefresh === true || !savedVersion || (compareSemver(incomingVersion, savedVersion) ?? 0) >= 0)) {
      store.setKv(kv.managedVersion, incomingVersion)
    }
  }

  fs.mkdirSync(path.dirname(agentsFile), { recursive: true })
  cleanupOrMigrateLegacyRootLayout(paths)

  if (!fs.existsSync(agentsFile)) {
    atomicWriteText(agentsFile, wrapManagedAgentsGuide(cleanBody))
    persistManagedRecord()
    try { fs.rmSync(upstreamFile, { force: true }) } catch {}
    return 'created'
  }

  // Prevent an older CLI/plugin version in another harness from downgrading a newer AGENTS.md.
  if (options?.forceRefresh !== true && incomingVersion && savedVersion) {
    const cmp = compareSemver(incomingVersion, savedVersion)
    if (cmp !== undefined && cmp < 0) {
      return 'skipped-older'
    }
  }

  const rawExisting = fs.readFileSync(agentsFile, 'utf8').replace(/\r\n/g, '\n')
  const startIdx = rawExisting.indexOf(AGENTS_MANAGED_START)
  const endIdx = startIdx !== -1 ? rawExisting.indexOf(AGENTS_MANAGED_END, startIdx + AGENTS_MANAGED_START.length) : -1

  if (startIdx !== -1 && endIdx !== -1) {
    const prefix = rawExisting.slice(0, startIdx)
    const currentManaged = rawExisting.slice(startIdx + AGENTS_MANAGED_START.length, endIdx).trim()
    const suffix = rawExisting.slice(endIdx + AGENTS_MANAGED_END.length)
    const currentSha = sha256Text(currentManaged)

    if (currentSha === nextSha) {
      persistManagedRecord()
      try { fs.rmSync(upstreamFile, { force: true }) } catch {}
      return 'unchanged'
    }

    if (options?.forceRefresh === true || (savedManagedSha !== undefined && currentSha === savedManagedSha)) {
      const rebuilt = `${prefix}${AGENTS_MANAGED_START}\n${cleanBody}\n${AGENTS_MANAGED_END}${suffix}`
      atomicWriteText(agentsFile, rebuilt.endsWith('\n') ? rebuilt : `${rebuilt}\n`)
      persistManagedRecord()
      try { fs.rmSync(upstreamFile, { force: true }) } catch {}
      return options?.forceRefresh === true ? 'refreshed' : 'merged'
    }

    // Inline user edits inside the managed block: never clobber — stage upstream guide for semantic merge.
    if (store.getKv(kv.upstreamSha) !== nextSha || !fs.existsSync(upstreamFile)) {
      atomicWriteText(upstreamFile, `${cleanBody}\n`)
      store.setKv(kv.upstreamSha, nextSha)
    }
    return 'staged-upstream'
  }

  // Markerless AGENTS.md: either legacy plugin v0.2.0/v0.2.1 template or completely hand-written.
  if (options?.forceRefresh === true) {
    store.saveSnapshot?.('before: refresh AGENTS.md', captureSpaceSnapshotFiles(paths))
    atomicWriteText(agentsFile, wrapManagedAgentsGuide(cleanBody))
    persistManagedRecord()
    try { fs.rmSync(upstreamFile, { force: true }) } catch {}
    return 'refreshed'
  }

  const looksLikeLegacyTemplate = savedManagedSha === undefined
    && rawExisting.startsWith('# Vibe Memory · ')
    && rawExisting.includes('## 工具与命令')
  if (looksLikeLegacyTemplate) {
    store.saveSnapshot?.('before: migrate legacy AGENTS.md to mergeable layout', captureSpaceSnapshotFiles(paths))
    atomicWriteText(agentsFile, wrapManagedAgentsGuide(cleanBody))
    persistManagedRecord()
    try { fs.rmSync(upstreamFile, { force: true }) } catch {}
    return 'migrated'
  }

  if (store.getKv(kv.upstreamSha) !== nextSha || !fs.existsSync(upstreamFile)) {
    atomicWriteText(upstreamFile, `${cleanBody}\n`)
    store.setKv(kv.upstreamSha, nextSha)
  }
  return 'staged-upstream'
}

function cleanupOrMigrateLegacyRootLayout(paths: SpacePaths): void {
  const migrateOrRemoveFile = (legacyFile: string, targetFile: string): void => {
    if (!fs.existsSync(legacyFile)) return
    try {
      const legacyText = fs.readFileSync(legacyFile, 'utf8')
      if (!fs.existsSync(targetFile) || (fs.readFileSync(targetFile, 'utf8').trim().length === 0 && legacyText.trim().length > 0)) {
        fs.mkdirSync(path.dirname(targetFile), { recursive: true })
        atomicWriteText(targetFile, legacyText)
      }
      fs.rmSync(legacyFile, { force: true })
    } catch {}
  }

  migrateOrRemoveFile(path.join(paths.rootDir, 'MEMORY.md'), paths.memoryFile)
  migrateOrRemoveFile(path.join(paths.rootDir, 'SUPERVISOR.md'), paths.supervisorFile)
  for (const legacyQuestions of [path.join(paths.rootDir, 'QUESTIONS.md'), path.join(paths.maintainerDir, 'QUESTIONS.md')]) {
    migrateOrRemoveFile(legacyQuestions, paths.questionsFile)
  }
  // A guide in the space root or in maintainer/ would be inherited by both maintainers (Codex and
  // Claude Code load parent AGENTS.md files). Park the old single-maintainer guide outside the tree.
  for (const legacyGuide of [
    path.join(paths.rootDir, 'MAINTAINER.md'),
    path.join(paths.rootDir, 'AGENTS.md'),
    path.join(paths.maintainerDir, 'AGENTS.md'),
  ]) {
    if (!fs.existsSync(legacyGuide)) continue
    try {
      atomicWriteText(path.join(paths.metaDir, 'AGENTS.legacy.md'), fs.readFileSync(legacyGuide, 'utf8'))
      fs.rmSync(legacyGuide, { force: true })
    } catch {}
  }
  for (const stale of ['MAINTAINER.upstream.md', 'AGENTS.upstream.md']) {
    try { fs.rmSync(path.join(paths.metaDir, stale), { force: true }) } catch {}
  }

  const legacyLibraryDir = path.join(paths.rootDir, 'library')
  if (fs.existsSync(legacyLibraryDir)) {
    try {
      for (const rel of walkLibraryFiles(legacyLibraryDir)) {
        const src = path.join(legacyLibraryDir, rel)
        const dst = path.join(paths.memoryDir, rel)
        if (!fs.existsSync(dst)) {
          fs.mkdirSync(path.dirname(dst), { recursive: true })
          fs.renameSync(src, dst)
        }
      }
      if (walkLibraryFiles(legacyLibraryDir).next().done === true) {
        fs.rmSync(legacyLibraryDir, { recursive: true, force: true })
      }
    } catch {}
  }
}

export interface MaintainerGuides {
  readonly memory: string
  readonly supervisor: string
}

export function ensureSpaceLayout(
  paths: SpacePaths,
  options?: { guides?: MaintainerGuides; forceRefreshGuide?: boolean; store?: AgentsGuideSyncStore },
): void {
  fs.mkdirSync(paths.rootDir, { recursive: true })
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  fs.mkdirSync(paths.supervisorDir, { recursive: true })
  fs.mkdirSync(paths.memoryMaintainerDir, { recursive: true })
  fs.mkdirSync(paths.supervisorMaintainerDir, { recursive: true })
  fs.mkdirSync(paths.archiveDir, { recursive: true })
  fs.mkdirSync(paths.metaDir, { recursive: true })
  fs.mkdirSync(paths.sourcesDir, { recursive: true })
  fs.mkdirSync(paths.exportCacheDir, { recursive: true })
  cleanupOrMigrateLegacyRootLayout(paths)
  if (!fs.existsSync(paths.memoryFile)) {
    atomicWriteText(paths.memoryFile, '')
  }
  if (!fs.existsSync(paths.supervisorFile)) {
    atomicWriteText(paths.supervisorFile, DEFAULT_SUPERVISOR_BRIEF)
  }
  const guides = options?.guides
  if (guides === undefined) return
  for (const role of MAINTAINER_ROLES) {
    const body = guides[role]
    if (options?.store !== undefined) {
      syncAgentsGuideFile(paths, options.store, body, {
        role,
        ...(options.forceRefreshGuide !== undefined ? { forceRefresh: options.forceRefreshGuide } : {}),
      })
    } else {
      const { agentsFile } = maintainerLayout(paths, role)
      if (options?.forceRefreshGuide === true || !fs.existsSync(agentsFile)) {
        atomicWriteText(agentsFile, wrapManagedAgentsGuide(body))
      }
    }
  }
}

export function atomicWriteText(filePath: string, content: string | Buffer): void {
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

export function briefFilePath(paths: SpacePaths, target: BriefTarget = 'memory'): string {
  return target === 'supervisor' ? paths.supervisorFile : paths.memoryFile
}

export function briefFileLabel(target: BriefTarget = 'memory'): 'MEMORY.md' | 'SUPERVISOR.md' {
  return target === 'supervisor' ? 'SUPERVISOR.md' : 'MEMORY.md'
}

export function readBriefText(paths: SpacePaths, target: BriefTarget = 'memory'): string {
  const file = briefFilePath(paths, target)
  if (!fs.existsSync(file)) return ''
  return fs.readFileSync(file, 'utf8')
}

export function readMemoryText(paths: SpacePaths): string {
  return readBriefText(paths, 'memory')
}

export function readSupervisorText(paths: SpacePaths): string {
  return readBriefText(paths, 'supervisor')
}

export function writeBriefTextEnforced(
  paths: SpacePaths,
  target: BriefTarget,
  content: string,
  tokenLimit: number,
): { tokens: number; bytes: number; path: string; label: 'MEMORY.md' | 'SUPERVISOR.md' } {
  const label = briefFileLabel(target)
  const file = briefFilePath(paths, target)
  const normalized = content.replace(/\r\n/g, '\n')
  const tokens = estimateTokens(normalized)
  const bytes = Buffer.byteLength(normalized, 'utf8')
  if (tokens > tokenLimit) {
    throw new MemoryBudgetError(tokens, tokenLimit, bytes, label)
  }
  ensureSpaceLayout(paths)
  atomicWriteText(file, normalized)
  return { tokens, bytes, path: file, label }
}

export function writeMemoryTextEnforced(
  paths: SpacePaths,
  content: string,
  tokenLimit: number,
): { tokens: number; bytes: number } {
  const { tokens, bytes } = writeBriefTextEnforced(paths, 'memory', content, tokenLimit)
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

/** Walk a changing memory/supervisor/archive dir without following links or indexing the directory's top-level brief file. */
export function* walkLibraryFiles(dir: string, prefix = '', skipRootNames?: ReadonlySet<string>): Generator<string> {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue
    if (!prefix && entry.isFile() && skipRootNames?.has(entry.name)) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) yield* walkLibraryFiles(path.join(dir, entry.name), rel)
    else if (entry.isFile()) yield rel
  }
}

const SKIP_MEMORY_ROOT = new Set(['MEMORY.md'])

/** Legacy path-only listing; workspace-aware recall uses the ranked catalog instead. */
export function listLibraryFiles(paths: SpacePaths, maxItems = 60): string[] {
  const results: string[] = []
  for (const rel of walkLibraryFiles(paths.memoryDir, '', SKIP_MEMORY_ROOT)) {
    if (results.length >= maxItems) break
    results.push(rel)
  }
  return results.sort()
}

const QUESTIONS_REL = 'maintainer/supervisor/QUESTIONS.md'
const isManagedGuide = (rel: string): boolean => /^maintainer\/(?:memory|supervisor)\/AGENTS\.md$/.test(rel)
const snapshotRoots = ['memory', 'supervisor', 'maintainer/memory', 'maintainer/supervisor', 'archive']

/** Collect all user-facing memory files (memory/**, supervisor/**, maintainer/{memory,supervisor}/**, archive/**). */
export function listSpaceContentFiles(paths: SpacePaths): string[] {
  const results: string[] = []
  const walk = (absDir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const abs = path.join(absDir, entry.name)
      const rel = `${prefix}/${entry.name}`
      if (entry.isDirectory()) walk(abs, rel)
      else if (entry.isFile()) results.push(rel)
    }
  }
  for (const root of snapshotRoots) {
    const dir = path.join(paths.rootDir, root)
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isDirectory()) throw new Error(`Invalid snapshot directory: ${dir}`)
    walk(dir, root)
  }
  return results.sort()
}

export function captureSpaceSnapshotFiles(paths: SpacePaths): SnapshotFiles {
  const files: SnapshotFiles = {}
  for (const rel of listSpaceContentFiles(paths)) {
    // A failed read must abort the backup, never turn into a deletion on rollback.
    const bytes = fs.readFileSync(resolveSafeSpacePath(paths.rootDir, rel))
    files[rel] = isUtf8(bytes) ? bytes.toString() : { base64: bytes.toString('base64') }
  }
  return files
}

function normalizeSnapshotRelPath(rawRel: string): string | undefined {
  if (rawRel === 'MEMORY.md') return 'memory/MEMORY.md'
  if (rawRel === 'SUPERVISOR.md') return 'supervisor/SUPERVISOR.md'
  if (rawRel === 'QUESTIONS.md' || rawRel === 'maintainer/QUESTIONS.md' || rawRel === QUESTIONS_REL) return QUESTIONS_REL
  if (rawRel.startsWith('library/')) rawRel = `memory/${rawRel.slice('library/'.length)}`
  if (snapshotRoots.some(root => rawRel.startsWith(`${root}/`))) return rawRel
  return undefined
}

export function restoreSpaceSnapshotFiles(paths: SpacePaths, files: SnapshotFiles, complete = false): void {
  const target = new Map<string, string | Buffer>()
  for (const [rawRel, content] of Object.entries(files)) {
    const mapped = normalizeSnapshotRelPath(rawRel)
    if (!mapped && !complete) continue
    if (!mapped || mapped.split('/').some(part => !part || part.startsWith('.') || /[\\:]/.test(part))) {
      throw new Error(`Invalid snapshot path: ${rawRel}`)
    }
    let dir = paths.rootDir
    for (const part of mapped.split('/')) {
      dir = path.join(dir, part)
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Snapshot path crosses a link: ${mapped}`)
    }
    target.set(mapped, typeof content === 'string' ? content : Buffer.from(content.base64, 'base64'))
  }
  ensureSpaceLayout(paths)
  // Legacy snapshots silently skipped large/unreadable files. Absence proves nothing.
  const existing = complete ? listSpaceContentFiles(paths) : []
  // Writing the old spelling can replace the existing file on a case-insensitive volume.
  const keep = new Set([...target.keys()].map(rel => rel.toLowerCase()))
  for (const [rel, content] of target) {
    atomicWriteText(resolveSafeSpacePath(paths.rootDir, rel), content)
  }
  for (const rel of existing) {
    if (!keep.has(rel.toLowerCase()) && rel !== 'memory/MEMORY.md' && rel !== 'supervisor/SUPERVISOR.md' && !isManagedGuide(rel)) {
      fs.rmSync(resolveSafeSpacePath(paths.rootDir, rel), { force: true })
    }
  }
}

/** Wipe all markdown memories in memory/, supervisor/, archive/, and QUESTIONS.md back to a clean slate for rebuilding. */
export function rebuildSpaceFiles(
  paths: SpacePaths,
  options?: { guides?: MaintainerGuides; store?: AgentsGuideSyncStore },
): void {
  for (const dir of [paths.memoryDir, paths.supervisorDir, paths.archiveDir]) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  for (const extra of [
    paths.questionsFile,
    path.join(paths.maintainerDir, 'QUESTIONS.md'),
    path.join(paths.maintainerDir, 'AGENTS.md'),
    path.join(paths.rootDir, 'QUESTIONS.md'),
    path.join(paths.rootDir, 'MEMORY.md'),
    path.join(paths.rootDir, 'SUPERVISOR.md'),
    path.join(paths.rootDir, 'AGENTS.md'),
    path.join(paths.rootDir, 'MAINTAINER.md'),
    path.join(paths.rootDir, 'library'),
  ]) {
    try { fs.rmSync(extra, { recursive: true, force: true }) } catch {}
  }
  ensureSpaceLayout(paths, {
    ...(options?.guides !== undefined ? { guides: options.guides } : {}),
    ...(options?.store !== undefined ? { store: options.store } : {}),
    forceRefreshGuide: true,
  })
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

/**
 * Progressive L0/L1 indexing, workspace-scoped project highlighting, and section-aware search
 * directly over `<root>/memory/` and `<root>/archive/` Markdown files (single source of truth,
 * zero sidecar summary files, zero vector DB).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expandHome } from './shared-config.ts'
import { phraseCoverage, tokenizeQuery, type RecallQuery } from './recall-query.ts'
import { walkLibraryFiles, type MemoryPaths } from './space-fs.ts'
import { formatLocalStamp, isBroadContainerDir, normalizeCwdKey } from './sqlite-store.ts'

export interface LibraryHeading {
  readonly level: 1 | 2 | 3
  readonly text: string
  readonly line: number
}

export interface LibraryEntrySummary {
  readonly path: string
  readonly sizeBytes: number
  readonly summary: string
  readonly matchedWorkspace: boolean
  readonly headings: string[]
}

export type MarkdownScope = 'memory' | 'supervisor' | 'archive'

export interface LibrarySearchHit {
  readonly scope: MarkdownScope
  readonly path: string
  readonly heading: string
  readonly startLine: number
  readonly endLine: number
  readonly snippet: string
  readonly matchedWorkspace: boolean
  readonly score: number
  readonly mtimeMs?: number
  readonly workspaces?: readonly string[]
  readonly staleUnreadCount?: number
}

interface ParsedFrontmatter {
  summary?: string
  workspaces: string[]
  bodyStartLine: number // 0-based line index where markdown body begins
}

interface MarkdownSection {
  readonly heading: string
  readonly startLine: number // 1-based inclusive
  readonly endLine: number // 1-based inclusive
  readonly text: string
}

interface ParsedLibraryFile {
  readonly scope: MarkdownScope
  readonly relPath: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  readonly summary: string
  readonly title: string
  readonly workspaces: readonly string[]
  readonly sourceRoots: readonly string[]
  readonly headings: readonly LibraryHeading[]
  readonly sections: readonly MarkdownSection[]
}

const GENERIC_DIR_SEGMENTS = new Set([
  'users', 'user', 'home', 'desktop', 'documents', 'downloads', 'projects', 'project',
  'work', 'workspace', 'workspaces', 'code', 'codes', 'dev', 'repo', 'repos',
  'src', 'app', 'apps', 'lib', 'cli', 'web', 'server', 'client', 'packages', 'pkg',
  'tmp', 'temp', 'var', 'opt', 'etc', 'root', 'program files', 'appdata',
])

function stripOuterQuotes(raw: string): string {
  const s = raw.trim()
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim()
  }
  return s
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim()
  if (!inner) return []
  const items: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (quote !== null) {
      if (ch === quote && inner[i - 1] !== '\\') {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ',') {
      const cleaned = stripOuterQuotes(current)
      if (cleaned) items.push(cleaned)
      current = ''
      continue
    }
    current += ch
  }
  const tail = stripOuterQuotes(current)
  if (tail) items.push(tail)
  return items
}

export function parseOptionalFrontmatter(lines: readonly string[]): ParsedFrontmatter {
  if (lines.length < 3 || lines[0]!.trim() !== '---') {
    return { workspaces: [], bodyStartLine: 0 }
  }
  let endIdx = -1
  const maxScan = Math.min(lines.length, 32)
  for (let i = 1; i < maxScan; i++) {
    if (lines[i]!.trim() === '---') {
      endIdx = i
      break
    }
  }
  if (endIdx === -1) {
    return { workspaces: [], bodyStartLine: 0 }
  }

  // Validate that the fenced lines actually look like YAML key/value or list items.
  for (let i = 1; i < endIdx; i++) {
    const line = lines[i]!.trim()
    if (!line || line.startsWith('#')) continue
    if (!/^[a-zA-Z0-9_-]+\s*:/.test(line) && !/^-\s+/.test(line)) {
      return { workspaces: [], bodyStartLine: 0 }
    }
  }

  let summary: string | undefined
  const workspaces: string[] = []
  let activeListKey: string | undefined

  for (let i = 1; i < endIdx; i++) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const listMatch = /^\s*-\s+(.+)$/.exec(raw)
    if (listMatch !== null && activeListKey === 'workspaces') {
      const val = stripOuterQuotes(listMatch[1]!)
      if (val) workspaces.push(val)
      continue
    }

    const kvMatch = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed)
    if (kvMatch === null) {
      activeListKey = undefined
      continue
    }
    const key = kvMatch[1]!.toLowerCase()
    const val = kvMatch[2]!.trim()
    activeListKey = undefined

    if (key === 'summary' || key === 'abstract' || key === 'description') {
      const cleaned = stripOuterQuotes(val)
      if (cleaned && summary === undefined) summary = cleaned
    } else if (key === 'workspaces' || key === 'workspace') {
      if (!val) {
        activeListKey = 'workspaces'
      } else if (val.startsWith('[') && val.endsWith(']')) {
        workspaces.push(...parseInlineArray(val))
      } else {
        const cleaned = stripOuterQuotes(val)
        if (cleaned) workspaces.push(cleaned)
      }
    }
  }

  return {
    ...(summary !== undefined ? { summary } : {}),
    workspaces,
    bodyStartLine: endIdx + 1,
  }
}

function cleanInlineMarkdown(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*>\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function clipText(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`
}

function extractFirstSentence(text: string, maxChars: number): string {
  const cleaned = cleanInlineMarkdown(text)
  if (cleaned.length <= maxChars) return cleaned
  const sentenceEnd = cleaned.search(/[。！？!?](?:\s|$)|(?:\.\s)/)
  if (sentenceEnd >= 12 && sentenceEnd + 1 <= maxChars) {
    return cleaned.slice(0, sentenceEnd + 1).trim()
  }
  return clipText(cleaned, maxChars)
}

function normalizeTokenForCompare(s: string): string {
  return s.toLowerCase().replace(/[\s_\-—–·|｜:：]+/g, '')
}

function deriveSummary(options: {
  relPath: string
  frontmatterSummary?: string
  title: string
  leadParagraph: string
  maxChars?: number
}): string {
  const maxChars = options.maxChars ?? 100
  if (options.frontmatterSummary && options.frontmatterSummary.trim().length > 0) {
    return clipText(options.frontmatterSummary, maxChars)
  }

  const stem = path.posix.basename(options.relPath, path.posix.extname(options.relPath))
  const normStem = normalizeTokenForCompare(stem)
  const cleanTitle = cleanInlineMarkdown(options.title)

  if (cleanTitle.length > 0) {
    // Check if H1 has a clear subtitle separator like `# 工程建模｜能讲到自己敢改`
    const sepMatch = /^(.+?)\s*(?:[｜|—–：:]|\s-\s)\s*(.+)$/.exec(cleanTitle)
    if (sepMatch !== null) {
      const left = sepMatch[1]!.trim()
      const right = sepMatch[2]!.trim()
      if (right.length > 0 && normalizeTokenForCompare(left) === normStem) {
        return clipText(right, maxChars)
      }
      return clipText(cleanTitle, maxChars)
    }

    // If H1 just repeats the filename stem (e.g. `# 判断的来路`), prefer the lead sentence instead.
    if (normalizeTokenForCompare(cleanTitle) !== normStem) {
      return clipText(cleanTitle, maxChars)
    }
  }

  if (options.leadParagraph.length > 0) {
    return extractFirstSentence(options.leadParagraph, maxChars)
  }

  return cleanTitle ? clipText(cleanTitle, maxChars) : ''
}

function parseMarkdownFile(
  absPath: string,
  relPath: string,
  scope: MarkdownScope,
  withSections: boolean,
): ParsedLibraryFile | undefined {
  let stat: fs.Stats
  try {
    stat = fs.statSync(absPath)
  } catch {
    return undefined
  }
  if (!stat.isFile() || stat.size > 512 * 1024) return undefined

  let raw: string
  try {
    raw = fs.readFileSync(absPath, 'utf8')
  } catch {
    return undefined
  }
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const fm = parseOptionalFrontmatter(lines)

  const headings: LibraryHeading[] = []
  const sections: MarkdownSection[] = []
  const sourceRoots: string[] = []

  let inFence = false
  let firstH1 = ''
  let leadParagraph = ''
  let currentHeading = ''
  let currentStartLine = fm.bodyStartLine + 1
  let currentLines: string[] = []

  const flushSection = (rawEndLine: number): void => {
    let trimmedEnd = currentLines.length
    while (trimmedEnd > 0 && currentLines[trimmedEnd - 1]!.trim().length === 0) {
      trimmedEnd--
    }
    const joined = currentLines.slice(0, trimmedEnd).join('\n').trim()
    // A heading followed immediately by a subheading is still searchable.
    if (joined.length === 0 && !currentHeading) return
    const trailingBlanks = currentLines.length - trimmedEnd
    const effectiveEndLine = Math.max(currentStartLine, rawEndLine - trailingBlanks)
    sections.push({
      heading: currentHeading || firstH1 || path.posix.basename(relPath),
      startLine: currentStartLine,
      endLine: effectiveEndLine,
      text: joined,
    })
  }

  for (let i = fm.bodyStartLine; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence
      if (withSections) currentLines.push(line)
      continue
    }

    if (!inFence) {
      const hMatch = /^(#{1,3})\s+(.+?)\s*#*$/.exec(trimmed)
      if (hMatch !== null) {
        const level = hMatch[1]!.length as 1 | 2 | 3
        const headingText = cleanInlineMarkdown(hMatch[2]!)
        const lineNum = i + 1
        if (headingText.length > 0) {
          headings.push({ level, text: headingText, line: lineNum })
          if (level === 1 && !firstH1) firstH1 = headingText
        }
        if (withSections) flushSection(i)
        currentHeading = headingText
        currentStartLine = lineNum
        currentLines = []
        continue
      }

      // Old project notes often explicitly name a checkout in prose. An arbitrary
      // path (dependency, link, example, etc.) is not a workspace declaration.
      if (!fm.workspaces.length && trimmed.includes('`')) {
        const match = /(?:源码|仓库|项目目录|工作目录|\brepo(?:sitory)?|\bworkspace)\s*(?:位于|在|[:：=])\s*`([^`]+)`/i.exec(trimmed)
        if (match) {
          const root = match[1]!.trim().replace(/\\/g, '/')
          if (/^Desktop\//i.test(root)) sourceRoots.push(`~/${root}`)
          else if (/^(?:~|[a-z]:)?\//i.test(root)) sourceRoots.push(root)
        }
      }
      if (!leadParagraph && trimmed.length > 0 && !/^<!--.*-->$/.test(trimmed) && !/^[-*_]{3,}$/.test(trimmed)) {
        const cleaned = cleanInlineMarkdown(trimmed)
        if (cleaned.length > 0) {
          leadParagraph = cleaned
        }
      }
    }

    if (withSections) currentLines.push(line)
  }

  if (withSections) flushSection(lines.length)

  const summary = deriveSummary({
    relPath,
    ...(fm.summary !== undefined ? { frontmatterSummary: fm.summary } : {}),
    title: firstH1,
    leadParagraph,
  })

  return {
    scope,
    relPath,
    sizeBytes: stat.size,
    mtimeMs: Math.round(stat.mtimeMs),
    summary,
    title: firstH1,
    workspaces: fm.workspaces,
    sourceRoots,
    headings,
    sections,
  }
}

function workspaceContext(cwd?: string) {
  const norm = normalizeCwdKey(cwd ?? '')
  if (isBroadContainerDir(norm)) return undefined

  // Strip the user's home/Desktop prefix so we never match `Users`, `<username>`, or `Desktop`.
  const home = normalizeCwdKey(os.homedir())
  const desktop = normalizeCwdKey(path.join(os.homedir(), 'Desktop'))
  let tail = norm
  if (tail.startsWith(`${desktop}/`)) {
    tail = tail.slice(desktop.length + 1)
  } else if (tail.startsWith(`${home}/`)) {
    tail = tail.slice(home.length + 1)
  } else {
    tail = tail.replace(/^[a-z]:\/+/i, '')
  }

  const segments = tail
    .split('/')
    .map(s => s.trim().toLowerCase())
    .filter(s => s.length > 0 && !GENERIC_DIR_SEGMENTS.has(s))
  return { norm, segments }
}

function hasCjk(text: string): boolean {
  return /[\u3400-\u9fff]/.test(text)
}

/**
 * Compute how strongly a library file matches the caller's workspace `cwd`:
 * - 0: no match
 * - 100+: explicit frontmatter `workspaces:` match
 * - 90: legacy source directory declaration
 * - 40-80: safe implicit match against non-broad `cwd` path segments (deepest segment preferred)
 */
export function scoreWorkspaceMatch(
  relPath: string,
  workspaces: readonly string[],
  cwd?: string,
): number {
  return workspaceScore(workspaceContext(cwd), { relPath, workspaces, sourceRoots: [] })
}

function workspaceScore(
  context: ReturnType<typeof workspaceContext>,
  { relPath, workspaces, sourceRoots }: Pick<ParsedLibraryFile, 'relPath' | 'workspaces' | 'sourceRoots'>,
): number {
  if (!context) return 0
  const { norm, segments } = context

  // A binding is directional: the checkout owns its descendants, not its parent.
  // Never fall back to a matching filename when the note explicitly opted in.
  let longest = 0
  for (const ws of workspaces.length ? workspaces : sourceRoots) {
    const root = normalizeCwdKey(expandHome(ws))
    if (isBroadContainerDir(root)) continue
    if (!workspaces.length && GENERIC_DIR_SEGMENTS.has(path.posix.basename(root).toLowerCase())) continue
    if (norm === root || norm.startsWith(`${root}/`)) longest = Math.max(longest, root.length)
  }
  if (workspaces.length) return longest ? 100 + longest / 1000 : 0
  if (longest) return 90

  if (segments.length === 0) return 0

  const stem = path.posix.basename(relPath, path.posix.extname(relPath)).trim().toLowerCase()
  if (!stem || GENERIC_DIR_SEGMENTS.has(stem)) return 0
  const minExactLen = hasCjk(stem) ? 2 : 3
  if (stem.length < minExactLen) return 0

  // Prefer deeper segments (leaf project folder beats parent category folder).
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!
    const depthBonus = 20 / (segments.length - i)
    if (seg === stem) {
      return 60 + depthBonus
    }
    if (stem.length >= 5 && (seg.startsWith(`${stem}-`) || seg.startsWith(`${stem}_`))) {
      return 40 + depthBonus
    }
  }

  return 0
}

function formatOutlineHeadings(headings: readonly LibraryHeading[], maxItems = 8): string[] {
  // Only include H2/H3 structural subheadings (H1 is already surfaced in the L0 summary line).
  return headings
    .filter(h => h.level >= 2)
    .slice(0, maxItems)
    .map(h => `L${h.line} ${clipText(h.text, 48)}`)
}

interface CatalogOptions {
  cwd?: string
  maxItems?: number
  maxHighlighted?: number
}

interface SearchOptions {
  cwd?: string
  limit?: number
  includeArchive?: boolean
}

/** Scan each file once. Only keep the best summaries and hits, never a corpus of section bodies. */
export function readLibraryIndex(paths: MemoryPaths, options: CatalogOptions & SearchOptions & { query?: string } = {}) {
  const maxItems = Math.max(0, Math.trunc(options.maxItems ?? 60))
  const maxHighlighted = options.maxHighlighted ?? 2
  const limit = Math.max(1, Math.min(options.limit ?? 8, 30))
  const context = workspaceContext(options.cwd)
  const query = tokenizeQuery(options.query ?? '')
  const searching = query.terms.length > 0
  const ranked: Array<{ score: number; entry: LibraryEntrySummary }> = []
  const libraryHits: LibrarySearchHit[] = []
  const otherFiles: string[] = []
  let libraryFileCount = 0

  const scan = (
    dir: string,
    scope: MarkdownScope,
    skipRoot?: ReadonlySet<string>,
    catalogCollect = scope === 'memory',
  ): void => {
    for (const rel of walkLibraryFiles(dir, '', skipRoot)) {
      if (catalogCollect) libraryFileCount++
      const file = /\.(?:md|markdown|txt)$/i.test(rel)
        ? parseMarkdownFile(path.join(dir, rel), rel, scope, searching)
        : undefined
      if (!file) {
        if (catalogCollect && otherFiles.length < maxItems) otherFiles.push(rel)
        continue
      }
      const score = workspaceScore(context, file)
      if (searching) {
        libraryHits.push(...searchFile(file, query, score > 0))
        if (libraryHits.length > limit) libraryHits.sort(compareHits).splice(limit)
      }
      if (!catalogCollect || !maxItems) continue
      // The walk is alphabetical. A stronger workspace match can always displace
      // the last entry, even when discovered after the visible catalog is full.
      if (ranked.length >= maxItems && score <= ranked.at(-1)!.score) continue
      const entry: LibraryEntrySummary = {
        path: rel,
        sizeBytes: file.sizeBytes,
        summary: file.summary,
        matchedWorkspace: score > 0,
        headings: score > 0 ? formatOutlineHeadings(file.headings) : [],
      }
      ranked.push({ score, entry })
      if (score > 0) ranked.sort((a, b) => b.score - a.score)
      if (ranked.length > maxItems) ranked.pop()
    }
  }
  scan(paths.memoryDir, 'memory', new Set(['MEMORY.md']), true)
  if (searching && options.includeArchive !== false) scan(paths.archiveDir, 'archive', undefined, false)

  const libraryEntries = ranked.map(({ entry }, i) => {
    if (i < maxHighlighted || !entry.matchedWorkspace) return entry
    return { ...entry, matchedWorkspace: false, headings: [] }
  })
  const libraryFiles = libraryEntries.map(e => e.path).concat(otherFiles).slice(0, maxItems).sort()
  return { libraryEntries, libraryFiles, libraryFileCount, libraryHits: libraryHits.sort(compareHits) }
}

export function indexLibraryEntries(paths: MemoryPaths, options?: CatalogOptions): LibraryEntrySummary[] {
  return readLibraryIndex(paths, options).libraryEntries
}

export function readSupervisorIndex(paths: MemoryPaths, cwd = ''): LibraryEntrySummary[] {
  const context = workspaceContext(cwd)
  const items: Array<{ score: number; entry: LibraryEntrySummary }> = []
  const skip = new Set(['SUPERVISOR.md'])
  for (const rel of walkLibraryFiles(paths.supervisorDir, '', skip)) {
    const file = /\.(?:md|markdown|txt)$/i.test(rel)
      ? parseMarkdownFile(path.join(paths.supervisorDir, rel), rel, 'supervisor', false)
      : undefined
    if (!file) continue
    const score = workspaceScore(context, file)
    items.push({
      score,
      entry: {
        path: rel,
        sizeBytes: file.sizeBytes,
        summary: file.summary,
        matchedWorkspace: score > 0,
        headings: score > 0 ? formatOutlineHeadings(file.headings) : [],
      },
    })
  }
  return items.sort((a, b) => b.score - a.score).map(x => x.entry)
}

export function formatLibraryLocation(dir: string, shown: number, total: number): string {
  const count = shown < total ? `showing ${shown} of ${total} files` : total ? `${total} files` : 'empty'
  return `memory/: ${dir} (${count})`
}

function formatCompactSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

/**
 * Render progressive L0/L1 library blocks for `recall()` (shared by DSH foreground tool and CLI).
 */
export function formatLibraryRecallBlocks(entries: readonly LibraryEntrySummary[], memoryText = ''): string {
  if (entries.length === 0) return ''

  const blocks: string[] = []
  const current = entries.filter(e => e.matchedWorkspace)
  const indexedText = memoryText.replace(/\\/g, '/')
  const isIndexed = (relPath: string): boolean => {
    if (!indexedText.trim()) return false
    const clean = relPath.replace(/\\/g, '/')
    return indexedText.includes(clean)
  }
  const rest = entries.filter(e => !e.matchedWorkspace && !isIndexed(e.path))

  if (current.length > 0) {
    const lines = [`[Current Project in memory/]`]
    for (const item of current) {
      const desc = item.summary ? ` — ${item.summary}` : ''
      lines.push(`- ${item.path} (${formatCompactSize(item.sizeBytes)})${desc}`)
      if (item.headings.length > 0) {
        lines.push(`  Outline: ${item.headings.join(' | ')}`)
      }
    }
    blocks.push(lines.join('\n'))
  }

  if (rest.length > 0) {
    const heading = indexedText.trim()
      ? `[Unindexed Memory Files (L0 — open full file on demand)]`
      : current.length > 0
        ? `[Other Memory Files (L0 — open full file on demand)]`
        : `[Memory Index (L0 — open full file on demand)]`
    const lines = [heading]
    for (const item of rest) {
      const desc = item.summary ? ` — ${item.summary}` : ''
      lines.push(`- ${item.path} (${formatCompactSize(item.sizeBytes)})${desc}`)
    }
    blocks.push(lines.join('\n'))
  }

  return blocks.join('\n\n')
}

function extractMatchSnippet(text: string, terms: readonly string[], maxChars = 180): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) return ''
  const lower = collapsed.toLowerCase()
  let bestIdx = -1
  for (const term of terms) {
    const idx = lower.indexOf(term)
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx
    }
  }
  if (bestIdx === -1 || collapsed.length <= maxChars) {
    return clipText(collapsed, maxChars)
  }
  const start = Math.max(0, bestIdx - Math.floor(maxChars / 3))
  const end = Math.min(collapsed.length, start + maxChars)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < collapsed.length ? '…' : ''
  return `${prefix}${collapsed.slice(start, end).trim()}${suffix}`
}

/**
 * Section-aware search over `<root>/memory/` (and optionally `<root>/archive/`),
 * ranking curated library sections above archive and boosting matches in the caller's workspace.
 */
export function searchMemoryMarkdown(paths: MemoryPaths, query: string, options?: SearchOptions): LibrarySearchHit[] {
  if (!query.trim()) return []
  return readLibraryIndex(paths, { ...options, query, maxItems: 0 }).libraryHits
}

function compareHits(a: LibrarySearchHit, b: LibrarySearchHit): number {
  return b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine
}

function searchFile(file: ParsedLibraryFile, query: RecallQuery, matchedWorkspace: boolean): LibrarySearchHit[] {
  const { terms, pairs } = query
  const pathLower = file.relPath.toLowerCase()
  const summaryLower = `${file.title} ${file.summary}`.toLowerCase()
  const scopeMultiplier = file.scope === 'archive' ? 0.6 : 1
  const metadata = terms.map(term => (pathLower.includes(term) ? 6 : 0) + (summaryLower.includes(term) ? 5 : 0))
  const sections = file.sections.length ? file.sections
    : [{ heading: file.title || file.relPath, startLine: 1, endLine: 1, text: file.summary }]
  const contentHits: LibrarySearchHit[] = []
  let metadataOnlyHit: LibrarySearchHit | undefined

  for (const sec of sections) {
    const heading = sec.heading.toLowerCase()
    const body = sec.text.toLowerCase()
    const coverage = pairs.length ? phraseCoverage(`${heading}\n${body}`, pairs) : 0
    let rawScore = 12 * coverage
    let matchedTerms = 0
    let contentMatch = coverage > 0
    for (const [i, term] of terms.entries()) {
      const local = (heading.includes(term) ? 7 : 0) + (body.includes(term) ? 4 : 0)
      const score = metadata[i]! + local
      if (local) contentMatch = true
      if (score) matchedTerms++
      rawScore += score
    }
    if (!rawScore || (!contentMatch && metadataOnlyHit)) continue

    rawScore += 6 * matchedTerms / terms.length + (contentMatch ? 2 : 0) + (matchedWorkspace ? 3.5 : 0)
    const boundWorkspaces = file.workspaces.length ? file.workspaces : file.sourceRoots
    const hit: LibrarySearchHit = {
      scope: file.scope,
      path: file.relPath,
      heading: sec.heading,
      startLine: sec.startLine,
      endLine: sec.endLine,
      snippet: extractMatchSnippet(sec.text || sec.heading, coverage ? pairs : terms),
      matchedWorkspace,
      score: Number((rawScore * scopeMultiplier).toFixed(2)),
      mtimeMs: file.mtimeMs,
      ...(boundWorkspaces.length ? { workspaces: boundWorkspaces } : {}),
    }
    if (contentMatch) contentHits.push(hit)
    else metadataOnlyHit = hit
  }

  if (contentHits.length) return contentHits.sort(compareHits).slice(0, 2)
  return metadataOnlyHit ? [metadataOnlyHit] : []
}

/** Render Tier-1 memory/archive section matches for `vibe-memory deeprecall`. */
export function formatLibrarySearchHits(hits: readonly LibrarySearchHit[]): string {
  if (hits.length === 0) return ''
  const lines = [`[Memory & Archive Matches (${hits.length})]`]
  for (const hit of hits) {
    const loc = `${hit.scope}/${hit.path}:L${hit.startLine}-L${hit.endLine}`
    const tag = hit.matchedWorkspace ? ' [current project]' : ''
    const secLabel = hit.heading ? ` | ${hit.heading}` : ''
    const freshnessParts: string[] = []
    if (hit.mtimeMs) freshnessParts.push(`updated ${formatLocalStamp(hit.mtimeMs).slice(0, 10)}`)
    if (hit.staleUnreadCount && hit.staleUnreadCount > 0) {
      const noun = hit.staleUnreadCount === 1 ? 'session' : 'sessions'
      freshnessParts.push(`${hit.staleUnreadCount} unread newer workspace ${noun} — verify against dialogues`)
    }
    const freshness = freshnessParts.length ? ` (${freshnessParts.join(' · ')})` : ''
    lines.push(`- ${loc}${tag}${secLabel}${freshness}`)
    if (hit.snippet) {
      lines.push(`    ${hit.snippet}`)
    }
  }
  return lines.join('\n')
}

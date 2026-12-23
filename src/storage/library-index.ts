/**
 * Progressive L0/L1 indexing, workspace-scoped project highlighting, and section-aware search
 * directly over `<space>/library/` and `<space>/archive/` Markdown files (single source of truth,
 * zero sidecar summary files, zero vector DB).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expandHome } from './shared-config.ts'
import type { SpacePaths } from './space-fs.ts'
import { isBroadContainerDir, isSameWorkspaceCwd, normalizeCwdKey } from './sqlite-store.ts'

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

export interface LibrarySearchHit {
  readonly scope: 'library' | 'archive'
  readonly path: string
  readonly heading: string
  readonly startLine: number
  readonly endLine: number
  readonly snippet: string
  readonly matchedWorkspace: boolean
  readonly score: number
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
  readonly scope: 'library' | 'archive'
  readonly relPath: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  readonly summary: string
  readonly title: string
  readonly workspaces: readonly string[]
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

function parseOptionalFrontmatter(lines: readonly string[]): ParsedFrontmatter {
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
  scope: 'library' | 'archive',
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
    if (joined.length === 0) return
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
      currentLines.push(line)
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
        if (currentLines.some(l => l.trim().length > 0) || currentHeading.length > 0) {
          flushSection(i)
        }
        currentHeading = headingText
        currentStartLine = lineNum
        currentLines = []
        continue
      }

      if (!leadParagraph && trimmed.length > 0 && !/^<!--.*-->$/.test(trimmed) && !/^[-*_]{3,}$/.test(trimmed)) {
        const cleaned = cleanInlineMarkdown(trimmed)
        if (cleaned.length > 0) {
          leadParagraph = cleaned
        }
      }
    }

    currentLines.push(line)
  }

  flushSection(lines.length)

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
    mtimeMs: stat.mtimeMs,
    summary,
    title: firstH1,
    workspaces: fm.workspaces,
    headings,
    sections,
  }
}

function collectMarkdownFiles(rootDir: string, scope: 'library' | 'archive', maxItems = 120): ParsedLibraryFile[] {
  const results: ParsedLibraryFile[] = []
  const walk = (absDir: string, prefix: string): void => {
    if (!fs.existsSync(absDir) || results.length >= maxItems) return
    const entries = fs.readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const abs = path.join(absDir, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(abs, rel)
      } else if (entry.isFile() && /\.(?:md|markdown|txt)$/i.test(entry.name)) {
        const parsed = parseMarkdownFile(abs, rel, scope)
        if (parsed !== undefined) {
          results.push(parsed)
          if (results.length >= maxItems) return
        }
      }
    }
  }
  walk(rootDir, '')
  return results
}

function extractMeaningfulCwdSegments(cwd: string): string[] {
  const norm = normalizeCwdKey(cwd)
  if (!norm || isBroadContainerDir(norm)) return []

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

  return tail
    .split('/')
    .map(s => s.trim().toLowerCase())
    .filter(s => s.length > 0 && !GENERIC_DIR_SEGMENTS.has(s))
}

function hasCjk(text: string): boolean {
  return /[\u3400-\u9fff]/.test(text)
}

/**
 * Compute how strongly a library file matches the caller's workspace `cwd`:
 * - 0: no match
 * - 100+: explicit frontmatter `workspaces:` match
 * - 40-80: safe implicit match against non-broad `cwd` path segments (deepest segment preferred)
 */
export function scoreWorkspaceMatch(
  relPath: string,
  workspaces: readonly string[],
  cwd?: string,
): number {
  if (!cwd || !cwd.trim()) return 0
  const normCwd = normalizeCwdKey(cwd)
  if (!normCwd || isBroadContainerDir(normCwd)) return 0

  for (const ws of workspaces) {
    const expanded = expandHome(ws)
    if (isSameWorkspaceCwd(expanded, cwd)) {
      return 100 + normalizeCwdKey(expanded).length / 1000
    }
  }

  const segments = extractMeaningfulCwdSegments(cwd)
  if (segments.length === 0) return 0

  const stem = path.posix.basename(relPath, path.posix.extname(relPath)).trim().toLowerCase()
  if (!stem || GENERIC_DIR_SEGMENTS.has(stem)) return 0
  const minExactLen = hasCjk(stem) ? 2 : 3
  if (stem.length < minExactLen) return 0

  // Prefer deeper segments (leaf project folder beats parent category folder).
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!
    const depthBonus = (i + 1) * 5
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

/**
 * Build the live L0 catalog of `<space>/library/` (with automatic L1 outlines for files matching `cwd`).
 */
export function indexLibraryEntries(
  paths: SpacePaths,
  options?: { cwd?: string; maxItems?: number; maxHighlighted?: number },
): LibraryEntrySummary[] {
  const maxItems = options?.maxItems ?? 60
  const maxHighlighted = options?.maxHighlighted ?? 2
  const parsed = collectMarkdownFiles(paths.libraryDir, 'library', maxItems)

  // Score workspace relevance and cap highlighted [Current Project] files so recall() stays tight.
  const scored = parsed.map(file => ({
    file,
    wsScore: scoreWorkspaceMatch(file.relPath, file.workspaces, options?.cwd),
  }))

  const matchedOrder = scored
    .filter(item => item.wsScore > 0)
    .sort((a, b) => b.wsScore - a.wsScore || a.file.relPath.localeCompare(b.file.relPath))
    .slice(0, maxHighlighted)
  const matchedSet = new Set(matchedOrder.map(item => item.file.relPath))

  const orderedFiles = [
    ...matchedOrder.map(item => item.file),
    ...parsed.filter(file => !matchedSet.has(file.relPath)),
  ]

  return orderedFiles.map(file => {
    const matchedWorkspace = matchedSet.has(file.relPath)
    return {
      path: file.relPath,
      sizeBytes: file.sizeBytes,
      summary: file.summary,
      matchedWorkspace,
      headings: matchedWorkspace ? formatOutlineHeadings(file.headings) : [],
    }
  })
}

function formatCompactSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

/**
 * Render progressive L0/L1 library blocks for `recall()` (shared by DSH foreground tool and CLI).
 */
export function formatLibraryRecallBlocks(entries: readonly LibraryEntrySummary[]): string {
  if (entries.length === 0) return ''

  const blocks: string[] = []
  const current = entries.filter(e => e.matchedWorkspace)
  const rest = entries.filter(e => !e.matchedWorkspace)

  if (current.length > 0) {
    const lines = [`[Current Project in library/]`]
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
    const heading = current.length > 0
      ? `[Other Library Files (L0 — open full file on demand)]`
      : `[Library Index (L0 — open full file on demand)]`
    const lines = [heading]
    for (const item of rest) {
      const desc = item.summary ? ` — ${item.summary}` : ''
      lines.push(`- ${item.path} (${formatCompactSize(item.sizeBytes)})${desc}`)
    }
    blocks.push(lines.join('\n'))
  }

  return blocks.join('\n\n')
}

function tokenizeQuery(query: string): string[] {
  const cleaned = query.trim().toLowerCase()
  if (!cleaned) return []
  const parts = cleaned.split(/\s+/).filter(Boolean)
  const unique: string[] = []
  for (const part of parts) {
    if (!unique.includes(part)) unique.push(part)
  }
  return unique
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
 * Section-aware search over `<space>/library/` (and optionally `<space>/archive/`),
 * ranking curated library sections above archive and boosting matches in the caller's workspace.
 */
export function searchSpaceMarkdown(
  paths: SpacePaths,
  query: string,
  options?: { cwd?: string; limit?: number; includeArchive?: boolean },
): LibrarySearchHit[] {
  const terms = tokenizeQuery(query)
  if (terms.length === 0) return []

  const limit = Math.max(1, Math.min(options?.limit ?? 8, 30))
  const includeArchive = options?.includeArchive !== false
  const files: ParsedLibraryFile[] = [
    ...collectMarkdownFiles(paths.libraryDir, 'library', 120),
    ...(includeArchive ? collectMarkdownFiles(paths.archiveDir, 'archive', 60) : []),
  ]

  const allHits: LibrarySearchHit[] = []

  for (const file of files) {
    const wsScore = scoreWorkspaceMatch(file.relPath, file.workspaces, options?.cwd)
    const matchedWorkspace = wsScore > 0
    const pathLower = file.relPath.toLowerCase()
    const summaryLower = `${file.title} ${file.summary}`.toLowerCase()
    const scopeMultiplier = file.scope === 'library' ? 1 : 0.6

    const contentHits: LibrarySearchHit[] = []
    let metadataOnlyHit: LibrarySearchHit | undefined
    const sections = file.sections.length > 0
      ? file.sections
      : [{ heading: file.title || file.relPath, startLine: 1, endLine: 1, text: file.summary }]

    for (let secIdx = 0; secIdx < sections.length; secIdx++) {
      const sec = sections[secIdx]!
      const headingLower = sec.heading.toLowerCase()
      const bodyLower = sec.text.toLowerCase()
      let matchedTerms = 0
      let matchedInSection = 0
      let rawScore = 0

      for (const term of terms) {
        let hitThisTerm = false
        let hitSecContent = false
        if (pathLower.includes(term)) {
          rawScore += 6
          hitThisTerm = true
        }
        if (summaryLower.includes(term)) {
          rawScore += 5
          hitThisTerm = true
        }
        if (headingLower.includes(term)) {
          rawScore += 7
          hitThisTerm = true
          hitSecContent = true
        }
        if (bodyLower.includes(term)) {
          rawScore += 4
          hitThisTerm = true
          hitSecContent = true
        }
        if (hitThisTerm) matchedTerms++
        if (hitSecContent) matchedInSection++
      }

      if (matchedTerms === 0) continue

      const coverageBonus = (matchedTerms / terms.length) * 6
      const contentBonus = matchedInSection > 0 ? 2 : 0
      const wsBonus = matchedWorkspace ? 3.5 : 0
      const finalScore = Number(((rawScore + coverageBonus + contentBonus + wsBonus) * scopeMultiplier).toFixed(2))

      const hit: LibrarySearchHit = {
        scope: file.scope,
        path: file.relPath,
        heading: sec.heading,
        startLine: sec.startLine,
        endLine: sec.endLine,
        snippet: extractMatchSnippet(sec.text || file.summary, terms),
        matchedWorkspace,
        score: finalScore,
      }

      if (matchedInSection > 0) {
        contentHits.push(hit)
      } else if (metadataOnlyHit === undefined && secIdx === 0) {
        metadataOnlyHit = hit
      }
    }

    // Keep at most the top 2 content-matching sections per file (or 1 metadata-only fallback hit).
    if (contentHits.length > 0) {
      contentHits.sort((a, b) => b.score - a.score || a.startLine - b.startLine)
      allHits.push(...contentHits.slice(0, 2))
    } else if (metadataOnlyHit !== undefined) {
      allHits.push(metadataOnlyHit)
    }
  }

  allHits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine)
  return allHits.slice(0, limit)
}

/** Render Tier-1 library/archive section matches for `vibe-memory deeprecall`. */
export function formatLibrarySearchHits(hits: readonly LibrarySearchHit[]): string {
  if (hits.length === 0) return ''
  const lines = [`[Library & Archive Matches (${hits.length})]`]
  for (const hit of hits) {
    const loc = `${hit.scope}/${hit.path}:L${hit.startLine}-L${hit.endLine}`
    const tag = hit.matchedWorkspace ? ' [current project]' : ''
    const secLabel = hit.heading ? ` | ${hit.heading}` : ''
    lines.push(`- ${loc}${tag}${secLabel}`)
    if (hit.snippet) {
      lines.push(`    ${hit.snippet}`)
    }
  }
  return lines.join('\n')
}

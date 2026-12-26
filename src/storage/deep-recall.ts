/**
 * Shared pure-local, zero-LLM, first-hand deep recall engine.
 *
 * Used identically by DSH's foreground `deeprecall()` tool and the standalone `vibe-memory deeprecall` CLI:
 * - Read mode (`sourceKey`): directly decompress and return verbatim pure dialogue turns (supports prefix IDs, `offset`, `tail`, `maxChars`).
 * - Search mode (`query`): search curated `library/` + `archive/` sections first, then ranked cross-harness pure dialogues.
 * - List mode (neither): show `library/` L0/L1 overview + browsable cross-harness pure dialogues (`recent` or `longest`, optional `harness`).
 */
import type { StoredDialogueMeta } from '../contracts/types.ts'
import {
  formatLibraryLocation,
  formatLibraryRecallBlocks,
  formatLibrarySearchHits,
  readLibraryIndex,
  type LibraryEntrySummary,
  type LibrarySearchHit,
} from './library-index.ts'
import type { SpacePaths } from './space-fs.ts'
import {
  formatDialogueSlice,
  isSameWorkspaceCwd,
  type DialogueSearchHit,
  type MemorySqliteStore,
} from './sqlite-store.ts'

export interface DeepRecallDialogueRead {
  readonly status: 'found' | 'ambiguous' | 'not_found'
  readonly requestedKey: string
  readonly sourceKey?: string
  readonly harness?: string
  readonly sessionId?: string
  readonly title?: string
  readonly cwd?: string
  readonly rawPath?: string
  readonly updatedAt?: number
  readonly turnCount?: number
  readonly startTurn?: number
  readonly endTurn?: number
  readonly truncated?: boolean
  readonly text?: string
  readonly matches?: readonly StoredDialogueMeta[]
}

export interface LocalDeepRecallInput {
  readonly spaceId: string
  readonly spaceLabel: string
  readonly paths: SpacePaths
  readonly store: MemorySqliteStore | undefined
  readonly cwd?: string
  readonly query?: string
  readonly sourceKey?: string
  readonly harness?: string
  readonly sort?: 'recent' | 'longest'
  readonly limit?: number
  readonly offset?: number
  readonly tail?: number
  readonly maxChars?: number
}

export interface LocalDeepRecallResult {
  readonly space: string
  readonly label: string
  readonly mode: 'read' | 'search' | 'list'
  readonly query: string | null
  readonly sourceKey: string | null
  readonly harness: string | null
  readonly sort: 'recent' | 'longest'
  readonly rootDir: string
  readonly memoryFile: string
  readonly libraryDir: string
  readonly supervisorDir: string
  readonly libraryFiles: string[]
  readonly libraryFileCount: number
  readonly libraryEntries: LibraryEntrySummary[]
  readonly libraryHits: LibrarySearchHit[]
  readonly archiveDir: string
  readonly dialogueHits: DialogueSearchHit[]
  readonly dialogueRead?: DeepRecallDialogueRead
}

function formatIsoStamp(ms: number): string {
  if (!ms) return ''
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
}

function compactCwdLabel(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!cleaned) return ''
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length <= 2) return cleaned
  return parts.slice(-2).join('/')
}

export function executeLocalDeepRecall(input: LocalDeepRecallInput): LocalDeepRecallResult {
  const sourceKey = input.sourceKey?.trim() || undefined
  const query = input.query?.trim() || undefined
  const harness = input.harness?.trim() || undefined
  const sort: 'recent' | 'longest' = input.sort === 'longest' ? 'longest' : 'recent'
  const limit = Math.max(1, Math.min(Math.floor(input.limit ?? 12), 100))
  const offset = Math.max(0, Math.floor(input.offset ?? 0))

  const base = {
    space: input.spaceId,
    label: input.spaceLabel,
    query: query ?? null,
    sourceKey: sourceKey ?? null,
    harness: harness ?? null,
    sort,
    rootDir: input.paths.rootDir,
    memoryFile: input.paths.memoryFile,
    libraryDir: input.paths.libraryDir,
    supervisorDir: input.paths.supervisorDir,
    archiveDir: input.paths.archiveDir,
  }

  // Mode 1: Direct verbatim dialogue read (exact sourceKey, sessionId, or unique prefix).
  if (sourceKey !== undefined) {
    const resolved = input.store !== undefined
      ? input.store.resolveDialogue(sourceKey)
      : { status: 'not_found' as const }

    let dialogueRead: DeepRecallDialogueRead
    if (resolved.status === 'found') {
      const dlg = resolved.dialogue
      const slice = formatDialogueSlice(dlg.turns, {
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.tail !== undefined ? { tail: input.tail } : {}),
        maxChars: input.maxChars ?? 24_000,
      })
      dialogueRead = {
        status: 'found',
        requestedKey: sourceKey,
        sourceKey: dlg.sourceKey,
        harness: dlg.harness,
        sessionId: dlg.sessionId,
        title: dlg.title,
        cwd: dlg.cwd,
        rawPath: dlg.rawPath,
        updatedAt: dlg.updatedAt,
        turnCount: dlg.turnCount,
        startTurn: slice.startTurn,
        endTurn: slice.endTurn,
        truncated: slice.truncated,
        text: slice.text,
      }
    } else if (resolved.status === 'ambiguous') {
      dialogueRead = {
        status: 'ambiguous',
        requestedKey: sourceKey,
        matches: resolved.matches,
      }
    } else {
      dialogueRead = {
        status: 'not_found',
        requestedKey: sourceKey,
      }
    }

    return {
      ...base,
      mode: 'read',
      libraryFiles: [],
      libraryFileCount: 0,
      libraryEntries: [],
      libraryHits: [],
      dialogueHits: [],
      dialogueRead,
    }
  }

  // Mode 2: Ranked search over library/ + archive/ sections and cross-harness pure dialogues.
  if (query !== undefined) {
    const { libraryFiles, libraryEntries, libraryFileCount, libraryHits } = readLibraryIndex(input.paths, {
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      query,
      limit: Math.min(limit, 10),
    })
    const dialogueHits = input.store !== undefined
      ? input.store.searchDialogues(query, {
          ...(harness !== undefined ? { harness } : {}),
          limit,
          deepRecallCwd: input.cwd ?? '',
        })
      : []

    return {
      ...base,
      mode: 'search',
      libraryFiles,
      libraryFileCount,
      libraryEntries,
      libraryHits,
      dialogueHits,
    }
  }

  // Mode 3: Browse library L0/L1 overview + cross-harness pure dialogues.
  const { libraryFiles, libraryEntries, libraryFileCount } = readLibraryIndex(input.paths, {
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
  })
  const dialogueHits: DialogueSearchHit[] = input.store !== undefined
    ? input.store.listDialogues({
        ...(harness !== undefined ? { harness } : {}),
        sort,
        limit,
        offset,
      }).map(m => ({ ...m, snippet: m.title }))
    : []

  return {
    ...base,
    mode: 'list',
    libraryFiles,
    libraryFileCount,
    libraryEntries,
    libraryHits: [],
    dialogueHits,
  }
}

function formatDialogueHitLine(h: DialogueSearchHit, cwd: string | undefined, includeSnippet: boolean): string {
  const date = formatIsoStamp(h.updatedAt)
  const wsTag = cwd && isSameWorkspaceCwd(h.cwd, cwd) ? ' [same workspace]' : ''
  const dirLabel = compactCwdLabel(h.cwd)
  const dirPart = dirLabel ? `, ${dirLabel}` : ''
  const head = `- ${h.sourceKey} | [${h.harness}]${wsTag} ${h.title} (${h.turnCount} turns, ${date}${dirPart})`
  if (!includeSnippet || !h.snippet || h.snippet === h.title) return head
  const turnTag = h.matchedTurn !== undefined ? `[turn #${h.matchedTurn + 1}, offset=${h.matchedTurn}] ` : ''
  return `${head}\n    ${turnTag}${h.snippet}`
}

export function formatLocalDeepRecall(
  result: LocalDeepRecallResult,
  options?: { cwd?: string; surface?: 'tool' | 'cli' },
): string {
  const surface = options?.surface ?? 'tool'
  const cwd = options?.cwd

  if (result.mode === 'read') {
    const read = result.dialogueRead
    if (!read || read.status === 'not_found') {
      const requested = read?.requestedKey ?? result.sourceKey ?? ''
      const retryHint = surface === 'tool'
        ? `Try deeprecall({ query: "${requested}" }) to search or deeprecall({}) to list dialogues.`
        : `Try \`vibe-memory deeprecall "${requested}" --space ${result.space}\` or \`vibe-memory deeprecall --space ${result.space}\`.`
      return [
        `[Deep Recall · Dialogue Not Found · ${result.label} (${result.space})]`,
        `No pure dialogue matched "${requested}".`,
        retryHint,
      ].join('\n')
    }

    if (read.status === 'ambiguous') {
      const matches = read.matches ?? []
      const retryHint = surface === 'tool'
        ? `Pick one exact sourceKey and call deeprecall({ sourceKey: "<sourceKey>", tail: 8 }).`
        : `Pick one exact sourceKey and run \`vibe-memory deeprecall --source-key <sourceKey> --tail 8 --space ${result.space}\`.`
      return [
        `[Deep Recall · Ambiguous sourceKey "${read.requestedKey}" · ${result.label} (${result.space})]`,
        `Matched ${matches.length} dialogues:`,
        ...matches.map(m => `- ${m.sourceKey} | [${m.harness}] ${m.title} (${m.turnCount} turns, ${formatIsoStamp(m.updatedAt)})`),
        '',
        retryHint,
      ].join('\n')
    }

    const total = read.turnCount ?? 0
    const start = read.startTurn ?? 0
    const end = read.endTurn ?? total
    const rangeLabel = total > 0
      ? `${total} (showing #${Math.min(start + 1, total)}-#${Math.max(start + 1, end)}, offset=${start})`
      : '0'
    const header = [
      `[Deep Recall · Dialogue · ${result.label} (${result.space})]`,
      `sourceKey: ${read.sourceKey}`,
      `harness: ${read.harness}`,
      `title: ${read.title}`,
      read.cwd ? `cwd: ${read.cwd}` : '',
      read.rawPath ? `rawPath: ${read.rawPath}` : '',
      read.updatedAt ? `updatedAt: ${formatIsoStamp(read.updatedAt)}` : '',
      `turns: ${rangeLabel}`,
    ].filter(Boolean)
    return `${header.join('\n')}\n\n${read.text ?? ''}`
  }

  const nextHint = surface === 'tool'
    ? `Next: open matched files under ${result.rootDir} directly, or call deeprecall({ sourceKey: "<sourceKey>", tail: 8 }) (or pass offset) to read verbatim turns.`
    : `Next: open matched sections under ${result.rootDir} or run \`vibe-memory deeprecall --source-key <sourceKey> --tail 8 --space ${result.space}\` (or \`vibe-memory dialogues read <sourceKey> --space ${result.space}\`).`

  if (result.mode === 'search') {
    const libraryHitsBlock = formatLibrarySearchHits(result.libraryHits)
    const filterSuffix = result.harness ? ` | harness=${result.harness}` : ''
    const lines = [
      `[Deep Recall · Search · ${result.label} (${result.space})]`,
      `Query: ${result.query}${filterSuffix}`,
      formatLibraryLocation(result.libraryDir, result.libraryFileCount, result.libraryFileCount),
      `supervisor/: ${result.supervisorDir}`,
      `archive/: ${result.archiveDir}`,
      '',
      libraryHitsBlock || '[Memory, Supervisor & Archive Matches (0)]',
      '',
      `[Pure Dialogue Matches (${result.dialogueHits.length})]`,
      ...result.dialogueHits.map(h => formatDialogueHitLine(h, cwd, true)),
      '',
      nextHint,
    ]
    return lines.join('\n')
  }

  // List mode
  const libraryOverviewBlock = formatLibraryRecallBlocks(result.libraryEntries)
  const filterParts = [`sort=${result.sort}`]
  if (result.harness) filterParts.push(`harness=${result.harness}`)
  const lines = [
    `[Deep Recall · Browse · ${result.label} (${result.space})]`,
    `Filter: ${filterParts.join(', ')}`,
    formatLibraryLocation(result.libraryDir, result.libraryEntries.length, result.libraryFileCount),
    `archive/: ${result.archiveDir}`,
  ]
  if (libraryOverviewBlock) {
    lines.push('', libraryOverviewBlock)
  }
  lines.push(
    '',
    `[Pure Dialogues (${result.dialogueHits.length})]`,
    ...result.dialogueHits.map(h => formatDialogueHitLine(h, cwd, false)),
    '',
    nextHint,
  )
  return lines.join('\n')
}

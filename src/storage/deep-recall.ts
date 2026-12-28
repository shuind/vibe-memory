/**
 * Shared pure-local, zero-LLM, first-hand deep recall engine.
 *
 * Used identically by DSH's foreground `deeprecall()` tool and the standalone `vibe-memory deeprecall` CLI:
 * - Read mode (`sourceKey`): directly decompress and return verbatim pure dialogue turns (supports prefix IDs, `offset`, `tail`, `maxChars`).
 * - Search mode (`query`): search curated `library/` + `archive/` sections first, then ranked cross-harness pure dialogues.
 * - List mode (neither): show `library/` L0/L1 overview + browsable cross-harness pure dialogues (`recent` or `longest`, optional `harness`).
 */
import type { DialogueFilters, DialogueLink, DialogueModel, StoredDialogueMeta } from '../contracts/types.ts'
import { recentModelQuery } from './recall-query.ts'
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
  formatDialogueModel,
  formatLocalStamp,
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
  readonly lastModel?: DialogueModel
  readonly models?: readonly DialogueModel[]
  readonly title?: string
  readonly cwd?: string
  readonly rawPath?: string
  readonly updatedAt?: number
  readonly turnCount?: number
  readonly startTurn?: number
  readonly endTurn?: number
  readonly truncated?: boolean
  readonly text?: string
  readonly related?: readonly DialogueLink[]
  readonly matches?: readonly StoredDialogueMeta[]
}

export interface LocalDeepRecallInput extends DialogueFilters {
  readonly latest?: boolean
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
  readonly latest?: boolean
  readonly model?: string
  readonly provider?: string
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
  readonly libraryFiles: string[]
  readonly libraryFileCount: number
  readonly libraryEntries: LibraryEntrySummary[]
  readonly libraryHits: LibrarySearchHit[]
  readonly archiveDir: string
  readonly dialogueHits: DialogueSearchHit[]
  readonly dialogueRead?: DeepRecallDialogueRead
}

export function dialogueLabel(meta: Pick<StoredDialogueMeta, 'harness' | 'lastModel'>): string {
  return meta.lastModel ? `${meta.harness} · ${meta.lastModel.model}` : meta.harness
}

function compactCwdLabel(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!cleaned) return ''
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length <= 2) return cleaned
  return parts.slice(-2).join('/')
}

export function executeLocalDeepRecall(input: LocalDeepRecallInput): LocalDeepRecallResult {
  const explicitKey = input.sourceKey?.trim() || undefined
  const shorthand = !explicitKey && !input.model ? recentModelQuery(input.query) : undefined
  const query = shorthand ? undefined : input.query?.trim() || undefined
  const harness = input.harness?.trim() || undefined
  const model = shorthand ?? input.model?.trim()
  const provider = input.provider?.trim()
  const latest = !!input.latest || !!shorthand
  if (latest && (explicitKey || input.sort === 'longest')) throw new Error('latest cannot be combined with sourceKey or longest.')
  if (input.since !== undefined && input.until !== undefined && input.since >= input.until) throw new Error('since must precede until.')
  const filters = {
    ...(harness ? { harness } : {}),
    ...(model ? { model } : {}), ...(provider ? { provider } : {}),
    ...(input.since !== undefined ? { since: input.since } : {}),
    ...(input.until !== undefined ? { until: input.until } : {}),
    ...(input.excludeSourceKeys?.length ? { excludeSourceKeys: input.excludeSourceKeys } : {}),
  }
  // An explicit key is always an audit read, even if the caller is excluded from discovery.
  const sourceKey = latest ? input.store?.searchDialogues(query ?? '', {
    ...filters, latest: true, limit: 1, deepRecallCwd: '',
  })[0]?.sourceKey : explicitKey
  const sort: 'recent' | 'longest' = input.sort === 'longest' ? 'longest' : 'recent'
  const limit = Math.max(1, Math.min(Math.floor(input.limit ?? 12), 100))
  const offset = Math.max(0, Math.floor(input.offset ?? 0))

  const base = {
    space: input.spaceId,
    label: input.spaceLabel,
    query: query ?? null,
    sourceKey: sourceKey ?? null,
    harness: harness ?? null,
    ...(latest ? { latest } : {}), ...(model ? { model } : {}), ...(provider ? { provider } : {}),
    sort,
    rootDir: input.paths.rootDir,
    memoryFile: input.paths.memoryFile,
    libraryDir: input.paths.libraryDir,
    archiveDir: input.paths.archiveDir,
  }

  // Mode 1: Direct verbatim dialogue read (exact sourceKey, sessionId, or unique prefix).
  if (sourceKey !== undefined || latest) {
    const requestedKey = sourceKey ?? [harness, provider, model, query].filter(Boolean).join(' · ')
    const resolved = input.store !== undefined && sourceKey !== undefined
      ? input.store.resolveDialogue(sourceKey)
      : { status: 'not_found' as const }

    let dialogueRead: DeepRecallDialogueRead
    if (resolved.status === 'found') {
      const dlg = resolved.dialogue
      const slice = formatDialogueSlice(dlg.turns, {
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.tail !== undefined ? { tail: input.tail } : latest && input.offset === undefined ? { tail: 8 } : {}),
        maxChars: input.maxChars ?? 24_000,
        collapseQuotes: input.offset === undefined,
      })
      const related = input.store !== undefined ? input.store.relatedDialogues(dlg.sourceKey, 6) : []
      dialogueRead = {
        status: 'found',
        requestedKey,
        sourceKey: dlg.sourceKey,
        harness: dlg.harness,
        ...(dlg.lastModel ? { lastModel: dlg.lastModel } : {}),
        ...(dlg.models ? { models: dlg.models } : {}),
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
        ...(related.length ? { related } : {}),
      }
    } else if (resolved.status === 'ambiguous') {
      dialogueRead = {
        status: 'ambiguous',
        requestedKey,
        matches: resolved.matches,
      }
    } else {
      dialogueRead = {
        status: 'not_found',
        requestedKey,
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

  const skipLibrary = Boolean(model || provider)

  // Mode 2: Ranked search over library/ + archive/ sections and cross-harness pure dialogues.
  if (query !== undefined) {
    const library = skipLibrary
      ? { libraryFiles: [] as string[], libraryEntries: [] as LibraryEntrySummary[], libraryFileCount: 0, libraryHits: [] as LibrarySearchHit[] }
      : readLibraryIndex(input.paths, {
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          query,
          limit: Math.min(limit, 10),
        })
    let libraryHits = library.libraryHits
    if (!skipLibrary && input.store !== undefined && libraryHits.length > 0) {
      const unreadCache = new Map<string, number>()
      libraryHits = libraryHits.map(hit => {
        if (!hit.mtimeMs || !hit.workspaces?.length) return hit
        const cacheKey = `${hit.scope}/${hit.path}`
        let count = unreadCache.get(cacheKey)
        if (count === undefined) {
          count = input.store!.countUnreadDialoguesAfter(hit.mtimeMs, hit.workspaces)
          unreadCache.set(cacheKey, count)
        }
        return count > 0 ? { ...hit, staleUnreadCount: count } : hit
      })
    }
    const dialogueHits = input.store !== undefined
      ? input.store.searchDialogues(query, {
          ...filters,
          limit,
          deepRecallCwd: input.cwd ?? '',
        })
      : []

    return {
      ...base,
      mode: 'search',
      libraryFiles: library.libraryFiles,
      libraryFileCount: library.libraryFileCount,
      libraryEntries: library.libraryEntries,
      libraryHits,
      dialogueHits,
    }
  }

  // Mode 3: Browse library L0/L1 overview + cross-harness pure dialogues.
  const library = skipLibrary
    ? { libraryFiles: [] as string[], libraryEntries: [] as LibraryEntrySummary[], libraryFileCount: 0 }
    : readLibraryIndex(input.paths, {
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      })
  const dialogueHits: DialogueSearchHit[] = input.store !== undefined
    ? input.store.listDialogues({
        ...filters,
        sort,
        limit,
        offset,
      }).map(m => ({ ...m, snippet: m.title }))
    : []

  return {
    ...base,
    mode: 'list',
    libraryFiles: library.libraryFiles,
    libraryFileCount: library.libraryFileCount,
    libraryEntries: library.libraryEntries,
    libraryHits: [],
    dialogueHits,
  }
}

function formatDialogueHitLine(h: DialogueSearchHit, cwd: string | undefined, includeSnippet: boolean): string {
  const date = formatLocalStamp(h.updatedAt)
  const wsTag = cwd && isSameWorkspaceCwd(h.cwd, cwd) ? ' [same workspace]' : ''
  const dirLabel = compactCwdLabel(h.cwd)
  const dirPart = dirLabel ? `, ${dirLabel}` : ''
  const head = `- ${h.sourceKey} | [${dialogueLabel(h)}]${wsTag} ${h.title} (${h.turnCount} turns, ${date}${dirPart})`
  if (!includeSnippet || !h.snippet || h.snippet === h.title) return head
  const turnTag = h.matchedTurn !== undefined ? `[turn #${h.matchedTurn + 1}, offset=${h.matchedTurn}] ` : ''
  return `${head}\n    ${turnTag}${h.snippet}`
}

function formatRelatedLinkLine(link: DialogueLink): string {
  const stamp = formatLocalStamp(link.updatedAt)
  const label = dialogueLabel(link)
  let role: string
  if (link.kind === 'continuation') {
    const via = link.viaSourceKey
      ? `经 ${link.viaSourceKey.replace(/^([^:]+:(?:session-)?[a-f0-9]{8})[a-f0-9-]+$/i, '$1')}`
      : ''
    role = via ? `后续（${via}）` : '后续'
  } else if (link.direction === 'incoming') {
    role = link.kind === 'reference' ? '后续引用' : '后续转贴'
  } else {
    const turnNote = link.fromTurn !== undefined ? `第 #${link.fromTurn + 1} 轮` : ''
    role = link.kind === 'reference'
      ? (turnNote ? `引用自（${turnNote}）` : '引用自')
      : (turnNote ? `转贴自（${turnNote}）` : '转贴自')
  }
  return `  - ${role}: ${link.sourceKey} | [${label}] ${link.title} (${stamp})`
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
      if (result.latest) return `No matching recent dialogue${requested ? ` for ${requested}` : ''}. Check filters or refresh the index; older sources may lack model metadata.`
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
        ...matches.map(m => `- ${m.sourceKey} | [${dialogueLabel(m)}] ${m.title} (${m.turnCount} turns, ${formatLocalStamp(m.updatedAt)})`),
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
      read.lastModel ? `lastModel: ${formatDialogueModel(read.lastModel)}` : '',
      read.models && read.models.length > 1 ? `models: ${read.models.map(formatDialogueModel).join(', ')}` : '',
      `title: ${read.title}`,
      read.cwd ? `cwd: ${read.cwd}` : '',
      read.rawPath ? `rawPath: ${read.rawPath}` : '',
      read.updatedAt ? `updatedAt: ${formatLocalStamp(read.updatedAt)}` : '',
      `turns: ${rangeLabel}`,
      ...(read.related?.length ? ['related:', ...read.related.map(formatRelatedLinkLine)] : []),
    ].filter(Boolean)
    return `${header.join('\n')}\n\n${read.text ?? ''}`
  }

  const hideLibrary = Boolean(result.model || result.provider)
  const nextHint = surface === 'tool'
    ? (hideLibrary
        ? `Next: call deeprecall({ sourceKey: "<sourceKey>", tail: 8 }) (or pass offset) to read verbatim turns.`
        : `Next: open matched files under ${result.rootDir} directly, or call deeprecall({ sourceKey: "<sourceKey>", tail: 8 }) (or pass offset) to read verbatim turns.`)
    : (hideLibrary
        ? `Next: run \`vibe-memory deeprecall --source-key <sourceKey> --tail 8 --space ${result.space}\` (or \`vibe-memory dialogues read <sourceKey> --space ${result.space}\`).`
        : `Next: open matched sections under ${result.rootDir} or run \`vibe-memory deeprecall --source-key <sourceKey> --tail 8 --space ${result.space}\` (or \`vibe-memory dialogues read <sourceKey> --space ${result.space}\`).`)

  const filters = (['harness', 'model', 'provider'] as const).filter(k => result[k]).map(k => `${k}=${result[k]}`)
  if (result.mode === 'search') {
    const libraryHitsBlock = formatLibrarySearchHits(result.libraryHits)
    const filterSuffix = filters.length ? ` | ${filters.join(', ')}` : ''
    const lines = [
      `[Deep Recall · Search · ${result.label} (${result.space})]`,
      `Query: ${result.query}${filterSuffix}`,
      ...(hideLibrary
        ? []
        : [
            formatLibraryLocation(result.libraryDir, result.libraryFileCount, result.libraryFileCount),
            `archive/: ${result.archiveDir}`,
            '',
            libraryHitsBlock || '[Memory & Archive Matches (0)]',
          ]),
      '',
      `[Pure Dialogue Matches (${result.dialogueHits.length})]`,
      ...result.dialogueHits.map(h => formatDialogueHitLine(h, cwd, true)),
      '',
      nextHint,
    ]
    return lines.join('\n')
  }

  // List mode
  const libraryOverviewBlock = hideLibrary ? '' : formatLibraryRecallBlocks(result.libraryEntries)
  const filterParts = [`sort=${result.sort}`, ...filters]
  const lines = [
    `[Deep Recall · Browse · ${result.label} (${result.space})]`,
    `Filter: ${filterParts.join(', ')}`,
    ...(hideLibrary
      ? []
      : [
          formatLibraryLocation(result.libraryDir, result.libraryEntries.length, result.libraryFileCount),
          `archive/: ${result.archiveDir}`,
        ]),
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

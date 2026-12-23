/** Central MemoryRuntime orchestrating spaces, SQLite zstd stores, sync, recall, deeprecall, and background wake-ups. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  MemorySettings,
  MemorySpaceConfig,
  MemorySpaceStatus,
  StoredDialogueMeta,
} from '../contracts/types.ts'
import { buildDeepRecallPrompt, buildMaintainerGuide, buildMaintenanceWakePrompt } from '../agent/prompt.ts'
import { DshSessionMaintainer, ensureSpaceWorkspaceRegistered, type MaintainerDriver } from '../agent/session-maintainer.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import fs from 'node:fs'
import path from 'node:path'
import {
  formatLibraryRecallBlocks,
  formatLibrarySearchHits,
  indexLibraryEntries,
  searchSpaceMarkdown,
  type LibraryEntrySummary,
} from '../storage/library-index.ts'
import {
  captureSpaceSnapshotFiles,
  ensureSpaceLayout,
  listLibraryFiles,
  readMemoryText,
  resolveSpaceForCwd,
  resolveSpacePaths,
  restoreSpaceSnapshotFiles,
  writeExportCacheFile,
  writeMemoryTextEnforced,
  type SpacePaths,
} from '../storage/space-fs.ts'
import {
  formatPureDialogueText,
  MemorySqliteStore,
  type DialogueSearchHit,
  type RecentDialogueWindowItem,
} from '../storage/sqlite-store.ts'
import { estimateTokens } from '../storage/tokens.ts'
import { projectDshEventsToDialogue, syncSingleDshSession, type SessionQueryLike } from '../sync/dsh-dialogue.ts'
import { syncSpaceDialogues, type SpaceSyncSummary } from '../sync/sync-service.ts'

export interface RecallResult {
  readonly space: string
  readonly label: string
  readonly memory: string
  readonly tokens: number
  readonly limit: number
  readonly rootDir: string
  readonly memoryFile: string
  readonly libraryDir: string
  readonly libraryFiles: string[]
  readonly libraryEntries: Array<{
    path: string
    sizeBytes: number
    summary: string
    matchedWorkspace: boolean
    headings: string[]
  }>
  readonly archiveDir: string
  readonly recentDialogues: Array<{
    sourceKey: string
    harness: string
    title: string
    cwd: string
    updatedAt: number
    turnCount: number
    lastUserText: string
  }>
}

export interface DeepRecallResult {
  readonly space: string
  readonly sessionId: string
  readonly answer: string
  readonly rootDir: string
  readonly memoryFile: string
  readonly libraryDir: string
}

export interface ExportDialogueResult {
  readonly space: string
  readonly sourceKey: string
  readonly title: string
  readonly turnCount: number
  readonly filePath: string
  readonly text: string
}

export type MaintainerFactory = (options: {
  space: MemorySpaceConfig
  getSpace: () => MemorySpaceConfig
  paths: SpacePaths
  store: MemorySqliteStore
}) => MaintainerDriver

const KV_LAST_AUTO_MAINTAIN_AT = 'last_auto_maintain_at'
const KV_MEMORY_INITIALIZED = 'memory_initialized'
const KV_LAST_QUICK_SYNC_AT = 'last_quick_sync_at'
const DEFAULT_QUICK_SYNC_COOLDOWN_MS = 15_000
const DEFAULT_QUICK_SYNC_TIMEOUT_MS = 2_500

interface SpaceHandle {
  readonly id: string
  readonly paths: SpacePaths
  readonly store: MemorySqliteStore
  readonly getSpace: () => MemorySpaceConfig
  driver: MaintainerDriver | undefined
  lastAutoMaintainAt: number
}

export class MemoryRuntime {
  private readonly ctx: Context | undefined
  private readonly getHostCtx: () => Context | undefined
  private readonly getWorkspaceCtx: () => Context | undefined
  private readonly getSettings: () => MemorySettings
  private readonly getSessionQuery: () => SessionQueryLike | undefined
  private readonly createMaintainer: MaintainerFactory
  private readonly handles = new Map<string, SpaceHandle>()
  private readonly sessionSyncTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private timer: ReturnType<typeof setInterval> | undefined
  private schedulerBusy = false
  private disposed = false

  constructor(options: {
    ctx?: Context
    getHostCtx?: () => Context | undefined
    getWorkspaceCtx?: () => Context | undefined
    getSettings: () => MemorySettings
    getSessionQuery?: () => SessionQueryLike | undefined
    createMaintainer?: MaintainerFactory
  }) {
    this.ctx = options.ctx
    this.getHostCtx = options.getHostCtx ?? (() => this.ctx)
    this.getWorkspaceCtx = options.getWorkspaceCtx ?? (() => this.ctx)
    this.getSettings = options.getSettings
    this.getSessionQuery = options.getSessionQuery ?? (() => {
      return this.ctx?.get('sessionQuery') as unknown as SessionQueryLike | undefined
    })
    this.createMaintainer = options.createMaintainer ?? (({ space, getSpace, paths, store }) => {
      const hostCtx = this.getHostCtx()
      if (hostCtx === undefined) {
        throw new Error('Cannot create DshSessionMaintainer without a Cordis Context')
      }
      return new DshSessionMaintainer({
        ctx: hostCtx,
        getSpace,
        paths,
        store,
        syncNow: signal => this.syncSpace(space.id, signal),
      })
    })
  }

  resolveSpaceConfig(spaceIdOrCwd?: { spaceId?: string; cwd?: string }): MemorySpaceConfig {
    const settings = this.getSettings()
    if (spaceIdOrCwd?.spaceId) {
      const exact = settings.spaces.find(s => s.id === spaceIdOrCwd.spaceId)
      if (exact !== undefined) return exact
    }
    return resolveSpaceForCwd(settings, spaceIdOrCwd?.cwd)
  }

  private getHandle(spaceId?: string, cwd?: string): { handle: SpaceHandle; space: MemorySpaceConfig; settings: MemorySettings } {
    const settings = this.getSettings()
    const space = this.resolveSpaceConfig({
      ...(spaceId !== undefined ? { spaceId } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
    })
    const paths = resolveSpacePaths(settings, space)
    const existing = this.handles.get(space.id)
    if (existing !== undefined && existing.paths.rootDir === paths.rootDir) {
      return { handle: existing, space, settings }
    }
    if (existing !== undefined) {
      if (existing.driver !== undefined) void existing.driver.dispose().catch(() => {})
      existing.store.close()
      this.handles.delete(space.id)
    }

    ensureSpaceLayout(paths)
    const store = new MemorySqliteStore(paths.dbFile)
    ensureSpaceLayout(paths, {
      store,
      agentsGuide: buildMaintainerGuide({
        spaceId: space.id,
        spaceLabel: space.label,
        paths,
        tokenLimit: space.memoryTokenLimit,
      }),
    })
    if (space.maintainerSessionId) {
      store.addExcludedSession(space.maintainerSessionId, 'maintainer-config')
    }
    const getSpace = (): MemorySpaceConfig => {
      const s = this.getSettings()
      return s.spaces.find(item => item.id === space.id) ?? space
    }
    const handle: SpaceHandle = {
      id: space.id,
      paths,
      store,
      getSpace,
      driver: undefined,
      lastAutoMaintainAt: 0,
    }
    this.handles.set(space.id, handle)
    return { handle, space, settings }
  }

  private getDriver(handle: SpaceHandle): MaintainerDriver {
    if (handle.driver === undefined) {
      handle.driver = this.createMaintainer({
        space: handle.getSpace(),
        getSpace: handle.getSpace,
        paths: handle.paths,
        store: handle.store,
      })
    }
    return handle.driver
  }

  /**
   * Zero-parameter foreground recall(): instant local read of MEMORY.md + paths + live library/ listing
   * + same-workspace recent dialogues window (omitted when cwd is unknown or no matching sessions exist).
   */
  recall(
    cwd?: string,
    spaceId?: string,
    options?: { recentLimit?: number; allRecent?: boolean; excludeSessionId?: string },
  ): RecallResult {
    const { handle, space } = this.getHandle(spaceId, cwd)
    const memory = readMemoryText(handle.paths)
    const excludeSourceKey = options?.excludeSessionId ? `dsh:${options.excludeSessionId}` : undefined
    const allRecent = options?.allRecent === true
    const hasCwd = typeof cwd === 'string' && cwd.trim().length > 0
    const recentDialogues: RecentDialogueWindowItem[] = (!allRecent && !hasCwd)
      ? []
      : handle.store.listRecentWindow({
          limit: options?.recentLimit ?? 3,
          ...(!allRecent && hasCwd ? { cwdFilter: cwd } : {}),
          ...(excludeSourceKey !== undefined ? { excludeSourceKey } : {}),
        })
    const libraryEntries: LibraryEntrySummary[] = indexLibraryEntries(handle.paths, {
      ...(hasCwd ? { cwd } : {}),
    })
    return {
      space: space.id,
      label: space.label,
      memory,
      tokens: estimateTokens(memory),
      limit: space.memoryTokenLimit,
      rootDir: handle.paths.rootDir,
      memoryFile: handle.paths.memoryFile,
      libraryDir: handle.paths.libraryDir,
      libraryFiles: listLibraryFiles(handle.paths),
      libraryEntries: libraryEntries.map(entry => ({ ...entry, headings: [...entry.headings] })),
      archiveDir: handle.paths.archiveDir,
      recentDialogues: recentDialogues.map(d => ({ ...d })),
    }
  }

  /** Cooldown-gated, time-bounded incremental sync so recall() stays fresh without stalling. */
  async syncSpaceIfStale(
    spaceId?: string,
    options?: { cwd?: string; cooldownMs?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<boolean> {
    const { handle, space } = this.getHandle(spaceId, options?.cwd)
    const cooldownMs = options?.cooldownMs ?? DEFAULT_QUICK_SYNC_COOLDOWN_MS
    const lastQuick = Number(handle.store.getKv(KV_LAST_QUICK_SYNC_AT) ?? 0) || 0
    if (Date.now() - lastQuick < cooldownMs) return false
    handle.store.setKv(KV_LAST_QUICK_SYNC_AT, String(Date.now()))

    const timeoutMs = options?.timeoutMs ?? DEFAULT_QUICK_SYNC_TIMEOUT_MS
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    const onParentAbort = () => ac.abort()
    options?.signal?.addEventListener('abort', onParentAbort, { once: true })
    try {
      await this.syncSpace(space.id, ac.signal)
      return true
    } catch {
      return false
    } finally {
      clearTimeout(timer)
      options?.signal?.removeEventListener('abort', onParentAbort)
    }
  }

  /** Fresh recall(): opportunistic cooldown-gated incremental sync + instant recall() with recent window. */
  async recallFresh(options?: {
    cwd?: string
    spaceId?: string
    recentLimit?: number
    excludeSessionId?: string
    signal?: AbortSignal
  }): Promise<RecallResult> {
    await this.syncSpaceIfStale(options?.spaceId, {
      ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    }).catch(() => {})
    return this.recall(options?.cwd, options?.spaceId, {
      ...(options?.recentLimit !== undefined ? { recentLimit: options.recentLimit } : {}),
      ...(options?.excludeSessionId !== undefined ? { excludeSessionId: options.excludeSessionId } : {}),
    })
  }

  /** Debounced per-session sync when a DSH agent finishes a turn (`agent/status` -> `idle`). */
  scheduleSessionSync(agent: Agent, debounceMs = 2_000): void {
    if (this.disposed) return
    const header = (agent as unknown as {
      session?: { header?: { cwd?: unknown; origin?: unknown } }
    }).session?.header
    if (header?.origin === 'subagent') return
    const sessionId = String(agent.id)
    const cwd = typeof header?.cwd === 'string' && header.cwd.length > 0 ? header.cwd : undefined
    const existing = this.sessionSyncTimers.get(sessionId)
    if (existing !== undefined) clearTimeout(existing)
    const t = setTimeout(() => {
      this.sessionSyncTimers.delete(sessionId)
      if (this.disposed) return
      void this.syncDshSessionNow(sessionId, cwd).catch(() => {})
    }, Math.max(0, debounceMs))
    if (typeof (t as { unref?: () => void }).unref === 'function') {
      (t as { unref: () => void }).unref()
    }
    this.sessionSyncTimers.set(sessionId, t)
  }

  async syncDshSessionNow(sessionId: string, cwd?: string): Promise<boolean> {
    const sessionQuery = this.getSessionQuery()
    if (sessionQuery === undefined) return false
    const { handle, space, settings } = this.getHandle(undefined, cwd)
    const res = await syncSingleDshSession(sessionQuery, handle.store, sessionId as SessionId, {
      spaceCwdMatcher: c => resolveSpaceForCwd(settings, c).id === space.id,
    })
    return res.ingested
  }

  /** Delegate deep recall to the space's Maintenance DSH Session. */
  async deepRecall(options: {
    cwd?: string
    spaceId?: string
    query?: string
    callerRecentDialogue?: string
    signal?: AbortSignal
  }): Promise<DeepRecallResult> {
    const { handle, space } = this.getHandle(options.spaceId, options.cwd)
    // Refresh pure dialogues opportunistically before deeprecall; never fail recall if a source errors.
    await this.syncSpace(space.id, options.signal).catch(() => {})

    const currentMemory = readMemoryText(handle.paths)
    const hintBlocks: string[] = []
    if (options.query && options.query.trim().length > 0) {
      const hits = searchSpaceMarkdown(handle.paths, options.query, {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        limit: 6,
      })
      const renderedHits = formatLibrarySearchHits(hits)
      if (renderedHits) hintBlocks.push(renderedHits)
    } else if (options.cwd) {
      const currentEntries = indexLibraryEntries(handle.paths, { cwd: options.cwd })
        .filter(e => e.matchedWorkspace)
      const renderedCurrent = formatLibraryRecallBlocks(currentEntries)
      if (renderedCurrent) hintBlocks.push(renderedCurrent)
    }
    const prompt = buildDeepRecallPrompt({
      ...(options.query !== undefined ? { query: options.query } : {}),
      ...(options.cwd !== undefined ? { callerCwd: options.cwd } : {}),
      ...(options.callerRecentDialogue !== undefined ? { callerRecentDialogue: options.callerRecentDialogue } : {}),
      ...(hintBlocks.length > 0 ? { libraryHints: hintBlocks.join('\n\n') } : {}),
      currentTokens: estimateTokens(currentMemory),
      tokenLimit: space.memoryTokenLimit,
    })

    const res = await this.getDriver(handle).runTurn({
      prompt,
      snapshotReason: options.query ? `deeprecall: ${options.query.slice(0, 60)}` : 'deeprecall',
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })

    return {
      space: space.id,
      sessionId: res.sessionId,
      answer: res.reply || '(maintainer session completed with no text reply)',
      rootDir: handle.paths.rootDir,
      memoryFile: handle.paths.memoryFile,
      libraryDir: handle.paths.libraryDir,
    }
  }

  async syncSpace(spaceId?: string, signal?: AbortSignal): Promise<SpaceSyncSummary> {
    const { handle, space, settings } = this.getHandle(spaceId)
    const sessionQuery = this.getSessionQuery()
    return syncSpaceDialogues({
      settings,
      space,
      spaceDir: handle.paths.rootDir,
      store: handle.store,
      ...(sessionQuery !== undefined ? { sessionQuery } : {}),
      ...(signal !== undefined ? { signal } : {}),
    })
  }

  async maintainSpace(
    spaceId?: string,
    options?: { manual?: boolean; signal?: AbortSignal },
  ): Promise<{ space: string; ran: boolean; sessionId?: string; reply?: string; sync: SpaceSyncSummary }> {
    const { handle, space, settings } = this.getHandle(spaceId)
    const sync = await this.syncSpace(space.id, options?.signal)
    const manual = options?.manual === true

    const allUnreviewed = handle.store.listDialogues({ onlyUnreviewed: true, limit: 200 })
    const idleCutoff = Date.now() - settings.idleThresholdMinutes * 60_000
    const eligible = manual
      ? allUnreviewed
      : allUnreviewed.filter(d => d.updatedAt <= idleCutoff)

    if (!manual && eligible.length === 0) {
      return { space: space.id, ran: false, sync }
    }

    const now = Date.now()
    if (manual) {
      handle.store.setKv(KV_MEMORY_INITIALIZED, '1')
    } else {
      // Persist attempt timestamp up front so restarts or errors never spam wakeups every sync tick.
      handle.lastAutoMaintainAt = now
      handle.store.setKv(KV_LAST_AUTO_MAINTAIN_AT, String(now))
    }

    const currentMemory = readMemoryText(handle.paths)
    const prompt = buildMaintenanceWakePrompt({
      unreviewed: eligible,
      currentTokens: estimateTokens(currentMemory),
      tokenLimit: space.memoryTokenLimit,
      manual,
      hasPendingGuideUpstream: fs.existsSync(handle.paths.agentsUpstreamFile),
    })

    const res = await this.getDriver(handle).runTurn({
      prompt,
      snapshotReason: manual ? 'manual maintenance' : `auto maintenance (${eligible.length} dialogues)`,
      ...(manual ? {} : { skipIfQueued: true }),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    })
    if (res.skipped === true) {
      return { space: space.id, ran: false, sync }
    }
    handle.lastAutoMaintainAt = Date.now()
    handle.store.setKv(KV_LAST_AUTO_MAINTAIN_AT, String(handle.lastAutoMaintainAt))
    return {
      space: space.id,
      ran: true,
      sessionId: res.sessionId,
      reply: res.reply,
      sync,
    }
  }

  saveMemoryManual(spaceId: string, content: string): { tokens: number; limit: number; bytes: number } {
    const { handle, space } = this.getHandle(spaceId)
    const before = captureSpaceSnapshotFiles(handle.paths)
    handle.store.saveSnapshot('before: manual edit MEMORY.md', before)
    const res = writeMemoryTextEnforced(handle.paths, content, space.memoryTokenLimit)
    return { tokens: res.tokens, limit: space.memoryTokenLimit, bytes: res.bytes }
  }

  rollbackSnapshot(spaceId: string, snapshotId: number): { restoredId: number; files: readonly string[] } {
    const { handle } = this.getHandle(spaceId)
    const snap = handle.store.loadSnapshot(snapshotId)
    if (snap === undefined) {
      throw new Error(`Snapshot #${snapshotId} not found in space "${spaceId}"`)
    }
    handle.store.saveSnapshot(`before: rollback to #${snapshotId}`, captureSpaceSnapshotFiles(handle.paths))
    restoreSpaceSnapshotFiles(handle.paths, snap.files)
    return { restoredId: snapshotId, files: snap.meta.files }
  }

  async resetMaintainerSession(spaceId: string): Promise<void> {
    const { handle } = this.getHandle(spaceId)
    if (handle.driver !== undefined) {
      await handle.driver.resetSession()
    } else {
      const prev = handle.store.getKv('maintainer_session_id')
      if (prev) handle.store.addExcludedSession(prev, 'maintainer-retired')
      handle.store.setKv('maintainer_session_id', '')
    }
  }

  setSourceEnabled(spaceId: string, name: string, enabled: boolean): boolean {
    const { handle } = this.getHandle(spaceId)
    return handle.store.setSourceEnabled(name, enabled)
  }

  removeSource(spaceId: string, name: string): boolean {
    const { handle } = this.getHandle(spaceId)
    return handle.store.removeSource(name)
  }

  listDialogues(spaceId: string, options?: { harness?: string; query?: string; limit?: number }): DialogueSearchHit[] {
    const { handle } = this.getHandle(spaceId)
    if (options?.query && options.query.trim().length > 0) {
      return handle.store.searchDialogues(options.query, {
        ...(options.harness !== undefined ? { harness: options.harness } : {}),
        limit: options.limit ?? 50,
      })
    }
    return handle.store.listDialogues({
      ...(options?.harness !== undefined ? { harness: options.harness } : {}),
      limit: options?.limit ?? 50,
    }).map((m: StoredDialogueMeta) => ({ ...m, snippet: m.title }))
  }

  exportDialogue(spaceId: string, sourceKey: string): ExportDialogueResult {
    const { handle, space, settings } = this.getHandle(spaceId)
    const dlg = handle.store.getDialogue(sourceKey)
    if (dlg === undefined) {
      throw new Error(`Dialogue "${sourceKey}" not found in space "${space.id}"`)
    }
    const text = formatPureDialogueText({
      title: dlg.title,
      harness: dlg.harness,
      sessionId: dlg.sessionId,
      cwd: dlg.cwd,
      turns: dlg.turns,
    })
    const dateStamp = new Date(dlg.updatedAt).toISOString().slice(0, 10).replace(/-/g, '')
    const baseName = `${dlg.harness}-${dlg.title.slice(0, 32)}-${dateStamp}`
    const filePath = writeExportCacheFile(handle.paths, baseName, text, settings.maxExportCacheBytes)
    return {
      space: space.id,
      sourceKey: dlg.sourceKey,
      title: dlg.title,
      turnCount: dlg.turnCount,
      filePath,
      text,
    }
  }

  async exportLiveDshSession(sessionId: string, cwd?: string): Promise<ExportDialogueResult> {
    const { handle, space, settings } = this.getHandle(undefined, cwd)
    const sessionQuery = this.getSessionQuery()
    if (sessionQuery === undefined) {
      throw new Error('DSH sessionQuery service is unavailable')
    }
    const snapshot = await sessionQuery.readSession(sessionId as SessionId)
    let title: string | undefined
    if (typeof sessionQuery.readTitle === 'function') {
      try {
        title = (await sessionQuery.readTitle(sessionId as SessionId))?.title
      } catch {}
    }
    const doc = projectDshEventsToDialogue(snapshot.session, snapshot.events, title)
    const text = formatPureDialogueText({
      ...(doc.title !== undefined ? { title: doc.title } : {}),
      harness: 'dsh',
      sessionId: doc.sessionId,
      ...(doc.cwd !== undefined ? { cwd: doc.cwd } : {}),
      turns: doc.turns,
    })
    const dateStamp = new Date(doc.updatedAt).toISOString().slice(0, 10).replace(/-/g, '')
    const baseName = `${(doc.title ?? doc.sessionId).slice(0, 40)}-对话原文-${dateStamp}`
    const filePath = writeExportCacheFile(handle.paths, baseName, text, settings.maxExportCacheBytes)
    return {
      space: space.id,
      sourceKey: doc.sourceKey,
      title: doc.title ?? doc.sessionId,
      turnCount: doc.turns.length,
      filePath,
      text,
    }
  }

  getSpaceStatus(spaceId?: string, cwd?: string): MemorySpaceStatus {
    const { handle, space } = this.getHandle(spaceId, cwd)
    const memory = readMemoryText(handle.paths)
    const stats = handle.store.stats()
    const maintainerSessionId = handle.driver !== undefined
      ? handle.driver.getSessionId()
      : (space.maintainerSessionId || handle.store.getKv('maintainer_session_id') || undefined)
    return {
      id: space.id,
      label: space.label,
      dir: handle.paths.rootDir,
      memoryPath: handle.paths.memoryFile,
      libraryDir: handle.paths.libraryDir,
      archiveDir: handle.paths.archiveDir,
      memoryTokens: estimateTokens(memory),
      memoryTokenLimit: space.memoryTokenLimit,
      memoryBytes: Buffer.byteLength(memory, 'utf8'),
      dialogueCount: stats.dialogueCount,
      unreviewedCount: stats.unreviewedCount,
      dbBytes: stats.dbBytes,
      totalCompressedBytes: stats.totalCompressedBytes,
      totalRawChars: stats.totalRawChars,
      ...(maintainerSessionId ? { maintainerSessionId } : {}),
      maintainerRunning: handle.driver?.isRunning() ?? false,
      sources: handle.store.listSources(),
      snapshots: handle.store.listSnapshots(20),
    }
  }

  listSpacesStatus(): MemorySpaceStatus[] {
    const settings = this.getSettings()
    return settings.spaces.map(s => this.getSpaceStatus(s.id))
  }

  /** Ensure configured memory space directories and mergeable AGENTS.md exist, and register in DSH's sidebar workspace list. */
  async ensureWorkspacesRegistered(): Promise<void> {
    const settings = this.getSettings()
    for (const space of settings.spaces) {
      const { handle } = this.getHandle(space.id)
      await ensureSpaceWorkspaceRegistered(this.getWorkspaceCtx(), handle.paths.rootDir, space.label)
    }
  }

  /**
   * If a live DSH Agent was opened inside a memory space's own directory (or matches
   * its saved maintainer session ID), automatically attach the 3 maintainer tools +
   * prompt and exclude it from pure-dialogue sync.
   */
  adoptIfMaintainerAgent(agent: Agent): boolean {
    const header = (agent as unknown as {
      session?: { header?: { cwd?: unknown; origin?: unknown } }
    }).session?.header
    if (header?.origin === 'subagent') return false
    const agentId = String(agent.id)
    const agentCwd = typeof header?.cwd === 'string' && header.cwd.length > 0
      ? normalizeComparePath(header.cwd)
      : ''

    const settings = this.getSettings()
    for (const space of settings.spaces) {
      const paths = resolveSpacePaths(settings, space)
      const spaceNorm = normalizeComparePath(paths.rootDir)
      const matchedByCwd = agentCwd.length > 0 && agentCwd === spaceNorm
      const existingHandle = this.handles.get(space.id)
      const savedId = space.maintainerSessionId
        || existingHandle?.store.getKv('maintainer_session_id')
        || undefined
      const matchedById = savedId === agentId
      if (!matchedByCwd && !matchedById) continue

      const { handle } = this.getHandle(space.id)
      const driver = this.getDriver(handle)
      driver.adoptAgent?.(agent)
      void this.syncSpace(space.id).catch(() => {})
      return true
    }
    return false
  }

  startScheduler(): void {
    if (this.timer !== undefined || this.disposed) return
    const tick = async (): Promise<void> => {
      if (this.schedulerBusy || this.disposed) return
      const settings = this.getSettings()
      if (!settings.enabled) return
      this.schedulerBusy = true
      try {
        for (const space of settings.spaces) {
          if (this.disposed) break
          await this.syncSpace(space.id).catch(() => {})
          if (!settings.autoMaintain) continue
          const { handle } = this.getHandle(space.id)
          // Never auto-wake an uninitialized blank memory space before the user starts it.
          const initialized = readMemoryText(handle.paths).trim().length > 0
            || handle.store.listSources().length > 0
            || handle.store.getKv(KV_MEMORY_INITIALIZED) === '1'
          if (!initialized) continue
          if (handle.driver?.isRunning()) continue
          const persistedLast = Number(handle.store.getKv(KV_LAST_AUTO_MAINTAIN_AT) ?? 0) || 0
          const lastAutoAt = Math.max(handle.lastAutoMaintainAt, persistedLast)
          const minIntervalMs = settings.maintainIntervalMinutes * 60_000
          if (Date.now() - lastAutoAt < minIntervalMs) continue
          await this.maintainSpace(space.id, { manual: false }).catch(() => {})
        }
      } finally {
        this.schedulerBusy = false
      }
    }

    const intervalMs = Math.max(60_000, this.getSettings().syncIntervalMinutes * 60_000)
    this.timer = setInterval(() => {
      void tick()
    }, intervalMs)
    if (typeof (this.timer as { unref?: () => void }).unref === 'function') {
      (this.timer as { unref: () => void }).unref()
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    for (const t of this.sessionSyncTimers.values()) clearTimeout(t)
    this.sessionSyncTimers.clear()
    const entries = [...this.handles.values()]
    this.handles.clear()
    for (const h of entries) {
      if (h.driver !== undefined) {
        try { await h.driver.dispose() } catch {}
      }
      try { h.store.close() } catch {}
    }
  }
}

function normalizeComparePath(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

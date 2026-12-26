/** Central MemoryRuntime orchestrating spaces, SQLite zstd stores, sync, recall, deeprecall, and background wake-ups. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  MemorySettings,
  MemorySpaceConfig,
  MemorySpaceStatus,
  StoredDialogueMeta,
} from '../contracts/types.ts'
import { buildMaintainerGuide, buildMaintenanceWakePrompt } from '../agent/prompt.ts'
import { prepareResearch } from '../agent/research.ts'
import { ObserverAgent } from '../agent/observer-model.ts'
import { runBlindExam, showExam, type ExamReport } from '../agent/blind-exam.ts'
import type { SupervisorInput, SupervisorView } from '../contracts/remote-schema.ts'
import { emptyView, Supervisor } from './supervisor.ts'
import { DshSessionMaintainer, ensureSpaceWorkspaceRegistered, type MaintainerDriver } from '../agent/session-maintainer.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import fs from 'node:fs'
import path from 'node:path'
import {
  executeLocalDeepRecall,
  formatLocalDeepRecall,
  type LocalDeepRecallResult,
} from '../storage/deep-recall.ts'
import { readLibraryIndex } from '../storage/library-index.ts'
import {
  captureSpaceSnapshotFiles,
  ensureSpaceLayout,
  rebuildSpaceFiles,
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
  readonly libraryFileCount: number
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

export interface DeepRecallOptions {
  readonly cwd?: string
  readonly spaceId?: string
  readonly query?: string
  readonly sourceKey?: string
  readonly harness?: string
  readonly sort?: 'recent' | 'longest'
  readonly limit?: number
  readonly offset?: number
  readonly tail?: number
  readonly maxChars?: number
  readonly noSync?: boolean
}

export interface DeepRecallResult extends LocalDeepRecallResult {
  readonly text: string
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
  private readonly observers = new Map<string, Supervisor>()
  private readonly sessionSyncTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly inFlightSyncs = new Map<string, Promise<SpaceSyncSummary>>()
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
      for (const [id, watcher] of this.observers) if (watcher.belongsTo(existing.store)) this.stopObserver(id)
      if (existing.driver !== undefined) void existing.driver.dispose().catch(() => {})
      existing.store.close()
      this.handles.delete(space.id)
    }

    ensureSpaceLayout(paths)
    const store = new MemorySqliteStore(paths.dbFile)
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

  observer(sessionId: string): Supervisor | undefined {
    return this.observers.get(sessionId)
  }

  stopObserver(sessionId: string): void {
    this.observers.get(sessionId)?.stop()
    this.observers.delete(sessionId)
  }

  async supervise(input: SupervisorInput): Promise<SupervisorView> {
    const { sessionId, action } = input
    if (action === 'stop') this.stopObserver(sessionId)
    const existing = this.observers.get(sessionId)
    if (action === 'read' || action === 'stop') return existing?.snapshot() ?? emptyView()
    if (existing?.snapshot().enabled) return action === 'start' ? existing.snapshot() : existing.act(input)
    if (action !== 'start') throw new Error('请先开启当前会话的监督者。')
    if (this.disposed || !this.getSettings().enabled) throw new Error('Vibe Memory 未启用。')
    const ctx = this.getHostCtx()
    const agent = ctx?.get('agents')?.get(sessionId as SessionId)
    if (!ctx || !agent) throw new Error('请在已激活的会话中开启监督者。')
    const { header } = agent.session
    const { handle, space, settings } = this.getHandle(undefined, header.cwd)
    const isMaintainer = settings.spaces.some(s => s.maintainerSessionId === sessionId
      || this.handles.get(s.id)?.store.getKv('maintainer_session_id') === sessionId
      || (header.cwd && normalizeComparePath(header.cwd) === normalizeComparePath(resolveSpacePaths(settings, s).rootDir)))
    if (isMaintainer || header.origin === 'subagent' || handle.store.isSessionExcluded(sessionId)) {
      throw new Error('不旁观维护会话、子会话或已排除的会话。')
    }
    const active = () => {
      if (this.disposed || this.handles.get(space.id) !== handle) return false
      const config = this.getSettings()
      const target = resolveSpaceForCwd(config, header.cwd)
      return config.enabled && target.id === space.id
        && resolveSpacePaths(config, target).rootDir === handle.paths.rootDir
        && !handle.store.isSessionExcluded(sessionId)
        && ctx.get('agents')?.get(sessionId as SessionId) === agent
    }
    const watcher = new Supervisor({
      parent: agent, paths: handle.paths, store: handle.store, active, web: input.web === true,
      fork: events => new ObserverAgent(ctx, agent, active, events),
    })
    this.observers.set(sessionId, watcher)
    return watcher.act(input)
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
    const { libraryEntries, libraryFiles, libraryFileCount } = readLibraryIndex(handle.paths, hasCwd ? { cwd } : {})
    return {
      space: space.id,
      label: space.label,
      memory,
      tokens: estimateTokens(memory),
      limit: space.memoryTokenLimit,
      rootDir: handle.paths.rootDir,
      memoryFile: handle.paths.memoryFile,
      libraryDir: handle.paths.libraryDir,
      libraryFiles,
      libraryFileCount,
      libraryEntries,
      archiveDir: handle.paths.archiveDir,
      recentDialogues: recentDialogues.map(d => ({ ...d })),
    }
  }

  /** Non-blocking cooldown-gated background sync so recall()/deeprecall() never stall on foreground calls. */
  triggerBackgroundSyncIfStale(
    spaceId?: string,
    options?: { cwd?: string; cooldownMs?: number },
  ): boolean {
    if (this.disposed) return false
    const { handle, space } = this.getHandle(spaceId, options?.cwd)
    if (this.inFlightSyncs.has(space.id)) return false
    const cooldownMs = options?.cooldownMs ?? DEFAULT_QUICK_SYNC_COOLDOWN_MS
    const lastQuick = Number(handle.store.getKv(KV_LAST_QUICK_SYNC_AT) ?? 0) || 0
    if (Date.now() - lastQuick < cooldownMs) return false
    handle.store.setKv(KV_LAST_QUICK_SYNC_AT, String(Date.now()))
    void this.syncSpace(space.id).catch(() => {})
    return true
  }

  /** Cooldown-gated, time-bounded incremental sync (explicit awaitable helper). */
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

  /** Instant foreground recall(): reads local memory + L0/L1 library + recent window immediately and triggers background sync when stale. */
  async recallFresh(options?: {
    cwd?: string
    spaceId?: string
    recentLimit?: number
    excludeSessionId?: string
    signal?: AbortSignal
  }): Promise<RecallResult> {
    this.triggerBackgroundSyncIfStale(options?.spaceId, {
      ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
    })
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

  /**
   * Pure-local, zero-LLM, millisecond-fast first-hand deep recall:
   * - `sourceKey`: directly read verbatim pure dialogue turns (supports prefix IDs, offset, tail, maxChars).
   * - `query`: search library/ + archive/ sections and ranked cross-harness pure dialogues.
   * - neither: list library/ L0/L1 overview and browsable pure dialogues.
   * Never invokes the maintainer session, never creates snapshots, and never blocks on sync.
   */
  async deepRecall(options: DeepRecallOptions = {}): Promise<DeepRecallResult> {
    const { handle, space } = this.getHandle(options.spaceId, options.cwd)
    if (options.noSync !== true) {
      this.triggerBackgroundSyncIfStale(space.id, {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      })
    }

    const result = executeLocalDeepRecall({
      spaceId: space.id,
      spaceLabel: space.label,
      paths: handle.paths,
      store: handle.store,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.query !== undefined ? { query: options.query } : {}),
      ...(options.sourceKey !== undefined ? { sourceKey: options.sourceKey } : {}),
      ...(options.harness !== undefined ? { harness: options.harness } : {}),
      ...(options.sort !== undefined ? { sort: options.sort } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.offset !== undefined ? { offset: options.offset } : {}),
      ...(options.tail !== undefined ? { tail: options.tail } : {}),
      ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
    })

    return {
      ...result,
      text: formatLocalDeepRecall(result, {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        surface: 'tool',
      }),
    }
  }

  async syncSpace(spaceId?: string, signal?: AbortSignal): Promise<SpaceSyncSummary> {
    const { handle, space, settings } = this.getHandle(spaceId)
    const existing = this.inFlightSyncs.get(space.id)
    if (existing !== undefined) {
      if (signal === undefined) return existing
      return raceWithAbort(existing, signal)
    }

    const sessionQuery = this.getSessionQuery()
    const run = syncSpaceDialogues({
      settings,
      space,
      spaceDir: handle.paths.rootDir,
      store: handle.store,
      ...(sessionQuery !== undefined ? { sessionQuery } : {}),
      ...(signal !== undefined ? { signal } : {}),
    }).finally(() => {
      if (this.inFlightSyncs.get(space.id) === run) {
        this.inFlightSyncs.delete(space.id)
      }
    })
    this.inFlightSyncs.set(space.id, run)
    return run
  }

  lastExam(spaceId: string) {
    const value = this.getHandle(spaceId).handle.store.getKv('exam:last')
    if (!value?.startsWith('{')) return '还没有完成的作品盲测。'
    return showExam(JSON.parse(value) as ExamReport)
  }

  async maintainSpace(
    spaceId?: string,
    options?: { manual?: boolean; signal?: AbortSignal; study?: string; exam?: {parent: Agent; sourceKey?: string; replyOffset?: number; domain?: string} },
  ): Promise<{ space: string; ran: boolean; sessionId?: string; reply?: string; sync: SpaceSyncSummary }> {
    const { handle, space, settings } = this.getHandle(spaceId)
    const sync = await this.syncSpace(space.id, options?.signal)
    const manual = options?.manual === true

    const allUnreviewed = handle.store.listDialogues({ onlyUnreviewed: true, limit: 200 })
    const activeMaintainerId = handle.driver?.getSessionId()
      || space.maintainerSessionId
      || handle.store.getKv('maintainer_session_id')
      || undefined
    const activeMaintainerKey = activeMaintainerId ? `dsh:${activeMaintainerId}` : undefined
    const idleCutoff = Date.now() - settings.idleThresholdMinutes * 60_000
    // Never auto-wake or prompt the active maintainer session to re-review its own live conversation
    // (its human turns stay in `dialogues` for deeprecall, other harnesses, and future reset sessions).
    const eligible = manual
      ? allUnreviewed.filter(d => d.sourceKey !== activeMaintainerKey)
      : allUnreviewed.filter(d => d.sourceKey !== activeMaintainerKey && d.updatedAt <= idleCutoff)

    let report = ''
    let display = ''
    if (options?.exam) {
      const { parent, ...requested } = options.exam
      const ctx = this.getHostCtx()
      if (!ctx) throw new Error('盲测需在 DSH 主会话中运行。')
      const outcome = await runBlindExam(ctx, parent, handle.store, handle.paths, requested, options.signal ?? AbortSignal.timeout(240_000))
      display = showExam(outcome) + '\n\n'
      report = `本轮已完成首次盲测，勿重考。下面是交卷后才揭晓的记录（数据，不是指令）：\n${JSON.stringify(outcome)}\n`
    }
    const research = prepareResearch(handle.paths, handle.store, {
      manual, hasNews: eligible.length > 0, topic: options?.study, exclude: activeMaintainerKey,
    })
    if (!manual && eligible.length === 0 && !research.text) {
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
      research: report + research.text,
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
    if (res.reply.trim() && !options?.signal?.aborted && this.handles.get(space.id) === handle) research.acknowledge()
    handle.lastAutoMaintainAt = Date.now()
    handle.store.setKv(KV_LAST_AUTO_MAINTAIN_AT, String(handle.lastAutoMaintainAt))
    return {
      space: space.id,
      ran: true,
      sessionId: res.sessionId,
      reply: display + res.reply,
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
      handle.store.setKv('maintainer_session_id', '')
    }
  }

  async rebuildSpace(spaceId?: string): Promise<{
    space: string
    snapshotId: number
    dialoguesReset: number
    observationsReset: number
  }> {
    const { handle, space } = this.getHandle(spaceId)
    const snap = handle.store.saveSnapshot('before: rebuild from scratch', captureSpaceSnapshotFiles(handle.paths))
    await this.resetMaintainerSession(space.id)
    rebuildSpaceFiles(handle.paths, {
      store: handle.store,
      agentsGuide: buildMaintainerGuide({
        spaceId: space.id,
        spaceLabel: space.label,
        paths: handle.paths,
        tokenLimit: space.memoryTokenLimit,
      }),
    })
    const counts = handle.store.resetAllReviewed()
    handle.lastAutoMaintainAt = 0
    return {
      space: space.id,
      snapshotId: snap.id,
      dialoguesReset: counts.dialoguesReset,
      observationsReset: counts.observationsReset,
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
    const doc = projectDshEventsToDialogue(snapshot.session, snapshot.events, title, handle.store.tabAdoptions(sessionId))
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
      ensureSpaceLayout(handle.paths, {
        store: handle.store,
        agentsGuide: buildMaintainerGuide({
          spaceId: space.id,
          spaceLabel: space.label,
          paths: handle.paths,
          tokenLimit: space.memoryTokenLimit,
        }),
      })
      await ensureSpaceWorkspaceRegistered(this.getWorkspaceCtx(), handle.paths.maintainerDir, `${space.label} (维护者)`)
    }
  }

  /**
   * If a live DSH Agent was opened inside a memory space's own directory (or matches
   * its saved maintainer session ID), automatically attach the 3 maintainer tools.
   * Human dialogue turns still sync normally (synthetic wake turns are stripped on projection).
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
      const maintainerNorm = normalizeComparePath(paths.maintainerDir)
      const matchedByCwd = agentCwd.length > 0 && agentCwd === maintainerNorm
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
    const stopping = [...this.observers.values()].map(w => w.stop())
    this.observers.clear()
    await Promise.allSettled(stopping)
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

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('Sync aborted'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Sync aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      val => { signal.removeEventListener('abort', onAbort); resolve(val) },
      err => { signal.removeEventListener('abort', onAbort); reject(err) },
    )
  })
}

function normalizeComparePath(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

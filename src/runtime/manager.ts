/** Central MemoryRuntime orchestrating spaces, SQLite zstd stores, sync, recall, deeprecall, and background wake-ups. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  MemorySettings,
  MemorySettingsPatch,
  MemorySpaceConfig,
  MemorySpaceStatus,
  StoredDialogueMeta,
} from '../contracts/types.ts'
import { buildMaintainerGuides, buildMemoryWakePrompt, buildSupervisorWakePrompt } from '../agent/prompt.ts'
import { KV_SUPERVISOR_SEEN_AT, prepareResearch } from '../agent/research.ts'
import { ObserverAgent } from '../agent/observer-model.ts'
import { runBlindExam, showExam, type ExamReport } from '../agent/blind-exam.ts'
import type { SupervisorInput, SupervisorView } from '../contracts/remote-schema.ts'
import { emptyView, Supervisor } from './supervisor.ts'
import { createSupervisorHost } from './supervisor-host.ts'
import {
  DshSessionMaintainer,
  ensureSpaceWorkspaceRegistered,
  maintainerSessionKey,
  maintainerWorkspaceLabel,
  type MaintainerDriver,
} from '../agent/session-maintainer.ts'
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
  MAINTAINER_ROLES,
  maintainerLayout,
  readBriefText,
  rebuildSpaceFiles,
  readMemoryText,
  readSupervisorText,
  resolveSpaceForCwd,
  resolveSpacePaths,
  restoreSpaceSnapshotFiles,
  writeBriefTextEnforced,
  writeExportCacheFile,
  writeMemoryTextEnforced,
  type BriefTarget,
  type MaintainerRole,
  type SpacePaths,
} from '../storage/space-fs.ts'
import { normalizeMemorySettings } from '../contracts/settings.ts'
import { writeSharedConfigPatch } from '../storage/shared-config.ts'
import {
  formatPureDialogueText,
  MemorySqliteStore,
  type DialogueSearchHit,
  type RecentDialogueWindowItem,
} from '../storage/sqlite-store.ts'
import { estimateTokens } from '../storage/tokens.ts'
import type { DialogueFilters } from '../contracts/types.ts'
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
  readonly recentDialogues: RecentDialogueWindowItem[]
}

export interface DeepRecallOptions extends DialogueFilters {
  readonly latest?: boolean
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
  readonly callerSessionId?: string
  readonly signal?: AbortSignal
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
  role: MaintainerRole
  space: MemorySpaceConfig
  getSpace: () => MemorySpaceConfig
  paths: SpacePaths
  store: MemorySqliteStore
}) => MaintainerDriver

const KV_LAST_AUTO_MAINTAIN_AT = 'last_auto_maintain_at'
const KV_LAST_AUTO_STUDY_AT = 'last_auto_study_at'
const KV_MEMORY_INITIALIZED = 'memory_initialized'
const DEFAULT_QUICK_SYNC_COOLDOWN_MS = 15_000
const DEFAULT_QUICK_SYNC_TIMEOUT_MS = 2_500

interface SpaceHandle {
  readonly id: string
  readonly paths: SpacePaths
  readonly store: MemorySqliteStore
  readonly getSpace: () => MemorySpaceConfig
  readonly drivers: Partial<Record<MaintainerRole, MaintainerDriver>>
  lastAutoMaintainAt: number
  lastRecall?: { at: number; caller: string | undefined }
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
  private schedulerWanted = false
  private schedulerBusy = false
  private disposed = false
  /** Settings changed from the settings page win over the host/shared layers for the rest of this process. */
  private overrides: Omit<MemorySettingsPatch, 'spaceId' | 'memoryTokenLimit'> = {}
  private readonly tokenLimitOverrides = new Map<string, number>()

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
    const base = options.getSettings
    this.getSettings = () => {
      const settings = base()
      if (!Object.keys(this.overrides).length && !this.tokenLimitOverrides.size) return settings
      return normalizeMemorySettings({
        ...settings,
        ...this.overrides,
        spaces: settings.spaces.map(s => this.tokenLimitOverrides.has(s.id)
          ? { ...s, memoryTokenLimit: this.tokenLimitOverrides.get(s.id)! } : s),
      })
    }
    this.getSessionQuery = options.getSessionQuery ?? (() => {
      return this.ctx?.get('sessionQuery') as unknown as SessionQueryLike | undefined
    })
    this.createMaintainer = options.createMaintainer ?? (({ role, space, getSpace, paths, store }) => {
      const hostCtx = this.getHostCtx()
      if (hostCtx === undefined) {
        throw new Error('Cannot create DshSessionMaintainer without a Cordis Context')
      }
      return new DshSessionMaintainer({
        ctx: hostCtx,
        role,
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

  /** Settings as the runtime uses them right now (host, shared config, then settings-page changes). */
  getEffectiveSettings(): MemorySettings {
    return this.getSettings()
  }

  /**
   * Apply settings-page changes now, persist them to the shared config and (inside DSH) the host profile,
   * and re-arm the scheduler. With `autoMaintain: false` the scheduler only syncs dialogues (zero tokens).
   */
  async updateSettings(patch: MemorySettingsPatch): Promise<MemorySettings> {
    const before = this.getSettings()
    const scalars: Omit<MemorySettingsPatch, 'spaceId' | 'memoryTokenLimit'> = {}
    for (const key of ['enabled', 'autoMaintain', 'syncIntervalMinutes', 'maintainIntervalMinutes', 'idleThresholdMinutes'] as const) {
      if (patch[key] !== undefined) (scalars as Record<string, unknown>)[key] = patch[key]
    }
    this.overrides = { ...this.overrides, ...scalars }
    if (patch.memoryTokenLimit !== undefined) {
      const target = this.resolveSpaceConfig(patch.spaceId !== undefined ? { spaceId: patch.spaceId } : {}).id
      this.tokenLimitOverrides.set(target, patch.memoryTokenLimit)
      patch = { ...patch, spaceId: target }
    }
    const after = this.getSettings()
    try { writeSharedConfigPatch(patch, after) } catch { /* The live change still applies. */ }
    const hostPatch: Record<string, unknown> = { ...scalars }
    if (patch.memoryTokenLimit !== undefined) {
      hostPatch.spaces = after.spaces
    }
    if (Object.keys(hostPatch).length) {
      const settingsService = this.ctx?.get('settings') as { update?: (ns: string, patch: object) => Promise<void> } | undefined
      try { await settingsService?.update?.('dsh-memory-preferences', hostPatch) } catch { /* Shared config still carries it. */ }
    }
    if (this.schedulerWanted && (before.syncIntervalMinutes !== after.syncIntervalMinutes || before.enabled !== after.enabled)) {
      this.stopScheduler()
      this.startScheduler()
    }
    return after
  }

  /** Read either brief (MEMORY.md or SUPERVISOR.md) with its token budget. */
  readBrief(spaceId: string, target: BriefTarget): { space: string; target: BriefTarget; content: string; tokens: number; limit: number } {
    const { handle, space } = this.getHandle(spaceId)
    const content = readBriefText(handle.paths, target)
    return { space: space.id, target, content, tokens: estimateTokens(content), limit: space.memoryTokenLimit }
  }

  /** Save either brief from the settings page, with a rollback snapshot first. */
  saveBrief(spaceId: string, target: BriefTarget, content: string): { tokens: number; limit: number; bytes: number } {
    const { handle, space } = this.getHandle(spaceId)
    handle.store.saveSnapshot(`before: manual edit ${target === 'supervisor' ? 'SUPERVISOR.md' : 'MEMORY.md'}`, captureSpaceSnapshotFiles(handle.paths))
    const res = writeBriefTextEnforced(handle.paths, target, content, space.memoryTokenLimit)
    return { tokens: res.tokens, limit: space.memoryTokenLimit, bytes: res.bytes }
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
      for (const driver of Object.values(existing.drivers)) void driver.dispose().catch(() => {})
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
      drivers: {},
      lastAutoMaintainAt: 0,
    }
    this.handles.set(space.id, handle)
    return { handle, space, settings }
  }

  private getDriver(handle: SpaceHandle, role: MaintainerRole): MaintainerDriver {
    const existing = handle.drivers[role]
    if (existing !== undefined) return existing
    const created = this.createMaintainer({
      role,
      space: handle.getSpace(),
      getSpace: handle.getSpace,
      paths: handle.paths,
      store: handle.store,
    })
    handle.drivers[role] = created
    return created
  }

  /** Session id of one maintainer, whether or not its driver is loaded. */
  private maintainerSessionId(handle: SpaceHandle, role: MaintainerRole): string | undefined {
    const loaded = handle.drivers[role]
    if (loaded !== undefined) return loaded.getSessionId()
    if (role === 'memory' && handle.getSpace().maintainerSessionId) return handle.getSpace().maintainerSessionId
    return handle.store.getKv(maintainerSessionKey(role)) || undefined
  }

  private maintainerSourceKeys(handle: SpaceHandle): string[] {
    return MAINTAINER_ROLES.flatMap(role => {
      const id = this.maintainerSessionId(handle, role)
      return id ? [`dsh:${id}`] : []
    })
  }

  observer(sessionId: string): Supervisor | undefined {
    return this.observers.get(sessionId)
  }

  stopObserver(sessionId: string, explicit = false): void {
    void this.observers.get(sessionId)?.stop(explicit)
    this.observers.delete(sessionId)
  }

  restoreObserver(agent: Agent): void {
    if (agent.session?.header.origin === 'subagent' || this.observers.has(agent.id)) return
    // Reattach before the next turn, even when the right panel is collapsed.
    void this.supervise({ sessionId: agent.id, action: 'read' }).catch(() => {})
  }

  async supervise(input: SupervisorInput): Promise<SupervisorView> {
    const { sessionId, action } = input
    if (action === 'stop') { this.stopObserver(sessionId, true); return emptyView() }
    const existing = this.observers.get(sessionId)
    if (existing) return action === 'start' ? existing.snapshot() : existing.act(input)
    if (this.disposed || !this.getSettings().enabled) {
      if (action === 'read') return emptyView()
      throw new Error('Vibe Memory 未启用。')
    }
    const ctx = this.getHostCtx()
    const agent = ctx?.get('agents')?.get(sessionId as SessionId)
    if (!ctx || !agent) {
      if (action === 'read') return emptyView()
      throw new Error('请在已激活的会话中开启监督者。')
    }
    const { header } = agent.session
    const { handle, space, settings } = this.getHandle(undefined, header.cwd)
    if (action !== 'start' && !handle.store.supervisorEnabled(sessionId)) {
      if (action === 'read' || action === 'draft') return emptyView()
      throw new Error('请先开启当前会话的监督者。')
    }
    const isMaintainer = settings.spaces.some(s => {
      const known = this.handles.get(s.id)
      if (s.maintainerSessionId === sessionId) return true
      if (known !== undefined && MAINTAINER_ROLES.some(role => this.maintainerSessionId(known, role) === sessionId)) return true
      if (!header.cwd) return false
      const cwd = normalizeComparePath(header.cwd)
      const spacePaths = resolveSpacePaths(settings, s)
      const maintainerRoot = normalizeComparePath(spacePaths.maintainerDir)
      return cwd === normalizeComparePath(spacePaths.rootDir) || cwd === maintainerRoot || cwd.startsWith(`${maintainerRoot}/`)
    })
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
      parent: agent, paths: handle.paths, store: handle.store, active, web: input.web,
      host: createSupervisorHost(ctx, agent),
      fork: (events, web) => new ObserverAgent(ctx, agent, active, events, web),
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

  /** Join a running import even during cooldown. A caller's deadline never cancels a shared import. */
  async syncSpaceIfStale(
    spaceId?: string,
    options?: { cwd?: string; callerSessionId?: string; cooldownMs?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<boolean> {
    if (this.disposed || options?.signal?.aborted) return false
    const { handle, space } = this.getHandle(spaceId, options?.cwd)
    const running = this.inFlightSyncs.get(space.id)
    const caller = options?.callerSessionId
    const last = handle.lastRecall
    if (!running && last && last.caller === caller
      && Date.now() - last.at < (options?.cooldownMs ?? DEFAULT_QUICK_SYNC_COOLDOWN_MS)) return false
    const deadline = AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_QUICK_SYNC_TIMEOUT_MS)
    const signal = options?.signal ? AbortSignal.any([deadline, options.signal]) : deadline
    try {
      const result = await raceWithAbort(running ?? this.syncSpace(space.id), signal)
      if (result.errors.length) return false
      handle.lastRecall = { caller, at: Date.now() }
      return true
    } catch {
      // Keep reads available while a slow extractor finishes, or if a source is unavailable.
      return false
    }
  }

  /** Refresh the recent window before reading it, within the foreground wait budget. */
  async recallFresh(options?: {
    cwd?: string
    spaceId?: string
    recentLimit?: number
    excludeSessionId?: string
    signal?: AbortSignal
  }): Promise<RecallResult> {
    await this.syncSpaceIfStale(options?.spaceId, {
      ...options,
      ...(options?.excludeSessionId !== undefined ? { callerSessionId: options.excludeSessionId } : {}),
    })
    options?.signal?.throwIfAborted()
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
   * Waits briefly for incremental sync, without waking a maintainer or creating snapshots.
   */
  async deepRecall(options: DeepRecallOptions = {}): Promise<DeepRecallResult> {
    if (!options.noSync) await this.syncSpaceIfStale(options.spaceId, options)
    options.signal?.throwIfAborted()
    const { handle, space } = this.getHandle(options.spaceId, options.cwd)

    const result = executeLocalDeepRecall({
      ...(options.latest !== undefined ? { latest: options.latest } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.since !== undefined ? { since: options.since } : {}),
      ...(options.until !== undefined ? { until: options.until } : {}),
      excludeSourceKeys: [...(options.excludeSourceKeys ?? []), ...(options.callerSessionId
        ? [`dsh:${options.callerSessionId}`, `dsh-supervisor:${options.callerSessionId}`] : [])],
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

  /** Memory maintenance can advance only the reviewed prefix of dialogues eligible at dispatch. */
  async maintainSpace(
    spaceId?: string,
    options?: { manual?: boolean; signal?: AbortSignal; synced?: SpaceSyncSummary },
  ): Promise<{ space: string; ran: boolean; sessionId?: string; reply?: string; sync: SpaceSyncSummary }> {
    const { handle, space, settings } = this.getHandle(spaceId)
    const sync = options?.synced ?? await this.syncSpace(space.id, options?.signal)
    const manual = options?.manual === true
    if (!manual) {
      const last = Math.max(handle.lastAutoMaintainAt, Number(handle.store.getKv(KV_LAST_AUTO_MAINTAIN_AT)) || 0)
      if (Date.now() - last < settings.maintainIntervalMinutes * 60_000) return { space: space.id, ran: false, sync }
    }

    const allUnreviewed = handle.store.listDialogues({ onlyUnreviewed: true, limit: 200 })
    // Never prompt a maintainer to re-review maintainer conversations (their human turns stay in
    // `dialogues` for deeprecall, other harnesses, and future reset sessions).
    const maintainerKeys = new Set(this.maintainerSourceKeys(handle))
    const idleCutoff = Date.now() - settings.idleThresholdMinutes * 60_000
    const eligible = allUnreviewed.filter(d => !maintainerKeys.has(d.sourceKey) && (manual || d.updatedAt <= idleCutoff))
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
    const prompt = buildMemoryWakePrompt({
      unreviewed: eligible,
      currentTokens: estimateTokens(currentMemory),
      tokenLimit: space.memoryTokenLimit,
      manual,
      hasPendingGuideUpstream: fs.existsSync(handle.paths.memoryAgentsUpstreamFile),
    })

    const res = await this.getDriver(handle, 'memory').runTurn({
      prompt,
      reviewLimits: new Map(eligible.map(d => [d.sourceKey, d.turnCount])),
      snapshotReason: manual ? 'manual memory maintenance' : `auto memory maintenance (${eligible.length} dialogues)`,
      ...(manual ? {} : { skipIfQueued: true }),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    })
    if (res.skipped === true) {
      return { space: space.id, ran: false, sync }
    }
    handle.lastAutoMaintainAt = Date.now()
    handle.store.setKv(KV_LAST_AUTO_MAINTAIN_AT, String(handle.lastAutoMaintainAt))
    return { space: space.id, ran: true, sessionId: res.sessionId, reply: res.reply, sync }
  }

  /**
   * Supervisor maintainer: researches how to imitate and align with the user. Its own cursors are
   * `observer_cases.reviewed_at`, the QUESTIONS.md rotation and `supervisor_seen_at`; it never consumes
   * `dialogues.reviewed_at`. Background wakes only research; supervisor/ is settled face to face.
   */
  async studySpace(
    spaceId?: string,
    options?: { manual?: boolean; signal?: AbortSignal; topic?: string; exam?: { parent: Agent; domain?: string } },
  ): Promise<{ space: string; ran: boolean; sessionId?: string; reply?: string }> {
    const { handle, space, settings } = this.getHandle(spaceId)
    const manual = options?.manual === true
    if (!manual) {
      const lastTry = Number(handle.store.getKv(KV_LAST_AUTO_STUDY_AT) ?? 0) || 0
      if (Date.now() - lastTry < settings.maintainIntervalMinutes * 60_000) return { space: space.id, ran: false }
    }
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
      manual, topic: options?.topic, exclude: this.maintainerSourceKeys(handle),
    })
    const material = report + research.text
    if (!manual && !material.trim()) return { space: space.id, ran: false }
    // Persist the attempt up front so an empty or failed reply never re-wakes on every sync tick.
    if (!manual) handle.store.setKv(KV_LAST_AUTO_STUDY_AT, String(Date.now()))
    const prompt = buildSupervisorWakePrompt({
      research: material.trim() || '没有新的对照记录或待核问题。如 ./QUESTIONS.md 里有已经不成立的问题可自行清理；无需改动则简短回复。',
      manual,
      hasPendingGuideUpstream: fs.existsSync(handle.paths.supervisorAgentsUpstreamFile),
    })
    const res = await this.getDriver(handle, 'supervisor').runTurn({
      prompt,
      snapshotReason: manual ? 'manual supervisor study' : 'auto supervisor study',
      ...(manual ? {} : { skipIfQueued: true }),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    })
    if (res.skipped === true) return { space: space.id, ran: false }
    if (res.reply.trim() && !options?.signal?.aborted && this.handles.get(space.id) === handle) research.acknowledge()
    return { space: space.id, ran: true, sessionId: res.sessionId, reply: display + res.reply }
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

  /** Reset one maintainer's session (or both). memory/, supervisor/, archive/ and the dialogue store are untouched. */
  async resetMaintainerSession(spaceId: string, role?: MaintainerRole): Promise<void> {
    const { handle } = this.getHandle(spaceId)
    for (const r of role ? [role] : MAINTAINER_ROLES) {
      const driver = handle.drivers[r]
      if (driver !== undefined) await driver.resetSession()
      else handle.store.setKv(maintainerSessionKey(r), '')
    }
    if (!role) handle.store.setKv('maintainer_session_id', '')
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
      guides: buildMaintainerGuides({
        spaceId: space.id,
        spaceLabel: space.label,
        paths: handle.paths,
        tokenLimit: space.memoryTokenLimit,
      }),
    })
    const counts = handle.store.resetAllReviewed()
    handle.store.setKv(KV_SUPERVISOR_SEEN_AT, '0')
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
    const maintainerSessionId = this.maintainerSessionId(handle, 'memory')
    const supervisorMaintainerSessionId = this.maintainerSessionId(handle, 'supervisor')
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
      ...(supervisorMaintainerSessionId ? { supervisorMaintainerSessionId } : {}),
      maintainerRunning: Object.values(handle.drivers).some(d => d.isRunning()),
      memoryMaintainerDir: handle.paths.memoryMaintainerDir,
      supervisorMaintainerDir: handle.paths.supervisorMaintainerDir,
      supervisorTokens: estimateTokens(readSupervisorText(handle.paths)),
      pendingPicksCount: handle.store.pendingPicksCount(),
      sources: handle.store.listSources(),
      snapshots: handle.store.listSnapshots(20),
    }
  }

  listSpacesStatus(): MemorySpaceStatus[] {
    const settings = this.getSettings()
    return settings.spaces.map(s => this.getSpaceStatus(s.id))
  }

  /** Ensure both maintainer directories and their mergeable AGENTS.md exist, and register both in DSH's sidebar. */
  async ensureWorkspacesRegistered(): Promise<void> {
    const settings = this.getSettings()
    for (const space of settings.spaces) {
      const { handle } = this.getHandle(space.id)
      ensureSpaceLayout(handle.paths, {
        store: handle.store,
        guides: buildMaintainerGuides({
          spaceId: space.id,
          spaceLabel: space.label,
          paths: handle.paths,
          tokenLimit: space.memoryTokenLimit,
        }),
      })
      for (const role of MAINTAINER_ROLES) {
        await ensureSpaceWorkspaceRegistered(this.getWorkspaceCtx(), maintainerLayout(handle.paths, role).dir, maintainerWorkspaceLabel(space.label, role))
      }
    }
  }

  /**
   * If a live DSH Agent was opened inside one maintainer's directory (or matches that maintainer's saved
   * session ID), attach that maintainer's tools. Human dialogue turns still sync normally.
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
      const existingHandle = this.handles.get(space.id)
      for (const role of MAINTAINER_ROLES) {
        const matchedByCwd = agentCwd.length > 0 && agentCwd === normalizeComparePath(maintainerLayout(paths, role).dir)
        const savedId = (role === 'memory' ? space.maintainerSessionId : undefined)
          || existingHandle?.store.getKv(maintainerSessionKey(role))
          || undefined
        if (!matchedByCwd && savedId !== agentId) continue
        const { handle } = this.getHandle(space.id)
        this.getDriver(handle, role).adoptAgent?.(agent)
        void this.syncSpace(space.id).catch(() => {})
        return true
      }
    }
    return false
  }

  startScheduler(): void {
    this.schedulerWanted = true
    if (this.timer !== undefined || this.disposed) return
    const tick = async (): Promise<void> => {
      if (this.schedulerBusy || this.disposed) return
      const settings = this.getSettings()
      if (!settings.enabled) return
      this.schedulerBusy = true
      try {
        for (const space of settings.spaces) {
          if (this.disposed) break
          const synced = await this.syncSpace(space.id).catch(() => undefined)
          if (!settings.autoMaintain || !synced || this.disposed) continue
          const { handle } = this.getHandle(space.id)
          // Never auto-wake an uninitialized blank memory space before the user starts it.
          const initialized = readMemoryText(handle.paths).trim().length > 0
            || handle.store.listSources().length > 0
            || handle.store.getKv(KV_MEMORY_INITIALIZED) === '1'
          if (!initialized) continue
          if (Object.values(handle.drivers).some(d => d.isRunning())) continue
          await this.maintainSpace(space.id, { manual: false, synced }).catch(() => {})
          if (this.disposed) break
          // At most one study a day unless the supervisor produced new comparisons to look at.
          await this.studySpace(space.id, { manual: false }).catch(() => {})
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

  private stopScheduler(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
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
      for (const driver of Object.values(h.drivers)) {
        try { await driver.dispose() } catch {}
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

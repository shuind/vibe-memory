/**
 * Session-backed maintainer drivers.
 *
 * Each maintainer IS a real persisted DSH Session: the memory maintainer runs in `<space>/maintainer/memory`
 * and the supervisor maintainer in `<space>/maintainer/supervisor`, each loading only its own AGENTS.md.
 * Background wakes and the sidebar chat are the same session, with the full host tool set, so the user can
 * open it any time, read what it did and keep talking. Any other harness opened in the same directory is an
 * equally valid maintainer.
 *
 * Anti-loop: human conversations inside maintainer sessions ARE synced to pure dialogues
 * (so deeprecall, reset sessions, and other harnesses never lose direct user calibration),
 * while synthetic plugin wake turns are stripped during dialogue projection and
 * maintenance skips the maintainer sessions' own keys.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, ModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type { MemorySpaceConfig } from '../contracts/types.ts'
import type { MaintainerRole, SpacePaths } from '../storage/space-fs.ts'
import { captureSpaceSnapshotFiles, ensureSpaceLayout, maintainerLayout } from '../storage/space-fs.ts'
import type { MemorySqliteStore } from '../storage/sqlite-store.ts'
import { extractTextBlocks } from '../sync/dsh-dialogue.ts'
import { buildMaintainerTools, scopeSupervisorStudy } from './maintainer-tools.ts'
import { buildMaintainerGuides, WAKE_HEADS } from './prompt.ts'

export const maintainerSessionKey = (role: MaintainerRole): string => `maintainer_session_id:${role}`
export const maintainerWorkspaceLabel = (spaceLabel: string, role: MaintainerRole): string =>
  `${spaceLabel} (${role === 'supervisor' ? '监督维护' : '记忆维护'})`

export interface MaintainerTurnRequest {
  readonly prompt: string
  readonly snapshotReason?: string
  readonly signal?: AbortSignal
  /** Wake-time turn counts. While this turn runs, mark_reviewed cannot acknowledge turns appended later. */
  readonly reviewLimits?: ReadonlyMap<string, number>
  /** Skip silently when the maintainer session is already busy or has pending queued turns (used for background wakes). */
  readonly skipIfQueued?: boolean
}

export interface MaintainerTurnResponse {
  readonly sessionId: string
  readonly reply: string
  readonly skipped?: boolean
}

export interface MaintainerDriver {
  readonly spaceId: string
  readonly role?: MaintainerRole
  getSessionId(): string | undefined
  isRunning(): boolean
  adoptAgent?(agent: Agent): void
  runTurn(request: MaintainerTurnRequest): Promise<MaintainerTurnResponse>
  resetSession(): Promise<void>
  dispose(): Promise<void>
}

/** SQLite releases the file lock on crash. No heartbeat or stale PID cleanup, and normal dialogue sync stays writable. */
export function acquireWorkerLock(paths: SpacePaths): DatabaseSync | undefined {
  fs.mkdirSync(paths.metaDir, { recursive: true })
  const db = new DatabaseSync(path.join(paths.metaDir, 'maintain.lock'))
  try {
    db.exec('BEGIN IMMEDIATE')
    return db
  } catch (error) {
    db.close()
    if ((error as NodeJS.ErrnoException & { errcode?: number }).errcode === 5) return undefined // SQLITE_BUSY
    throw error
  }
}

/** Driver backed by a real persisted DSH Session (`ctx.agents.create` / `resume`). */
export class DshSessionMaintainer implements MaintainerDriver {
  readonly spaceId: string
  readonly role: MaintainerRole
  private readonly ctx: Context
  private readonly getSpace: () => MemorySpaceConfig
  private readonly paths: SpacePaths
  private readonly store: MemorySqliteStore
  private readonly syncNow: ((signal?: AbortSignal) => Promise<unknown>) | undefined
  private handle: AgentHandle | undefined
  private running = false
  private reviewLimits: ReadonlyMap<string, number> | undefined

  constructor(options: {
    ctx: Context
    role?: MaintainerRole
    getSpace: () => MemorySpaceConfig
    paths: SpacePaths
    store: MemorySqliteStore
    syncNow?: (signal?: AbortSignal) => Promise<unknown>
  }) {
    this.ctx = options.ctx
    this.role = options.role ?? 'memory'
    this.getSpace = options.getSpace
    this.paths = options.paths
    this.store = options.store
    this.syncNow = options.syncNow
    this.spaceId = options.paths.id
  }

  private get sessionKey(): string {
    return maintainerSessionKey(this.role)
  }

  private get layout() {
    return maintainerLayout(this.paths, this.role)
  }

  getSessionId(): string | undefined {
    const space = this.getSpace()
    // A configured maintainer session id predates the split and pins the memory maintainer.
    if (this.role === 'memory' && space.maintainerSessionId) return space.maintainerSessionId
    return this.store.getKv(this.sessionKey) || undefined
  }

  isRunning(): boolean {
    return this.running
  }

  private ensureGuide(): void {
    if (fs.existsSync(this.layout.agentsFile)) {
      ensureSpaceLayout(this.paths)
      return
    }
    const space = this.getSpace()
    ensureSpaceLayout(this.paths, {
      store: this.store,
      guides: buildMaintainerGuides({
        spaceId: space.id,
        spaceLabel: space.label,
        paths: this.paths,
        tokenLimit: space.memoryTokenLimit,
      }),
    })
  }

  /** Adopt a live DSH Session opened directly by the user inside this maintainer's directory. */
  adoptAgent(agent: Agent): void {
    this.ensureGuide()
    this.store.setKv(this.sessionKey, String(agent.id))
    this.attachMaintainerCapabilities(agent.ctx)
  }

  async runTurn(request: MaintainerTurnRequest): Promise<MaintainerTurnResponse> {
    request.signal?.throwIfAborted()
    const lock = this.running ? undefined : acquireWorkerLock(this.paths)
    if (!lock) {
      if (request.skipIfQueued) return { sessionId: this.getSessionId() ?? '', reply: '', skipped: true }
      throw new Error('本空间已有维护任务在运行，请稍后再试。')
    }
    this.running = true
    let endStudy: (() => void) | undefined
    try {
      this.ensureGuide()
      const agent = await this.ensureLiveAgent(request.signal)
      const sessionId = String(agent.id)
      if (agent.inbox.nextTurn.length) await discardFailedAutoWake(agent, this.role)
      request.signal?.throwIfAborted()
      const space = this.getSpace()
      const choice = this.role === 'memory' ? space.memoryWakeModel : space.supervisorWakeModel
      const pinned = choice !== undefined && choice !== 'session'
      // Never interrupt the user chatting with this maintainer in the sidebar.
      if (request.skipIfQueued || this.role === 'supervisor' || pinned) {
        if (agent.status === 'running' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) {
          if (request.skipIfQueued) return { sessionId, reply: '', skipped: true }
          throw new Error('维护会话正在交流，请空闲后再试。')
        }
      }
      // Explicit wake choices override even a restored request header. Do not change the
      // global DSH selection or touch the other maintainer's session.
      const current = agent.model.current()
      if (pinned || !current) {
        const selection = maintainerModel(this.ctx, space, this.role)
        if (!selection) throw missingModel()
        if (current?.provider !== selection.provider || current.model !== selection.model
          || current.reasoningEffort !== selection.reasoningEffort) agent.model.select(selection)
      }
      if (request.snapshotReason) {
        this.store.saveSnapshot(request.snapshotReason, captureSpaceSnapshotFiles(this.paths))
      }
      this.reviewLimits = request.reviewLimits
      const startSeq = agent.session.seq
      const message = createUserMessage({
        content: [{ type: 'text', text: request.prompt }],
        source: { kind: 'user' },
      })
      if (this.role === 'supervisor') endStudy = scopeSupervisorStudy(agent, this.paths)
      if (typeof agent.followup === 'function') {
        agent.followup(message)
      } else if (typeof agent.send === 'function') {
        agent.send(message, 'next-turn', true)
      } else {
        agent.inbox.append('next-turn', message)
      }
      if (request.signal !== undefined) {
        await waitIdleWithAbort(agent, request.signal)
      } else {
        await agent.whenIdle()
      }
      // A failure before step/start returns this synthetic message to the queue.
      // It must not block future wakes or execute later without this turn's guards.
      if (agent.inbox.nextTurn.some(m => m.id === message.id)) agent.inbox.remove(message.id)
      const reply = maintainerReply(await agent.session.readEvents(startSeq), message.id)
      return { sessionId, reply }
    } finally {
      endStudy?.()
      this.reviewLimits = undefined
      this.running = false
      lock.close()
    }
  }

  async resetSession(): Promise<void> {
    if (this.handle !== undefined) {
      const h = this.handle
      this.handle = undefined
      try { await h.dispose() } catch {}
    }
    this.store.setKv(this.sessionKey, '')
  }

  async dispose(): Promise<void> {
    if (this.handle !== undefined) {
      const h = this.handle
      this.handle = undefined
      try { await h.dispose() } catch {}
    }
  }

  private async ensureLiveAgent(signal?: AbortSignal): Promise<Agent> {
    const agents = this.ctx.get('agents')
    if (agents === undefined) {
      throw new Error('DSH agents service is unavailable; cannot start maintainer session.')
    }

    const space = this.getSpace()
    const savedId = this.getSessionId()?.trim()

    // 1. Reuse an already-live agent scoped to this maintainer's directory (e.g. open in the sidebar).
    const expectedCwd = path.resolve(this.layout.dir).toLowerCase()
    const cwdOf = (a: unknown) => String((a as { session?: { header?: { cwd?: unknown } } })?.session?.header?.cwd ?? '')
    if (savedId) {
      const live = agents.get(savedId as SessionId)
      const liveCwd = cwdOf(live)
      if (live !== undefined && (!liveCwd || path.resolve(liveCwd).toLowerCase() === expectedCwd)) {
        this.attachMaintainerCapabilities(live.ctx)
        return live
      }
    }

    // Like DSH's session controller, supply a fallback on both create and resume.
    // AgentModel.current() prefers the session's pending selection or last request.
    const agentOptions = maintainerModel(this.ctx, space, this.role)
    const setup = (agentCtx: Context): void => {
      this.attachMaintainerCapabilities(agentCtx)
    }

    // 2. Resume the persisted maintainer session on disk (only if it still lives in this directory).
    if (savedId) {
      try {
        const handle = await agents.resume({
          resumeSessionId: savedId as SessionId,
          ...(agentOptions !== undefined ? { agentOptions } : {}),
          ...(signal !== undefined ? { signal } : {}),
          setup,
        })
        const resumedCwd = cwdOf(handle.agent)
        if (!resumedCwd || path.resolve(resumedCwd).toLowerCase() === expectedCwd) {
          this.handle = handle
          return handle.agent
        }
        try { await handle.dispose() } catch {}
      } catch {
        // Session was deleted or corrupted by the user: create a fresh one.
      }
    }

    // A restored session can carry its own selection, but a fresh one cannot.
    if (!agentOptions) throw missingModel()
    // Make this maintainer's directory visible in DSH's sidebar so opening it natively loads its own AGENTS.md.
    await ensureSpaceWorkspaceRegistered(this.ctx, this.layout.dir, maintainerWorkspaceLabel(space.label, this.role))

    // 3. Create a brand-new persisted DSH Session scoped to this maintainer's directory.
    const freshId = `${this.role}-${this.spaceId}-${randomUUID()}` as SessionId
    this.store.setKv(this.sessionKey, String(freshId))
    const handle = await agents.create({
      sessionId: freshId,
      meta: {
        cwd: this.layout.dir,
        ...(space.maintainerPreset !== undefined ? { agentPreset: space.maintainerPreset } : {}),
      },
      agentOptions,
      ...(signal !== undefined ? { signal } : {}),
      setup,
    })
    this.handle = handle
    return handle.agent
  }

  private attachMaintainerCapabilities(agentCtx: Context): void {
    const markerKey = '__dshMemoryMaintainerAttached__'
    const bag = agentCtx as unknown as Record<string, unknown>
    if (bag[markerKey] === true) return
    bag[markerKey] = true

    // Zero system-prompt injection: the session reads its own AGENTS.md natively from its cwd.
    // Keep the full host tool set; only hide foreground recall/deeprecall and add this role's tools.
    const tools = agentCtx.get('tools')
    if (tools !== undefined) {
      if (typeof tools.restrict === 'function') {
        tools.restrict({ deny: ['recall', 'deeprecall'] })
      }
      if (typeof tools.register === 'function') {
        for (const def of buildMaintainerTools({
          host: this.ctx,
          role: this.role,
          paths: this.paths,
          store: this.store,
          getTokenLimit: () => this.getSpace().memoryTokenLimit,
          getReviewLimits: () => this.reviewLimits,
          ...(this.syncNow !== undefined ? { syncNow: this.syncNow } : {}),
        })) {
          try {
            tools.register(def)
          } catch {
            // Already registered on this live agent context.
          }
        }
      }
    }
  }
}

export async function ensureSpaceWorkspaceRegistered(
  ctx: Context | undefined,
  dir: string,
  label: string,
): Promise<void> {
  if (ctx === undefined) return
  const registry = (ctx as unknown as {
    get?: (key: string) => { create?: (path: string, title?: string) => Promise<unknown> } | undefined
  }).get?.('workspaceRegistry')
  if (registry === undefined || typeof registry.create !== 'function') return
  try {
    await registry.create(dir, `记忆 · ${label}`)
  } catch {
    // Non-fatal: workspace registration is optional on headless/test hosts.
  }
}

export function defaultModel(ctx: Context): ModelSelection | undefined {
  const defaults = (ctx as unknown as {
    get(key: 'agentDefaultModel'): { currentSelection(): ModelSelection } | undefined
  }).get('agentDefaultModel')?.currentSelection()
  return defaults?.provider?.trim() && defaults.model?.trim() ? defaults : undefined
}

function maintainerModel(ctx: Context, space: MemorySpaceConfig, role: MaintainerRole): ModelSelection | undefined {
  const choice = role === 'memory' ? space.memoryWakeModel : space.supervisorWakeModel
  if (choice === 'default') return defaultModel(ctx)
  if (typeof choice === 'object') return {
    provider: choice.provider, model: choice.model,
    ...(choice.reasoningEffort ? { reasoningEffort: ReasoningEffortId(choice.reasoningEffort) } : {}),
  }
  // Keep provider/model atomic: never send work to a hybrid of two unrelated routes.
  const { maintainerProvider: provider, maintainerModel: model, maintainerEffort } = space
  if (provider || model) {
    if (!provider || !model) return undefined
    return { provider, model, ...(maintainerEffort ? { reasoningEffort: ReasoningEffortId(maintainerEffort) } : {}) }
  }
  const defaults = defaultModel(ctx)
  if (!defaults) return undefined
  return maintainerEffort ? { ...defaults, reasoningEffort: ReasoningEffortId(maintainerEffort) } : defaults
}

function missingModel(): Error {
  return new Error('维护会话缺少模型。请成对配置 maintainerProvider 和 maintainerModel，或将两者都留空并在 DSH 选择默认模型。')
}

/** Recover pre-fix sessions only when the log proves this exact auto wake was returned. */
async function discardFailedAutoWake(agent: Agent, role: MaintainerRole): Promise<void> {
  const { inbox, session } = agent
  const [queued] = inbox.nextTurn
  if (agent.status !== 'idle' || !queued || inbox.nextTurn.length !== 1 || inbox.nextStep.length) return
  const { auto, marker } = WAKE_HEADS[role]
  const text = extractTextBlocks(queued.content)
  if (!text.startsWith(`${auto}\n`) || !text.includes(marker)) return

  const seq = session.seq
  const tail = await session.readEvents(SessionLogOffset(Math.max(0, seq - 12)))
  if (seq !== session.seq || agent.status !== 'idle') return
  const index = tail.findLastIndex(e => e.type === 'turn/end')
  const end = tail[index]
  const returned = tail[index - 1]
  if (end?.type !== 'turn/end' || end.data.reason.kind !== 'error'
    || !end.data.reason.error.message.includes('has no provider/model')) return
  if (returned?.type === 'agent/inbox/spliced' && returned.data.target === 'next-turn'
    && returned.data.inserted.some(m => m.id === queued.id && extractTextBlocks(m.content) === text)) {
    inbox.remove(queued.id)
  }
}

async function waitIdleWithAbort(agent: Agent, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    agent.cancel({ kind: 'user' })
    throw new Error('Maintainer turn aborted')
  }
  const onAbort = () => {
    try { agent.cancel({ kind: 'user' }) } catch {}
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    await agent.whenIdle()
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  if (signal.aborted) throw new Error('Maintainer turn aborted')
}

function maintainerReply(events: readonly SessionEvent[], messageId: string): string {
  // whenIdle also resolves on failure and can include a later sidebar turn. A pre-step
  // failure writes turn/end before the wake was even admitted as a user/message.
  const wake = events.findIndex(e => e.type === 'user/message' && e.data.id === messageId)
  const end = events.slice(wake + 1).find(e => e.type === 'turn/end')
  const reason = end?.data.reason
  if (reason?.kind === 'error') throw new Error(`维护会话失败：${reason.error.message}`)
  if (wake < 0 || !end || reason?.kind !== 'completed') {
    throw new Error(`维护会话未完成：${wake < 0 ? '唤醒消息未送达' : reason?.kind ?? '缺少结束事件'}`)
  }
  const replies: string[] = []
  for (const ev of events) {
    if (ev.type === 'assistant/message' && ev.data.turn === end.data.turn) {
      const text = extractTextBlocks(ev.data.message.content)
      if (text.length > 0) replies.push(text)
    }
  }
  return replies.join('\n\n').trim()
}

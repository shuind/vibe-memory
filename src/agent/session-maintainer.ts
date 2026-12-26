/**
 * Session-backed Maintenance Agent driver.
 *
 * The Maintenance Agent IS a real persisted DSH Session scoped to the memory space's
 * directory (`cwd = space.rootDir`). Users can inspect it directly in DSH, switch its
 * model/effort natively, chat with it, or reset/delete it anytime without losing memory.
 *
 * Anti-loop: human conversations inside maintainer sessions ARE synced to pure dialogues
 * (so deeprecall, reset sessions, and other harnesses never lose direct user calibration),
 * while synthetic plugin wake turns are stripped during dialogue projection and
 * `maintainSpace` skips the active maintainer session's own key.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AgentOptions } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { MemorySpaceConfig } from '../contracts/types.ts'
import type { SpacePaths } from '../storage/space-fs.ts'
import { captureSpaceSnapshotFiles, ensureSpaceLayout } from '../storage/space-fs.ts'
import type { MemorySqliteStore } from '../storage/sqlite-store.ts'
import { extractTextBlocks } from '../sync/dsh-dialogue.ts'
import { buildMaintainerTools } from './maintainer-tools.ts'
import { buildMaintainerGuide } from './prompt.ts'

const KV_MAINTAINER_SESSION_ID = 'maintainer_session_id'

export interface MaintainerTurnRequest {
  readonly prompt: string
  readonly snapshotReason?: string
  readonly signal?: AbortSignal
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
  getSessionId(): string | undefined
  isRunning(): boolean
  adoptAgent?(agent: Agent): void
  runTurn(request: MaintainerTurnRequest): Promise<MaintainerTurnResponse>
  resetSession(): Promise<void>
  dispose(): Promise<void>
}

/** Driver backed by a real persisted DSH Session (`ctx.agents.create` / `resume`). */
export class DshSessionMaintainer implements MaintainerDriver {
  readonly spaceId: string
  private readonly ctx: Context
  private readonly getSpace: () => MemorySpaceConfig
  private readonly paths: SpacePaths
  private readonly store: MemorySqliteStore
  private readonly syncNow: ((signal?: AbortSignal) => Promise<unknown>) | undefined
  private handle: AgentHandle | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private running = false

  constructor(options: {
    ctx: Context
    getSpace: () => MemorySpaceConfig
    paths: SpacePaths
    store: MemorySqliteStore
    syncNow?: (signal?: AbortSignal) => Promise<unknown>
  }) {
    this.ctx = options.ctx
    this.getSpace = options.getSpace
    this.paths = options.paths
    this.store = options.store
    this.syncNow = options.syncNow
    this.spaceId = options.paths.id
  }

  getSessionId(): string | undefined {
    const space = this.getSpace()
    return space.maintainerSessionId ?? this.store.getKv(KV_MAINTAINER_SESSION_ID)
  }

  isRunning(): boolean {
    return this.running
  }

  /** Adopt a live DSH Session opened directly by the user inside this memory space workspace. */
  adoptAgent(agent: Agent): void {
    const id = String(agent.id)
    const space = this.getSpace()
    if (!fs.existsSync(this.paths.agentsFile)) {
      ensureSpaceLayout(this.paths, {
        store: this.store,
        agentsGuide: buildMaintainerGuide({
          spaceId: space.id,
          spaceLabel: space.label,
          paths: this.paths,
          tokenLimit: space.memoryTokenLimit,
        }),
      })
    } else {
      ensureSpaceLayout(this.paths)
    }
    this.store.setKv(KV_MAINTAINER_SESSION_ID, id)
    this.attachMaintainerCapabilities(agent.ctx)
  }

  async runTurn(request: MaintainerTurnRequest): Promise<MaintainerTurnResponse> {
    const run = async (): Promise<MaintainerTurnResponse> => {
      this.running = true
      try {
        const space = this.getSpace()
        if (!fs.existsSync(this.paths.agentsFile)) {
          ensureSpaceLayout(this.paths, {
            store: this.store,
            agentsGuide: buildMaintainerGuide({
              spaceId: space.id,
              spaceLabel: space.label,
              paths: this.paths,
              tokenLimit: space.memoryTokenLimit,
            }),
          })
        } else {
          ensureSpaceLayout(this.paths)
        }
        if (request.snapshotReason) {
          this.store.saveSnapshot(request.snapshotReason, captureSpaceSnapshotFiles(this.paths))
        }
        const agent = await this.ensureLiveAgent(request.signal)
        const sessionId = String(agent.id)
        if (request.skipIfQueued === true) {
          const pendingNextTurn = Array.isArray(agent.inbox?.nextTurn) ? agent.inbox.nextTurn.length : 0
          if (agent.status === 'running' || pendingNextTurn > 0) {
            return { sessionId, reply: '', skipped: true }
          }
        }
        const startSeq = readSessionSeq(agent)

        const message = createUserMessage({
          content: [{ type: 'text', text: request.prompt }],
          source: { kind: 'user' },
        })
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

        const reply = await extractLatestAssistantReply(agent, startSeq)
        return { sessionId, reply }
      } finally {
        this.running = false
      }
    }

    const next = this.queue.then(run, run)
    this.queue = next.catch(() => {})
    return next
  }

  async resetSession(): Promise<void> {
    if (this.handle !== undefined) {
      const h = this.handle
      this.handle = undefined
      try { await h.dispose() } catch {}
    }
    this.store.setKv(KV_MAINTAINER_SESSION_ID, '')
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

    // 1. Reuse already-live agent if present in ctx.agents and already scoped to maintainerDir.
    const expectedCwd = path.resolve(this.paths.maintainerDir).toLowerCase()
    if (savedId) {
      const live = agents.get(savedId as SessionId)
      const liveCwd = String((live as unknown as { session?: { header?: { cwd?: unknown } } })?.session?.header?.cwd ?? '')
      if (live !== undefined && (!liveCwd || path.resolve(liveCwd).toLowerCase() === expectedCwd)) {
        this.attachMaintainerCapabilities(live.ctx)
        return live
      }
    }

    const agentOptions = buildAgentOptions(space)
    const setup = (agentCtx: Context): void => {
      this.attachMaintainerCapabilities(agentCtx)
    }

    // 2. Try resuming the persisted maintainer session on disk (only if its cwd is already maintainerDir).
    if (savedId) {
      try {
        const handle = await agents.resume({
          resumeSessionId: savedId as SessionId,
          ...(agentOptions !== undefined ? { agentOptions } : {}),
          ...(signal !== undefined ? { signal: signal } : {}),
          setup,
        })
        const resumedCwd = String((handle.agent as unknown as { session?: { header?: { cwd?: unknown } } })?.session?.header?.cwd ?? '')
        if (!resumedCwd || path.resolve(resumedCwd).toLowerCase() === expectedCwd) {
          this.handle = handle
          return handle.agent
        }
        try { await handle.dispose() } catch {}
      } catch {
        // Session was deleted or corrupted by user — seamlessly create a fresh one!
      }
    }

    // Ensure `<space>/maintainer` appears in DSH's sidebar workspace list so opening it natively loads `maintainer/AGENTS.md`.
    await ensureSpaceWorkspaceRegistered(this.ctx, this.paths.maintainerDir, `${space.label} (维护者)`)

    // 3. Create a brand-new persisted DSH Session scoped to `<space>/maintainer`.
    const freshId = `memory-${this.spaceId}-${randomUUID()}` as SessionId
    this.store.setKv(KV_MAINTAINER_SESSION_ID, String(freshId))

    const handle = await agents.create({
      sessionId: freshId,
      meta: {
        cwd: this.paths.maintainerDir,
        ...(space.maintainerPreset !== undefined ? { agentPreset: space.maintainerPreset } : {}),
      },
      ...(agentOptions !== undefined ? { agentOptions } : {}),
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

    // Zero system-prompt injection: DSH (like Codex, Claude Code, Antigravity, Pi, Cursor)
    // reads `<space>/AGENTS.md` natively from `cwd = space.rootDir`.
    // Mount maintenance-only tools and hide foreground recall/deeprecall.
    const tools = agentCtx.get('tools')
    if (tools !== undefined) {
      if (typeof tools.restrict === 'function') {
        tools.restrict({ deny: ['recall', 'deeprecall'] })
      }
      if (typeof tools.register === 'function') {
        for (const def of buildMaintainerTools({
          host: this.ctx,
          paths: this.paths,
          store: this.store,
          getTokenLimit: () => this.getSpace().memoryTokenLimit,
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

function buildAgentOptions(space: MemorySpaceConfig): AgentOptions | undefined {
  const opts: AgentOptions = {}
  let hasAny = false
  if (space.maintainerProvider) {
    opts.provider = space.maintainerProvider
    hasAny = true
  }
  if (space.maintainerModel) {
    opts.model = space.maintainerModel
    hasAny = true
  }
  if (space.maintainerEffort) {
    opts.reasoningEffort = ReasoningEffortId(space.maintainerEffort)
    hasAny = true
  }
  return hasAny ? opts : undefined
}

function readSessionSeq(agent: Agent): number {
  const session = agent.session as unknown as { seq?: number; events?: readonly unknown[] } | undefined
  if (typeof session?.seq === 'number') return session.seq
  if (Array.isArray(session?.events)) return session.events.length
  return 0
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

async function extractLatestAssistantReply(agent: Agent, afterSeq: number): Promise<string> {
  type EventLike = { seq?: number; type?: string; data?: { message?: { content?: unknown } } }
  const session = agent.session as unknown as {
    readEvents?: (fromSeq?: number) => Promise<readonly EventLike[]>
    snapshotEvents?: (fromSeq?: number) => readonly EventLike[]
    events?: readonly EventLike[]
  } | undefined

  let events: readonly EventLike[] = []
  if (typeof session?.readEvents === 'function') {
    try {
      events = await session.readEvents(afterSeq)
    } catch {}
  }
  if (events.length === 0 && typeof session?.snapshotEvents === 'function') {
    try {
      events = session.snapshotEvents(afterSeq)
    } catch {}
  }
  if (events.length === 0 && Array.isArray(session?.events)) {
    events = session.events.filter((ev, idx) => (typeof ev.seq === 'number' ? ev.seq : idx) >= afterSeq)
  }

  const replies: string[] = []
  for (const ev of events) {
    if (ev.type === 'assistant/message') {
      const text = extractTextBlocks(ev.data?.message?.content)
      if (text.length > 0) replies.push(text)
    }
  }
  return replies.join('\n\n').trim()
}

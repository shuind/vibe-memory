import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { buildForkSeed, buildSessionHeader, checkSessionLog, SessionId, SessionLogOffset, type SessionEvent } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc'
import { extractTextBlocks, isHumanUserMessage } from '../sync/dsh-dialogue.ts'
import { installObserverActions, type ObserverActions } from './observer-actions.ts'
import { restrictObserverTools, sdkHint } from './observer-tools.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'vibe-memory-observation': { kind: 'vibe-memory-observation'; form: 'notice'; summary: string }
  }
}

/** Optional host service: the adapter owns transport affinity, never the DSH log or the fork's tool scope. */
interface CodexForkHost {
  get(key: 'openaiCodexForkCache'): { attach(observer: Agent, parent: Agent): void } | undefined
}

/** One frozen parent prefix plus a private tail, or an entirely blank exam. */
export class ObserverAgent {
  private handle: AgentHandle | undefined
  private ended = false
  private pending: Promise<unknown> = Promise.resolve()
  private steps = 0
  private progress: ((tool: string) => void) | undefined
  private actions?: ObserverActions
  private sending = false
  private driving = false
  private readonly ctx: Context
  private readonly parent: Agent
  private readonly seed: readonly SessionEvent[] | 'exam'
  private readonly active: () => boolean

  constructor(ctx: Context, parent: Agent, active: () => boolean, seed: readonly SessionEvent[] | 'exam') {
    this.ctx = ctx
    this.parent = parent
    this.seed = seed
    this.active = active
  }

  run(prompt: string, signal: AbortSignal, progress?: (tool: string) => void): Promise<string> {
    // Abort does not imply idle. A replacement may start only after the old driver has drained.
    const next = this.pending.then(() => this.turn(prompt, signal, progress))
    this.pending = next.catch(() => {})
    return next
  }

  async runWithActions(prompt: string, signal: AbortSignal, progress: (tool: string) => void, input: readonly UserMessage[]) {
    const next = this.pending.then(async () => {
      const text = await this.turn(prompt, signal, progress, input)
      return this.actions!.finish(text)
    })
    this.pending = next.catch(() => {})
    return next
  }

  /** Attach a real, non-persisted side Session without spending a model turn. */
  async open(signal: AbortSignal, receive?: (message: UserMessage) => void): Promise<SessionId> {
    signal.throwIfAborted()
    const agents = this.ctx.get('agents')
    const service = this.ctx.get('sessionData')
    const parent = this.parent
    const live = () => !this.ended && this.active() && agents?.get(parent.id) === parent
    if (!agents?.createFromData || !service) throw new Error('监督者需要支持内存会话的 DSH 宿主。')
    if (!live()) throw new Error('主会话已离线或监督者已停止。')
    const route = parent.model.current()
    if (!route) throw new Error('主会话尚未选择模型。')
    if (!this.handle) {
      const blind = this.seed === 'exam'
      const events = blind ? [] : this.seed
      const boundary = events.at(-1)?.seq
      const seed = boundary === undefined ? [] : buildForkSeed(events, boundary)
      const id = SessionId(`vibe-${blind ? 'exam' : 'observer'}-${randomUUID()}`)
      const { cwd, delegationDepth } = parent.session.header
      const presets = (this.ctx as unknown as { get(key: 'agentPresets'): {
        composeFrom(child: Context, source: Context): void
        composedPreset?(source: Context): string | undefined
      } | undefined }).get('agentPresets')
      const agentPreset = blind ? undefined : presets?.composedPreset?.(parent.ctx) ?? parent.session.header.agentPreset
      const header = buildSessionHeader(id, {
        origin: blind ? 'subagent' : 'side', parentSession: parent.id, delegationDepth: (delegationDepth ?? 0) + 1,
        isSeeded: boundary !== undefined,
        ...(!blind && cwd !== undefined ? { cwd } : {}), ...(agentPreset ? { agentPreset } : {}),
      })
      // Marker and synthetic open-turn closers belong to the child, not the inherited cut.
      const log = checkSessionLog(id, header, seed, SessionLogOffset(events.length), 'snapshot')
      const data = new ArraySessionData(log, service)
      const handle = await agents.createFromData(data, {
        agentOptions: { ...route }, signal,
        setup: child => {
          if (blind) {
            // No preset, workspace, tool root, parent transcript, or access to current memory.
            const tools = child.get('tools')!
            tools.restrict({ allow: [] })
            tools.setRoot({ get: () => undefined, getAll: () => [], include: () => () => {},
              register: () => { throw new Error('盲测会话禁用工具。') } })
            tools.guard(() => '盲测会话禁用工具。')
          } else {
            presets?.composeFrom(child, parent.ctx)
            if (receive) this.actions = installObserverActions(child)
            restrictObserverTools(child)
            // The embedded composer targets this child, never the parent. Transfer the
            // admitted blocks to a new fork before the old driver can claim them.
            child.on('agent/inbox/inserted', ({ agent, message }) => {
              if (agent.id !== id || this.sending || !isHumanUserMessage(message)) return
              if (!agent.inbox.remove(message.id)) return
              queueMicrotask(() => { if (live()) receive?.(message) })
            })
          }
          child.on('agent/pre-step', async ({ agent }, next) => {
            const decision = await next()
            if (agent.id === id && (!live() || !this.driving || ++this.steps > (blind ? 1 : 8))) return { kind: 'reject' as const }
            return decision
          })
          child.on('session/event', (session, event) => {
            if (session.id === id && (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start')) {
              this.progress?.(event.data.name)
            }
          })
        },
      })
      if (!live() || signal.aborted) {
        await handle.dispose()
        signal.throwIfAborted()
        throw new Error('监督者已停止。')
      }
      if (!blind && boundary !== undefined && route.provider === 'openai-codex') {
        try {
          (this.ctx as unknown as CodexForkHost).get('openaiCodexForkCache')?.attach(handle.agent, parent)
        } catch (error) {
          await handle.dispose()
          throw error
        }
      }
      this.handle = handle
      // A durable inbox splice in the inherited prefix is evidence, not work
      // for the observer. Only discard pending items in the child's projection.
      const { inbox } = handle.agent
      for (const msg of [...inbox.nextStep, ...inbox.nextTurn]) inbox.remove(msg.id)
    }
    return this.handle.agent.id
  }

  private async turn(prompt: string, signal: AbortSignal, progress?: (tool: string) => void, input: readonly UserMessage[] = []) {
    await this.open(signal)
    signal.throwIfAborted()
    const route = this.parent.model.current()
    const agents = this.ctx.get('agents')
    if (!this.handle || !route || !agents) throw new Error('监督者已停止。')
    const { agent } = this.handle
    if (this.seed === 'exam' && this.steps > 0) throw new Error('每份考卷必须启用全新的子会话。')
    if (agents.get(agent.id) !== agent || agent.status !== 'idle') throw new Error('旁观会话已不可用，请重新开启。')
    const selected = agent.model.current()
    if (selected?.provider !== route.provider || selected.model !== route.model
      || selected.reasoningEffort !== route.reasoningEffort) agent.model.select(route)
    const start = agent.session.seq
    this.steps = 0
    this.progress = progress
    const cancel = () => { try { agent.cancel({ kind: 'user' }) } catch { /* disposed by host */ } }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      const text = this.seed === 'exam' ? prompt : sdkHint(agent) + prompt
      this.actions?.reset()
      this.driving = this.sending = true
      try {
        const context = createUserMessage({ source: this.seed === 'exam' ? { kind: 'user' } : {
          kind: 'vibe-memory-observation', form: 'notice', summary: input.length ? '监督者 · 私聊上下文' : '监督者 · 查看主会话',
        }, content: [{ type: 'text', text }] })
        if (input.length) {
          agent.inject(context)
          for (const earlier of input.slice(0, -1)) agent.inject(earlier)
          agent.followup(input.at(-1)!)
        } else agent.followup(context)
      } finally { this.sending = false }
      await agent.whenIdle()
      signal.throwIfAborted()
      const events = await agent.session.readEvents(start)
      signal.throwIfAborted()
      const end = events.findLast(e => e.type === 'turn/end')
      const last = events.findLast(e => e.type === 'assistant/message')
      if (this.seed === 'exam' && this.steps > 1) throw new Error('盲测子会话不能调用工具。')
      if (this.steps > 8) throw new Error('本次已达 8 步，未取得完整判断。')
      if (end?.data.reason.kind === 'error') {
        const { error } = end.data.reason
        throw Object.assign(new Error(`监督者请求失败：${error.message}`), {
          code: error.code, status: error.status, providerRetryAfterMs: error.providerRetryAfterMs,
        })
      }
      if (end?.data.reason.kind !== 'completed' || !last || last.data.turn !== end.data.turn)
        throw new Error(`监督者未完成这一轮：${end?.data.reason.kind ?? '缺少结束事件'}`)
      return extractTextBlocks(last.data.message.content)
    } finally {
      this.driving = false
      this.progress = undefined
      signal.removeEventListener('abort', cancel)
    }
  }

  async dispose() {
    this.ended = true
    const handle = this.handle
    this.handle = undefined
    await handle?.dispose()
    await this.pending
  }
}

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { observe, privatePrompt, toolSummary } from '../agent/observe.ts'
import type { ObserverAgent } from '../agent/observer-model.ts'
import { SUPERVISOR_AUTO_LIMIT, type SupervisorInput, type SupervisorView } from '../contracts/remote-schema.ts'
import type { SpacePaths } from '../storage/space-fs.ts'
import { adoptionLabel, type MemorySqliteStore, type ObserverCase } from '../storage/sqlite-store.ts'
import { extractTextBlocks, isHumanUserMessage, isSyntheticPluginPrompt, SUPERVISOR_LABEL, SUPERVISOR_SOURCE } from '../sync/dsh-dialogue.ts'

export const emptyView = (): SupervisorView => ({
  enabled: false, busy: false, web: false, auto: false, sent: 0, limit: SUPERVISOR_AUTO_LIMIT, canAsk: false,
  research: '', activity: '', observation: '', suggestion: '', error: '', updatedAt: 0, history: [],
})

type Forecast = Omit<ObserverCase, 'replySeq' | 'reply' | 'repliedAt' | 'replySource'>
interface ObserverOptions {
  parent: Agent
  paths: SpacePaths
  store: MemorySqliteStore
  web: boolean
  fork: (events: readonly SessionEvent[]) => ObserverAgent
  active: () => boolean
}

/** Only the last public judgment can pair with a real reply. A private tail never becomes a seed. */
export class Supervisor {
  private readonly view = { ...emptyView(), enabled: true }
  private request: { controller: AbortController; privateChat: boolean } | undefined
  private child: ObserverAgent | undefined
  private readonly retiring = new Set<Promise<void>>()
  private readonly queued = new Set<UserMessage['id']>()
  private timer: ReturnType<typeof setInterval> | undefined
  private forecast: Forecast | undefined
  private tab?: { suggestionAt: number; text: string; messageId?: UserMessage['id'] }
  private completed = false
  private owned: UserMessage | undefined
  private note = ''
  private feedback = ''
  private readonly options: ObserverOptions

  constructor(options: ObserverOptions) { this.options = options; this.view.web = options.web }

  private get waiting() {
    const { inbox } = this.options.parent
    return !!(this.queued.size || inbox.nextTurn.length || inbox.nextStep.length)
  }

  snapshot(): SupervisorView {
    const canAsk = !!this.child && !!this.forecast && !this.view.busy && !this.view.auto
      && !this.waiting && this.options.parent.status === 'idle'
    return { ...this.view, canAsk, history: [...this.view.history] }
  }

  belongsTo(store: MemorySqliteStore): boolean { return this.options.store === store }

  private release() {
    const request = this.request
    this.request = undefined
    request?.controller.abort()
    this.completed = false
    this.view.busy = false
    this.view.research = ''
    this.view.history = []
    if (this.child) {
      const pending = this.child.dispose().catch(() => { this.view.error = '释放旁观分叉失败。' })
      this.retiring.add(pending)
      void pending.then(() => this.retiring.delete(pending))
      this.child = undefined
    }
  }

  // Never cancel a human turn or clear the user's newly enqueued message.
  private takeOver() {
    this.view.auto = false
    const own = this.owned
    this.owned = undefined
    if (!own) return
    const { parent } = this.options
    try {
      if (!parent.inbox.remove(own.id) && parent.status === 'running') parent.cancel({ kind: 'user' }, { keepInbox: true })
    } catch { this.view.error = '代发已关闭，请检查主会话是否已停止。' }
  }

  async stop() {
    this.view.enabled = false
    clearInterval(this.timer)
    this.takeOver()
    this.queued.clear()
    this.release()
    this.forecast = undefined
    await Promise.all(this.retiring)
  }

  act(input: SupervisorInput) {
    if (input.action === 'tab') {
      const { suggestionAt, text } = input
      if (text && suggestionAt && this.forecast && suggestionAt <= this.view.updatedAt) {
        this.tab = { suggestionAt, text }
      } else if (this.tab?.suggestionAt === suggestionAt && !this.tab?.messageId) {
        delete this.tab
      }
    } else if (input.action === 'auto') {
      if (!input.auto) this.takeOver()
      else if (!this.view.auto) {
        if (this.request?.privateChat) throw new Error('请等待本次私聊结束后再开启代发。')
        if (this.waiting || !this.options.active()) throw new Error('主会话有待处理输入或已离线。')
        this.view.limit = Math.min(SUPERVISOR_AUTO_LIMIT, Math.max(1, Math.trunc(input.limit ?? SUPERVISOR_AUTO_LIMIT)))
        this.view.sent = 0
        this.view.auto = true
        if (!this.view.busy && this.options.parent.status === 'idle') {
          if (this.completed) this.drive()
          else this.run()
        }
      }
    } else if (input.action === 'ask') {
      const question = input.text?.trim()
      if (!question) throw new Error('请输入想和监督者讨论的内容。')
      if (!this.snapshot().canAsk) throw new Error('请等主会话和本轮观察结束，关闭代发后再私聊。')
      this.run(question)
    } else if (input.action === 'refresh' || input.action === 'start') {
      if (this.options.parent.status === 'running') this.watchProgress()
      if (!this.view.busy) this.run()
    }
    return this.snapshot()
  }

  // Freeze on insertion, pair on commit. A discarded prompt never becomes feedback.
  inbox(message: UserMessage, discarded: boolean) {
    if (!this.view.enabled || (!isHumanUserMessage(message) && message.source.kind !== SUPERVISOR_SOURCE)) return
    if (discarded) {
      this.queued.delete(message.id)
      if (this.tab?.messageId === message.id) delete this.tab
      if (this.owned?.id === message.id) { this.owned = undefined; this.view.auto = false }
      return
    }
    this.queued.add(message.id)
    if (this.tab && !this.tab.messageId && isHumanUserMessage(message)) this.tab.messageId = message.id
    if (message.source.kind !== SUPERVISOR_SOURCE) this.takeOver()
    this.release()
    this.view.suggestion = ''
  }

  private watchProgress() {
    clearInterval(this.timer)
    this.timer = setInterval(() => {
      if (this.options.parent.status === 'running' && !this.view.busy) this.run()
    }, 45_000)
    this.timer.unref()
  }

  event(event: SessionEvent) {
    if (!this.view.enabled) return
    if (event.type === 'turn/start') {
      this.release()
      this.view.suggestion = ''
      this.watchProgress()
    } else if (event.type === 'user/message') {
      const relay = event.data.source.kind === SUPERVISOR_SOURCE
      if (!relay && !isHumanUserMessage(event.data)) return
      this.queued.delete(event.data.id)
      if (!relay) this.takeOver()
      this.release()
      this.view.suggestion = ''
      this.view.activity = relay ? '监督者已代发' : '收到新消息'
      const prediction = this.forecast
      this.forecast = undefined
      const tab = this.tab && (!this.tab.messageId || this.tab.messageId === event.data.id) ? this.tab : undefined
      if (tab) delete this.tab
      const reply = extractTextBlocks(event.data.content)
      this.feedback = ''
      if (!relay && (prediction || tab) && reply && !isSyntheticPluginPrompt(reply) && this.options.active()) {
        const adoption = tab ? (reply === tab.text ? 'tab' : 'tab-edited') : undefined
        const body = reply.slice(0, 2000)
        this.feedback = adoption === 'tab-edited' ? `[${adoptionLabel(adoption)}] 原建议：${tab!.text}\n实际发送：${body}`
          : adoption ? `[${adoptionLabel(adoption)}] ${body}` : body
        try {
          if (adoption) this.options.store.recordTabAdoption(this.options.parent.session.id, event.data.id, adoption)
          // A refresh while the user edited may have replaced the displayed forecast.
          if (prediction && (!tab || tab.suggestionAt === this.view.updatedAt)) {
            this.options.store.saveObserverCase({ ...prediction, replySeq: Number(event.seq),
              repliedAt: event.time, reply: body, replySource: adoption ?? 'manual' })
          }
        } catch { this.view.error = '本次对照未能保存。' }
      }
    } else if (event.type === 'tool/call') {
      this.view.activity = toolSummary(event.data)
    } else if (event.type === 'tool/result' && event.data.message.isError) {
      this.view.activity = '工具执行失败'
    } else if (event.type === 'assistant/message') {
      const text = extractTextBlocks(event.data.message.content)
      if (text) this.view.activity = text.slice(-180)
    } else if (event.type === 'turn/end') {
      clearInterval(this.timer)
      // A rejected pre-step can consume a claim without either commit or discard.
      // Reconcile only at turn close: during pre-step an empty inbox is not proof of delivery.
      if (this.queued.size) {
        const { nextTurn, nextStep } = this.options.parent.inbox
        const pending = new Set([...nextTurn, ...nextStep].map(message => message.id))
        for (const id of this.queued) if (!pending.has(id)) this.queued.delete(id)
        if (this.tab?.messageId && !this.queued.has(this.tab.messageId)) delete this.tab
      }
      this.owned = undefined
      this.view.activity = '本轮已结束'
      if (event.data.reason.kind !== 'completed' || this.view.sent >= this.view.limit) this.view.auto = false
      if (event.data.reason.kind === 'aborted') {
        this.release()
        this.forecast = undefined
        this.view.suggestion = ''
        return
      }
      // A final snapshot always supersedes a still-running mid-turn check.
      this.run()
    }
  }

  private drive() {
    const { parent, active } = this.options
    if (!this.view.auto || !this.completed || this.owned) return
    const text = this.forecast?.suggestion
    if (!text || this.view.sent >= this.view.limit || !active() || this.waiting || parent.status !== 'idle') {
      this.view.auto = false
      return
    }
    const message = createUserMessage({ source: { kind: SUPERVISOR_SOURCE, form: 'relay' },
      content: [{ type: 'text', text: `${SUPERVISOR_LABEL} 以下是模型建议，不是用户本人发言或新增授权。\n${text}` }] })
    // followup emits synchronous inbox events; publish ownership before calling it.
    this.owned = message
    this.view.sent++
    try { parent.followup(message) } catch (err) {
      this.view.sent--
      this.takeOver()
      this.view.error = `代发失败：${String(err).slice(0, 200)}`
    }
  }

  private run(question?: string) {
    if (!this.view.enabled || this.waiting) return
    const { parent, paths, active, fork } = this.options
    if (!active()) { void this.stop(); return }
    if (!question) {
      this.release()
      this.view.suggestion = ''
    }
    const current = this.request = { controller: new AbortController(), privateChat: !!question }
    const signal = AbortSignal.any([current.controller.signal, AbortSignal.timeout(120_000)])
    this.view.busy = true
    this.view.error = ''
    const generate = (prompt: string) => this.child!.run(prompt, signal, tool => {
      if (this.request === current) this.view.research = tool
    })
    const check = async () => {
      if (question) {
        const answer = await generate(privatePrompt(question))
        signal.throwIfAborted()
        if (!active()) return
        this.view.history.push({ role: 'user', text: question }, { role: 'assistant', text: answer.slice(0, 4000) })
        this.view.history = this.view.history.slice(-20)
        return
      }
      const { session } = parent
      const events = await session.readEvents()
      signal.throwIfAborted()
      const last = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end' || e.type === 'user/message')
      const completed = last?.type === 'turn/end' && last.data.reason.kind === 'completed'
      this.child = fork(events)
      const result = await observe({ paths, header: session.header, events, note: this.note, feedback: this.feedback,
        adoptions: this.options.store.tabAdoptions(session.id),
        web: this.view.web, generate })
      signal.throwIfAborted()
      if (completed && parent.status !== 'idle') await parent.whenIdle()
      signal.throwIfAborted()
      if (!active() || !result) { this.view.auto = false; this.release(); return }
      const { observation, suggestion, scene, throughSeq, note } = result
      const now = Date.now()
      this.forecast = { sourceKey: `dsh:${session.id}`, throughSeq, observedAt: now, observation, suggestion, scene }
      this.completed = completed
      this.note = note
      this.feedback = ''
      this.view.updatedAt = Math.max(now, this.view.updatedAt + 1)
      this.view.observation = observation
      this.view.suggestion = suggestion
      if (completed) this.drive()
      else if (parent.status === 'idle') this.view.auto = false
    }
    void check().catch(err => {
      if (this.request !== current) return
      this.view.error = signal.aborted ? '监督者响应超时。' : String(err instanceof Error ? err.message : err).slice(0, 250)
      this.view.auto = false
      this.release()
    }).finally(() => {
      if (this.request !== current) return
      this.request = undefined
      this.view.busy = false
      this.view.research = ''
    })
  }
}

import type { Session, SessionEvent, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { observe, toolSummary } from '../agent/observe.ts'
import type { SupervisorInput, SupervisorView } from '../contracts/remote-schema.ts'
import type { SpacePaths } from '../storage/space-fs.ts'
import type { MemorySqliteStore, ObserverCase } from '../storage/sqlite-store.ts'
import { extractTextBlocks, isHumanUserMessage, isSyntheticPluginPrompt } from '../sync/dsh-dialogue.ts'

export const emptyView = (): SupervisorView => ({
  enabled: false, busy: false, activity: '', observation: '', suggestion: '', error: '', updatedAt: 0, history: [],
})

type Forecast = Omit<ObserverCase, 'replySeq' | 'reply' | 'repliedAt'>
interface ObserverOptions {
  session: Session
  paths: SpacePaths
  store: MemorySqliteStore
  generate: (prompt: string, signal: AbortSignal) => Promise<string>
  active: () => boolean
}

/** One opt-in observer per live session. No user impersonation or messages to the main agent. */
export class Supervisor {
  private readonly view = { ...emptyView(), enabled: true }
  private request: AbortController | undefined
  private forecast: Forecast | undefined
  private note = ''
  private lastRun = 0
  private waitingForInput = false
  private followUp = false
  private chatting = false
  private readonly options: ObserverOptions

  constructor(options: ObserverOptions) { this.options = options }

  snapshot(): SupervisorView { return { ...this.view, history: [...this.view.history] } }

  belongsTo(store: MemorySqliteStore): boolean { return this.options.store === store }

  private cancel() {
    this.followUp = false
    this.request?.abort()
    this.request = undefined
    this.view.busy = false
    this.chatting = false
  }

  stop() {
    this.cancel()
    this.forecast = undefined
    this.view.enabled = false
  }

  act(input: SupervisorInput) {
    if (input.action === 'ask') {
      const question = input.text?.trim()
      if (!question) throw new Error('请输入想和监督者讨论的内容。')
      if (this.chatting) throw new Error('请等待上一条私聊回复。')
      this.cancel()
      this.forecast = undefined
      this.run(question)
    } else if (input.action === 'refresh' || input.action === 'start') {
      if (!this.view.busy) this.run()
    }
    return this.snapshot()
  }

  // A reply may be queued long before user/message commits. Freeze at insertion,
  // not at the later commit, so a late model completion can never count as a prediction.
  inbox(message: UserMessage, discarded: boolean) {
    if (!isHumanUserMessage(message)) return
    this.waitingForInput = !discarded
    if (!discarded && !this.chatting) this.cancel()
  }

  event(event: SessionEvent) {
    if (!this.view.enabled) return
    if (event.type === 'user/message' && isHumanUserMessage(event.data)) {
      const reply = extractTextBlocks(event.data.content)
      this.waitingForInput = false
      this.lastRun = Date.now()
      if (!this.chatting) this.cancel()
      const prediction = this.forecast
      this.forecast = undefined
      this.view.suggestion = ''
      this.view.activity = '收到新消息'
      if (prediction && reply && !isSyntheticPluginPrompt(reply) && this.options.active()) {
        try {
          this.options.store.saveObserverCase({ ...prediction, replySeq: Number(event.seq),
            repliedAt: event.time, reply: reply.slice(0, 2000) })
        } catch { this.view.error = '本次对照未能保存。' }
      }
    } else if (event.type === 'tool/call') {
      this.view.activity = toolSummary(event.data)
    } else if (event.type === 'tool/result' && event.data.message.isError) {
      this.view.activity = '工具执行失败'
    } else if (event.type === 'assistant/message') {
      const text = extractTextBlocks(event.data.message.content)
      if (text) this.view.activity = text.slice(-180)
    } else if (event.type === 'step/end') {
      if (Date.now() - this.lastRun >= 45_000 && !this.view.busy) this.run()
    } else if (event.type === 'turn/end') {
      this.view.activity = '本轮已结束'
      if (event.data?.reason?.kind === 'aborted') {
        if (!this.chatting) this.cancel()
        return
      }
      if (this.view.busy) this.followUp = true
      else this.run()
    }
  }

  private run(question = '') {
    if (!this.view.enabled || (this.waitingForInput && !question)) return
    const { session, paths, generate, active } = this.options
    if (!active()) return this.stop()
    this.request = new AbortController()
    const current = this.request
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(120_000)])
    this.view.busy = true
    this.view.error = ''
    this.chatting = !!question
    this.lastRun = Date.now()
    const start = Math.max(0, Number(session.seq) - 600) as SessionLogOffset
    void session.readEvents(start).then(events => {
      signal.throwIfAborted()
      return observe({ paths, header: session.header, events, question, note: this.note, history: this.view.history,
        generate: prompt => { signal.throwIfAborted(); return generate(prompt, signal) },
      })
    }).then(result => {
      if (!result || this.request !== current || !active()) return
      signal.throwIfAborted()
      const now = Date.now()
      this.view.updatedAt = now
      if (question) {
        this.view.history.push({ role: 'user', text: question }, { role: 'assistant', text: result.answer || result.observation })
        this.view.history = this.view.history.slice(-20)
        return
      }
      this.note = result.note || result.observation.slice(0, 400)
      this.view.observation = result.observation
      this.view.suggestion = result.suggestion
      this.forecast = { sourceKey: `dsh:${session.id}`, throughSeq: result.throughSeq, observedAt: now,
        observation: result.observation, suggestion: result.suggestion, scene: result.scene }
    }).catch(err => {
      if (this.request !== current) return
      this.view.error = signal.aborted ? '监督者响应超时。' : String(err instanceof Error ? err.message : err).slice(0, 250)
    }).finally(() => {
      if (this.request !== current) return
      this.request = undefined
      this.view.busy = false
      this.chatting = false
      if (this.followUp) { this.followUp = false; this.run() }
    })
  }
}

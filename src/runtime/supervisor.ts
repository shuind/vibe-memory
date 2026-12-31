import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { observe, toolSummary, type SupervisorAction } from '../agent/observe.ts'
import type { ObserverAgent } from '../agent/observer-model.ts'
import { SUPERVISOR_TEXT_LIMIT, type SupervisorInput, type SupervisorView } from '../contracts/remote-schema.ts'
import type { SupervisorHost } from './supervisor-host.ts'
import type { MemoryPaths } from '../storage/space-fs.ts'
import { foldQuotedUserText, quoteLabel } from '../storage/dialogue-provenance.ts'
import { adoptionLabel, type DocumentChange, type MemorySqliteStore, type ObserverCase } from '../storage/sqlite-store.ts'
import { extractTextBlocks, isHumanUserMessage, isSyntheticPluginPrompt, supervisorBody, SUPERVISOR_PREFIX, SUPERVISOR_SOURCE } from '../sync/dsh-dialogue.ts'

export const emptyView = (): SupervisorView => ({
  enabled: false, busy: false, auto: false, standby: false, sent: 0, replying: false, canAsk: false,
  quotaPause: null, research: '', activity: '', observation: '', suggestion: '', error: '', updatedAt: 0, history: [],
  retryAt: 0, waitingForUser: '', timeline: [], drafting: false,
})

type Entry = SupervisorView['timeline'][number]
type Trigger = 'start' | 'final' | 'progress' | 'ask' | 'refresh' | 'questions' | 'compacted'
type Forecast = Omit<ObserverCase, 'replySeq' | 'reply' | 'repliedAt' | 'replySource'>
type Fork = Pick<ObserverAgent, 'run' | 'dispose'> & Partial<Pick<ObserverAgent, 'open' | 'runWithActions'>>
interface ObserverOptions {
  parent: Agent
  paths: MemoryPaths
  store: MemorySqliteStore
  host: SupervisorHost
  fork: (events: readonly SessionEvent[]) => Fork
  active: () => boolean
}

const transient = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'TIMEOUT', 'SERVER', 'TRANSPORT',
  'STREAM_CLOSED', 'EMPTY_RESPONSE', 'ECONNRESET', 'ETIMEDOUT', '429', 'HTTP_429'])
function retryDelay(error: unknown, failures: number): number | undefined {
  if (!error || typeof error !== 'object') return
  const { code, status, providerRetryAfterMs, retryAfterMs } = error as Record<string, unknown>
  if (!transient.has(String(code)) && status !== 429 && status !== 408 && !(Number(status) >= 500 && Number(status) < 600)) return
  const delay = Number(providerRetryAfterMs ?? retryAfterMs)
  return delay > 0 && Number.isFinite(delay) ? Math.min(delay, 2_147_483_647)
    : Math.min(30_000 * 2 ** failures, 15 * 60_000)
}

const relay = (text: string) => createUserMessage({ source: { kind: SUPERVISOR_SOURCE, form: 'relay' },
  content: [{ type: 'text', text: SUPERVISOR_PREFIX + text }] })
const isRelay = (m: UserMessage) => m.source.kind === SUPERVISOR_SOURCE
const relayBody = (m: UserMessage) => supervisorBody(extractTextBlocks(m.content))

// Only the last successful document hunk, from result-time metadata. Never reopen a mutable path.
function documentChange(event: SessionEvent<'tool/result' | 'tool/ptc-dispatch'>): DocumentChange | undefined {
  if (event.type === 'tool/result' ? event.data.message.isError : event.data.isError) return
  const meta = event.data.meta as { diffs?: unknown; stopped?: boolean; operation?: string; path?: string } | undefined
  if (!Array.isArray(meta?.diffs) || meta.stopped) return
  const document = /\.(?:md|markdown|txt)$/i
  // Native SDK write stores no diff on creation. Only use the committed text, never the wrapper program.
  if (event.type === 'tool/ptc-dispatch' && event.data.name === 'write' && meta.operation === 'create'
    && typeof meta.path === 'string' && document.test(meta.path)) {
    const text = (event.data.arguments as { content?: unknown } | null)?.content
    if (typeof text === 'string') return { seq: Number(event.seq), path: meta.path, oldText: null, newText: text.slice(0, 1500) }
  }
  for (let i = meta.diffs.length - 1; i >= 0; i--) {
    const d = meta.diffs[i]
    if (typeof d?.path !== 'string' || !document.test(d.path)
      || typeof d.newText !== 'string' || !(d.oldText === null || typeof d.oldText === 'string')) continue
    let common = 0
    while (common < d.newText.length && d.oldText?.[common] === d.newText[common]) common++
    const start = Math.max(0, common - 100)
    return { seq: Number(event.seq), path: d.path, oldText: d.oldText?.slice(start, start + 1500) ?? null, newText: d.newText.slice(start, start + 1500) }
  }
}

/** One event-driven supervisor per live parent. No restored record is executable work. */
export class Supervisor {
  private readonly options: ObserverOptions
  private readonly view = { ...emptyView(), enabled: true, canAsk: true }
  private readonly unsubscribe: () => void
  private readonly retiring = new Set<Promise<void>>()
  private readonly queued = new Set<UserMessage['id']>()
  private request: AbortController | undefined
  private child: Fork | undefined
  private displayed: Fork | undefined
  private pendingInput: UserMessage[] = []
  private forecast: Forecast | undefined
  private autoSend = false
  private posted: { id: UserMessage['id']; forecast: Forecast } | undefined
  private sample: ObserverCase | undefined
  private assistant = ''
  private change: DocumentChange | undefined
  private tab?: { suggestionAt: number; text: string; messageId?: UserMessage['id'] }
  private note = ''
  private feedback = ''
  private pendingChat: string[] = []
  private revision = 0
  private switchVersion = 0
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private retryDue: 'manual' | 'auto' | undefined
  private retryTrigger: Trigger = 'final'
  private failures = 0
  private lastBlock = ''
  private compacting = false
  private deferredCompact = false
  private deferredFinal = false
  private toolSteps = 0
  private toolStep = -1
  private sampleAfter = 0
  private yielded = false

  constructor(options: ObserverOptions) {
    this.options = options
    const { parent, store, host } = options
    const saved = store.supervisorState(parent.session.id)
    const v = this.view
    if (saved) {
      this.note = saved.note
      v.timeline = saved.timeline
      v.auto = saved.auto
      v.standby = v.auto
      v.activity = '已恢复监督记录，等待新事件'
      for (const e of v.timeline) if (e.kind === 'user' || e.kind === 'reply') this.remember(e)
    }
    this.save()
    this.unsubscribe = host.subscribe(() => queueMicrotask(() => this.blocksChanged()))
    this.blocksChanged(true)
  }

  belongsTo(store: MemorySqliteStore) { return this.options.store === store }
  snapshot(): SupervisorView {
    return { ...this.view, history: [...this.view.history], timeline: [...this.view.timeline] }
  }

  private remember(entry: Entry) {
    const { history } = this.view
    history.push({ role: entry.kind === 'user' ? 'user' : 'assistant', text: entry.text.slice(0, SUPERVISOR_TEXT_LIMIT) })
    let size = 0
    for (let i = history.length - 1; i >= 0; i--) {
      size += history[i]!.text.length + 32
      if (size > 48_000) { history.splice(0, i + 1); break }
    }
  }

  private save(entry?: Entry) {
    const { parent, store } = this.options
    const { auto, enabled } = this.view
    try { store.saveSupervisorState(parent.session.id, { auto, enabled, web: true, note: this.note }, entry, parent.session.header.cwd) }
    catch { this.view.error = '未能保存监督记录，请检查本地数据库。' }
  }

  private log(kind: string, text: string) {
    const entry = { kind, text, at: Date.now() }
    this.view.timeline.push(entry)
    if (kind === 'user' || kind === 'reply') this.remember(entry)
    this.save(entry)
  }

  private get pendingMessages() {
    const { nextTurn, nextStep } = this.options.parent.inbox
    return [...nextTurn, ...nextStep]
  }
  private get yielding() { return this.view.drafting || this.queued.size > 0 || this.pendingMessages.some(isHumanUserMessage) }

  private retire(child: Fork) {
    const pending = child.dispose().catch(() => { this.view.error = '释放旁观分叉失败。' })
    this.retiring.add(pending)
    void pending.then(() => this.retiring.delete(pending))
  }

  // Ending a turn releases its driver, not the Session currently read by the right pane.
  private release(close = false) {
    const request = this.request
    this.request = undefined
    request?.abort()
    this.view.busy = this.view.replying = false
    this.view.research = ''
    if (this.child && this.child !== this.displayed) this.retire(this.child)
    this.child = undefined
    if (close) {
      if (this.displayed) this.retire(this.displayed)
      this.displayed = undefined
      delete this.view.forkId
      this.pendingChat = []
      this.pendingInput = []
    }
  }

  private ask(message: UserMessage) {
    const text = extractTextBlocks(message.content) || '（附件）'
    this.pendingInput.push(message)
    this.pendingChat.push(text)
    this.log('user', text)
    this.run('ask')
  }

  private withdraw() {
    for (const msg of this.pendingMessages.filter(isRelay)) {
      if (this.options.parent.inbox.remove(msg.id)) this.log('action', `已撤回：${relayBody(msg)}`)
    }
  }

  async stop(explicit = false) {
    if (!this.view.enabled) return
    this.finishSample('observer-off')
    this.view.enabled = this.view.canAsk = false
    this.unsubscribe()
    this.cancelRetry()
    this.release(true)
    if (explicit) { this.withdraw(); this.save() }
    await Promise.all(this.retiring)
  }

  private setAuto(value: boolean) {
    const v = this.view
    if (v.auto === value) return
    v.auto = value
    v.standby = value && this.options.parent.status === 'idle'
    if (value) v.sent = 0
    else {
      this.deferredCompact = false
      this.withdraw()
      if (!this.pendingChat.length) this.cancelRetry()
    }
    this.log('action', value ? '已开启自动代发' : '已关闭自动代发')
  }

  private yieldToHuman() {
    this.revision++
    this.deferredCompact = this.deferredFinal = false
    if (!this.view.replying) this.release()
    if (this.view.auto) this.yielded = true
    this.withdraw()
  }

  act(input: SupervisorInput) {
    const v = this.view
    const { parent, host } = this.options
    if (input.drafting !== undefined && input.drafting !== v.drafting) {
      v.drafting = input.drafting
      if (v.drafting) this.yieldToHuman()
      else if (!this.queued.size && parent.status === 'idle') {
        this.yielded = false
        this.resumeIfDue()
      }
    }
    switch (input.action) {
      case 'clear': {
        this.release(true)
        this.cancelRetry()
        this.withdraw()
        this.revision++
        this.note = this.feedback = this.lastBlock = ''
        this.deferredCompact = this.deferredFinal = false
        this.forecast = undefined
        this.posted = this.sample = this.change = undefined
        this.assistant = ''
        delete this.tab
        const { enabled, auto, drafting } = v
        Object.assign(v, emptyView(), { enabled, auto, drafting, canAsk: true, standby: auto })
        this.options.store.clearSupervisorState(parent.session.id)
        this.save()
        this.blocksChanged(true)
        break
      }
      case 'tab': {
        const { suggestionAt, text } = input
        if (text && suggestionAt === v.updatedAt && (text === v.suggestion || text === this.forecast?.suggestion)) {
          this.tab = { suggestionAt, text }
        } else if (this.tab && this.tab.suggestionAt === suggestionAt && !this.tab.messageId) delete this.tab
        break
      }
      case 'auto': {
        this.switchVersion++
        this.setAuto(input.auto === true)
        if (v.auto && v.quotaPause === 'main' && !v.retryAt) this.resume()
        else if (v.auto && !v.busy && !v.quotaPause && !this.yielding) {
          if (host.pending().questions.length) this.blocksChanged(false, true)
          else if (this.autoSend && v.suggestion && parent.status === 'idle' && !v.waitingForUser) this.post(v.suggestion)
        }
        break
      }
      case 'send':
        if (!v.suggestion || input.suggestionAt !== v.updatedAt) throw new Error('建议已更新，请查看最新建议。')
        this.post(v.suggestion)
        break
      case 'ask': {
        const question = input.text?.trim()
        if (!question) throw new Error('请输入想和监督者讨论的内容。')
        this.ask(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: question }] }))
        break
      }
      case 'attach':
        if (!this.displayed && !this.request) this.run('attach')
        break
      case 'start':
        if (host.pending().questions.length) this.blocksChanged(false, true)
        else if (parent.status === 'idle' && !v.auto) this.run('start')
        break
      case 'refresh':
        if (v.quotaPause === 'observer') this.resume()
        else if (!v.quotaPause) this.run(this.pendingChat.length ? 'ask' : 'refresh')
        break
      case 'resume': this.resume(true); break
    }
    return this.snapshot()
  }

  private cancelRetry() {
    clearTimeout(this.retryTimer)
    this.retryDue = undefined
    this.view.quotaPause = null
    this.view.retryAt = 0
  }

  private pause(source: 'main' | 'observer', delay: number, trigger: Trigger) {
    const v = this.view
    if (source === 'observer' && v.quotaPause === 'main') return
    this.cancelRetry()
    this.failures++
    this.retryTrigger = trigger
    v.quotaPause = source
    this.forecast = undefined
    v.suggestion = ''
    v.standby = true
    v.activity = `${source === 'main' ? '主会话' : '监督者'}额度或临时异常，冷却中`
    this.withdraw()
    if (source === 'observer' || v.auto) {
      v.retryAt = Date.now() + delay
      this.retryTimer = setTimeout(() => this.resume(), delay)
      this.retryTimer.unref()
    }
    this.log('pause', v.activity + (v.retryAt ? `，${Math.ceil(delay / 1000)} 秒后重试` : '，等待手动恢复'))
  }

  // A retry deadline may pass while a private reply or human draft is in
  // flight. Re-check on state transitions, not by polling the model.
  private resumeIfDue() {
    if (this.retryDue) this.resume(this.retryDue === 'manual')
  }

  private resume(manual = false) {
    const { parent, active, host } = this.options
    const v = this.view
    const source = v.quotaPause
    if (!source || !v.enabled || !active()) return
    if (this.yielding || v.busy || this.compacting || host.pending().approval || (source === 'main' &&
      (parent.status !== 'idle' || (!v.auto && !manual) || this.pendingMessages.length || host.pending().questions.length))) {
      clearTimeout(this.retryTimer)
      this.retryDue = manual ? 'manual' : 'auto'
      v.retryAt = 0
      v.activity = '等待真人处理后恢复'
      return
    }
    this.cancelRetry()
    this.log('resume', `${manual ? '手动' : '自动'}恢复${source === 'main' ? '主会话' : '监督判断'}`)
    if (source === 'observer') this.run(this.pendingChat.length ? 'ask' : this.retryTrigger)
    else {
      try { this.post('继续') } catch (error) { this.fail(error) }
    }
  }

  private wait(reason: string) {
    if (this.view.waitingForUser === reason) return
    this.view.waitingForUser = reason
    this.view.standby = true
    this.withdraw()
    this.log('wait', reason)
  }

  private blocksChanged(restoring = false, force = false) {
    const v = this.view
    if (!v.enabled || !this.options.active()) return
    const block = this.options.host.pending()
    const key = JSON.stringify(block)
    if (this.lastBlock === key && !force) return
    this.lastBlock = key
    v.waitingForUser = ''
    if (!block.approval && !block.questions.length) { this.resumeIfDue(); return }
    if (!v.replying) this.release()
    if (block.approval) this.wait('权限或安全审批：请在主会话亲自处理。')
    else if (!restoring && v.auto && !v.replying && !v.quotaPause && !this.yielding) this.run('questions')
    else this.wait('主会话有问题待你拍板，请查看提问。')
  }

  // Freeze on insertion, pair only on commit. Never remove non-supervisor input.
  inbox(message: UserMessage, discarded: boolean) {
    if (!this.view.enabled || !isHumanUserMessage(message)) return
    if (discarded) {
      this.queued.delete(message.id)
      if (this.tab?.messageId === message.id) delete this.tab
      this.resumeIfDue()
      return
    }
    this.queued.add(message.id)
    if (this.tab && !this.tab.messageId) this.tab.messageId = message.id
    this.yieldToHuman()
    this.view.suggestion = ''
  }

  private finishSample(end: string, seq?: number) {
    const sample = this.sample
    this.sample = undefined
    if (!sample || !this.options.active()) return
    if (seq !== undefined) sample.outcome = { seq, end, assistant: this.assistant, ...(this.change && { change: this.change }) }
    try { this.options.store.saveObserverCase(sample) }
    catch { this.view.error = '本次对照未能保存。' }
  }

  event(event: SessionEvent) {
    const v = this.view
    if (!v.enabled) return
    if (event.type === 'turn/start') {
      this.revision++
      if (!v.replying) this.release()
      if (v.quotaPause) { this.log('resume', '主会话已继续'); this.cancelRetry() }
      this.toolSteps = 0
      this.toolStep = -1
      this.sampleAfter = event.time + 30_000
      v.waitingForUser = v.suggestion = ''
      v.standby = false
    } else if (event.type === 'user/message') {
      const relay = isRelay(event.data)
      if (!relay && !isHumanUserMessage(event.data)) return
      const seq = Number(event.seq)
      this.finishSample(relay ? 'another-relay' : 'user-input', seq)
      const before = this.assistant
      const beforeChange = this.change
      this.assistant = ''
      this.change = undefined
      this.queued.delete(event.data.id)
      if (!relay) {
        v.drafting = false
        this.revision++
        this.withdraw()
      }
      if (!v.replying) this.release()
      this.view.suggestion = ''
      this.view.activity = relay ? '监督者已代发' : '收到新消息'
      const receipt = this.posted?.id === event.data.id ? this.posted.forecast : undefined
      const prediction = relay ? receipt : this.forecast
      this.posted = undefined
      this.forecast = undefined
      const tab = this.tab && (!this.tab.messageId || this.tab.messageId === event.data.id) ? this.tab : undefined
      if (tab) delete this.tab
      const reply = relay ? relayBody(event.data) : extractTextBlocks(event.data.content)
      this.feedback = ''
      if (relay && reply) {
        // Only committed messages count. A queued, withdrawn or replaced draft never becomes evidence.
        this.sample = {
          sourceKey: `dsh:${this.options.parent.session.id}`, throughSeq: seq - 1, observedAt: event.time,
          scene: before, observation: '', suggestion: '', ...prediction,
          replySeq: seq, repliedAt: event.time, reply: reply.slice(0, 2000), replySource: 'relay',
          ...(beforeChange && { beforeChange }),
        }
      } else if (reply && !isSyntheticPluginPrompt(reply) && this.options.active()) {
        const adoption = tab ? (reply === tab.text ? 'tab' : 'tab-edited') : undefined
        const ownSourceKey = `dsh:${this.options.parent.session.id}`
        let quoted: ObserverCase['replyQuoted']
        try { quoted = this.options.store.detectQuote(reply, ownSourceKey, event.time) } catch {}
        const displayReply = quoted ? foldQuotedUserText(reply, quoted, -1, 400) : reply
        const body = displayReply.slice(0, 2000)
        const tags: string[] = []
        if (adoption) tags.push(adoptionLabel(adoption))
        if (quoted) tags.push(quoteLabel(quoted))
        const prefix = tags.length ? `[${tags.join(' · ')}] ` : ''
        this.feedback = adoption === 'tab-edited' ? `${prefix}原建议：${tab!.text}\n实际发送：${body}`
          : `${prefix}${body}`
        try {
          if (adoption) this.options.store.recordTabAdoption(this.options.parent.session.id, event.data.id, adoption)
          // A refresh while the user edited may have replaced the displayed forecast.
          if (prediction && (!tab || tab.suggestionAt === this.view.updatedAt)) {
            const replySource: ObserverCase['replySource'] = adoption ?? (quoted && quoted.ratio >= 0.7 ? 'quoted' : 'manual')
            this.sample = { ...prediction, replySeq: seq,
              repliedAt: event.time, reply: body, replySource,
              ...(beforeChange && { beforeChange }), ...(quoted ? { replyQuoted: quoted } : {}) }
          }
        } catch { this.view.error = '本次对照未能保存。' }
      }
    } else if (event.type === 'tool/call') {
      v.activity = toolSummary(event.data)
      this.toolStep = event.data.step
    } else if (event.type === 'step/end' && event.data.step === this.toolStep) {
      // Count completed tool-bearing steps, never calls within a parallel batch.
      this.toolStep = -1
      this.toolSteps++
      if (v.auto && this.toolSteps >= 4 && event.time >= this.sampleAfter && !v.busy && !this.yielded
        && !v.quotaPause && !v.waitingForUser && !this.yielding && !this.deferredCompact && !this.pendingMessages.length) {
        this.sampleAfter = event.time + 75_000
        this.toolSteps = 0
        this.run('progress')
      }
    } else if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
      if (event.type === 'tool/result' && event.data.message.isError) this.view.activity = '工具执行失败'
      this.change = documentChange(event) ?? this.change
    } else if (event.type === 'assistant/message') {
      const text = extractTextBlocks(event.data.message.content)
      if (text) {
        this.view.activity = text.slice(-180)
        this.assistant = text.slice(-2000)
      }
    } else if (event.type === 'turn/end') {
      this.finishSample(event.data.reason.kind, Number(event.seq))
      // A rejected pre-step can consume a claim without either commit or discard.
      // Reconcile only at turn close: during pre-step an empty inbox is not proof of delivery.
      if (this.queued.size) {
        const { nextTurn, nextStep } = this.options.parent.inbox
        const pending = new Set([...nextTurn, ...nextStep].map(message => message.id))
        for (const id of this.queued) if (!pending.has(id)) this.queued.delete(id)
        if (this.tab?.messageId && !this.queued.has(this.tab.messageId)) delete this.tab
      }
      // Let a private instruction finish across a normal turn boundary. A
      // *new* turn, human edit, cancellation or error still invalidates it.
      if (!v.replying || event.data.reason.kind !== 'completed') this.revision++
      if (!v.replying) this.release()
      this.yielded = false
      const { reason } = event.data
      if (reason.kind !== 'completed') {
        this.deferredCompact = false
        v.standby = v.auto
        this.forecast = undefined
        v.suggestion = ''
        v.activity = '上轮已停止，等待新指示'
        if (reason.kind === 'error') {
          const delay = retryDelay(reason.error, this.failures)
          if (delay !== undefined) this.pause('main', delay, 'final')
          else this.fail(reason.error.message)
        }
        return
      }
      this.failures = 0
      v.activity = '本轮已结束'
      if (this.yielding || this.pendingMessages.length || this.compacting) return
      if (v.replying) this.deferredFinal = true
      else if (this.deferredCompact) this.compact()
      else this.run('final')
    }
  }

  private fail(error: unknown) {
    this.view.error = String(error instanceof Error ? error.message : error).slice(0, 300)
    this.view.standby = this.view.auto
    this.log('error', this.view.error)
  }

  private post(text: string, steer = false) {
    const { parent, host, active } = this.options
    const block = host.pending()
    if (!text || !active() || this.yielding || this.view.quotaPause || this.compacting || this.pendingMessages.some(isRelay)
      || block.approval || block.questions.length) throw new Error('未投递：请先处理主会话输入、排队或挂起请求。')
    const message = relay(text)
    this.posted = this.forecast?.suggestion === text ? { id: message.id, forecast: this.forecast } : undefined
    if (steer) parent.steer(message)
    else parent.followup(message)
    this.view.sent++
    this.view.standby = false
    this.view.suggestion = ''
    this.forecast = undefined
    this.log('action', `${steer ? '已插话' : '已代发'}：${text}`)
  }

  private compact() {
    const { parent, active, host } = this.options
    this.deferredCompact = false
    this.compacting = true
    const revision = this.revision
    void parent.whenIdle().then(async () => {
      if (!active() || !this.view.enabled || this.revision !== revision || this.yielding) return
      const pending = host.pending()
      if (pending.approval || pending.questions.length || this.pendingMessages.length) return
      this.log('action', '执行 /compact')
      this.view.activity = '正在压缩主会话上下文'
      await host.compact()
      if (!active() || !this.view.enabled || this.revision !== revision) return
      this.log('action', '上下文压缩完成')
      this.view.activity = '压缩完成，继续观察'
      if (!this.view.replying) this.run('compacted')
      else this.deferredFinal = true
    }).catch(error => {
      if (active() && this.view.enabled && revision === this.revision) this.fail(error)
    }).finally(() => {
      this.compacting = false
      this.resumeIfDue()
    })
  }

  private perform(action: SupervisorAction, text: string, trigger: Trigger) {
    const { parent, host } = this.options
    const v = this.view
    const block = host.pending()
    if (block.approval) return this.wait('权限或安全审批：请在主会话亲自处理。')
    if (action.kind === 'wait') return this.wait(action.reason)
    const permitted = v.auto || trigger === 'ask'
    if (block.questions.length) {
      if (permitted && !this.yielding && action.kind === 'answer' && host.answer(action.id, action.answers)) {
        v.waitingForUser = ''
        this.log('action', `已代答 ${JSON.stringify(action.answers)}；依据：${action.basis}`)
      } else this.wait('主会话提问尚未回答，请你拍板。')
      return
    }
    if (!permitted || this.yielding || action.kind === 'none' || action.kind === 'answer') return
    v.waitingForUser = ''
    if (action.kind === 'withdraw' || action.kind === 'replace') {
      const pending = this.pendingMessages.find(m => isRelay(m) && m.id === action.id)
      if (!pending) return this.fail('该代发已不在队列中，未更改任何消息。')
      const replace = action.kind === 'replace'
      const changed = replace ? parent.inbox.replace(pending.id, relay(text)) : parent.inbox.remove(pending.id)
      if (changed) {
        v.suggestion = ''
        this.log('action', replace ? `已替换待发：${text}` : `已撤回：${relayBody(pending)}`)
      }
      return
    }
    if (this.compacting || v.quotaPause) return
    if (action.kind === 'compact') {
      if (trigger === 'compacted') return
      if (parent.status === 'running') {
        this.deferredCompact = true
        this.log('action', '已安排本轮结束后执行 /compact')
      } else this.compact()
      return
    }
    if (action.kind === 'stop' || action.kind === 'stop_send') {
      this.withdraw()
      if (parent.status === 'running') {
        parent.cancel({ kind: 'user' }, { keepInbox: true })
        this.log('action', '已叫停主会话本轮')
      }
      if (action.kind === 'stop_send') this.post(text)
    } else if (action.kind === 'steer' && parent.status === 'running') this.post(text, true)
    else if (action.kind === 'send' && (trigger === 'ask' || parent.status === 'idle')) this.post(text)
  }

  private run(trigger: Trigger | 'attach') {
    const v = this.view
    const { parent, paths, active, fork, store, host } = this.options
    if (!v.enabled || !active()) return
    const privateChat = trigger === 'ask'
    if (trigger !== 'attach' && !privateChat && (this.yielding || v.replying || v.quotaPause || host.pending().approval)) return
    this.release()
    const revision = this.revision
    const switchVersion = this.switchVersion
    const current = this.request = new AbortController()
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(120_000)])
    v.busy = true
    v.replying = privateChat
    v.error = ''
    if (!privateChat && trigger !== 'attach') v.suggestion = ''
    const check = async () => {
      const { session } = parent
      const events = await session.readEvents()
      signal.throwIfAborted()
      // The observer may have been turned on after the first draft was already written.
      if (trigger === 'start' && revision === this.revision) {
        for (let i = events.length - 1; i >= 0 && !this.change; i--) {
          const e = events[i]!
          if (e.type === 'user/message') break
          if (e.type === 'tool/result' || e.type === 'tool/ptc-dispatch') this.change = documentChange(e)
        }
      }
      const child = this.child = fork(events)
      if (child.open) {
        const id = await child.open(signal, message => {
          if (this.displayed === child && v.enabled && active()) this.ask(message)
        })
        signal.throwIfAborted()
        if (this.displayed) this.retire(this.displayed)
        this.displayed = child
        v.forkId = id
      }
      if (trigger === 'attach') return
      const progress = (tool: string) => { if (this.request === current) v.research = tool }
      const situation = { trigger, status: parent.status, tokens: host.context(), ...host.pending(),
        drafting: v.drafting, humanQueued: this.queued.size > 0,
        queued: this.pendingMessages.filter(isRelay).map(m => ({ id: m.id, text: relayBody(m) })),
        recentActions: v.timeline.filter(e => e.kind === 'action').slice(-4),
      }
      const result = await observe({ paths, header: session.header, events, note: this.note, feedback: this.feedback,
        adoptions: store.tabAdoptions(session.id),
        annotateQuotes: (turns, sourceKey, updatedAt) => store.annotateTurnQuotes(turns, sourceKey, updatedAt),
        state: v, pendingChat: privateChat ? this.pendingChat : [], situation,
        generate: prompt => child.runWithActions
          ? child.runWithActions(prompt, signal, progress, privateChat ? [...this.pendingInput] : [])
          : child.run(prompt, signal, progress),
      })
      signal.throwIfAborted()
      if ((trigger === 'final' || this.deferredFinal) && parent.status !== 'idle') await parent.whenIdle()
      signal.throwIfAborted()
      if (!active()) return
      v.standby = v.auto && parent.status === 'idle'
      if (!result) return
      const { observation, suggestion, scene, throughSeq, note, reply, operation, auto } = result
      this.note = note
      if (reply) {
        this.pendingChat = []
        this.pendingInput = []
        this.log('reply', reply)
        if (typeof auto === 'boolean' && switchVersion === this.switchVersion) this.setAuto(auto)
      }
      if (observation) { v.observation = observation; this.log('observation', observation) }
      if (v.quotaPause === 'observer') this.cancelRetry()
      if (revision !== this.revision || (privateChat && switchVersion !== this.switchVersion)) return
      this.failures = 0
      const now = Date.now()
      if (!privateChat) {
        this.feedback = ''
        this.forecast = trigger === 'progress' || trigger === 'questions' ? undefined
          : { sourceKey: `dsh:${session.id}`, throughSeq, observedAt: now, observation, suggestion, scene }
      }
      if (!privateChat || suggestion || operation.kind !== 'none' || auto != null) {
        if (privateChat) this.forecast = undefined
        v.updatedAt = Math.max(now, v.updatedAt + 1)
        this.autoSend = operation.kind === 'send'
        v.suggestion = suggestion
        if (suggestion) this.log('suggestion', suggestion)
      }
      this.perform(operation, suggestion, trigger)
    }
    void check().catch(error => {
      if (this.request !== current || !active()) return
      const delay = retryDelay(signal.aborted ? { code: 'TIMEOUT' } : error, this.failures)
      if (delay !== undefined && trigger !== 'attach') this.pause('observer', delay, trigger)
      else {
        if (privateChat) { this.pendingChat = []; this.pendingInput = [] }
        this.fail(error)
      }
    }).finally(() => {
      if (this.request !== current) return
      this.release()
      this.resumeIfDue()
      if (this.deferredFinal) {
        this.deferredFinal = false
        if (parent.status === 'idle' && !v.quotaPause && !this.yielding && !this.compacting && !this.pendingMessages.length) {
          if (this.deferredCompact) this.compact()
          else this.run('final')
        }
      }
    })
  }
}

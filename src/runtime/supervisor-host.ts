import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { AskUserQuestionAnswer, AskUserQuestionItem, UserQuestionState } from '@deepseek-ai/dsh-user-questions'

export interface SupervisorHost {
  context(): unknown
  pending(): { approval: boolean; questions: unknown[] }
  answer(id: string, answers: Record<string, string[]>): boolean
  compact(): Promise<void>
  subscribe(changed: () => void): () => void
}

interface Batch {
  state: UserQuestionState
  questions: readonly AskUserQuestionItem[]
  submit(answer: AskUserQuestionAnswer): boolean
}

function validate(questions: Batch['questions'], input: Record<string, string[]>): AskUserQuestionAnswer | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !questions.length
    || Object.keys(input).length !== questions.length || new Set(questions.map(q => q.id)).size !== questions.length) return
  const answers: AskUserQuestionAnswer['answers'] = []
  for (const { id, options, multiSelect, intent } of questions) {
    if (intent !== undefined || !id.trim() || !Object.hasOwn(input, id)) return
    const values = input[id]
    if (!Array.isArray(values) || !values.length || new Set(values).size !== values.length) return
    for (const value of values) if (typeof value !== 'string' || !value.trim()) return
    if (options?.length) {
      const labels = new Set(options.map(option => option.label))
      if (labels.size !== options.length || (multiSelect !== true && values.length !== 1)
        || values.some(value => !labels.has(value))) return
      answers.push({ id, selected: [...values] })
    } else {
      if (values.length !== 1) return
      answers.push({ id, selected: [], custom: values[0]! })
    }
  }
  return { answers }
}

export function createSupervisorHost(ctx: Context, parent: Agent): SupervisorHost {
  const { session } = parent
  const listeners = new Set<() => void>()
  const approvals = new Set<string | symbol>()
  const open = new Map<symbol, Batch>()
  let tickets = new Map<string | symbol, { id: string; signature: string }>()
  const disposers: Array<() => void> = []
  let scheduled = false
  // Projection notifications run inside a synchronous Session append. Never drive the parent there.
  function notify() {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      for (const changed of listeners) changed()
    })
  }

  function listen() {
    const offProjection = ctx.get('sessionProjections')?.onChanged((owner, key) => {
      if (owner === session && key === 'userQuestions') notify()
    })
    if (offProjection) disposers.push(offProjection)
    disposers.push(ctx.on('session/event', (owner, event) => {
      if (owner !== session) return
      if (event.type === 'approval/asked') approvals.add(event.data.id)
      else if (event.type === 'approval/decided') approvals.delete(event.data.id)
      else return
      notify()
    }), ctx.on('agent/resumed', ({ agent }) => {
      if (agent === parent) notify()
    }), ctx.on('user-questions/request', async (request, next) => {
      if (request.agent !== parent || request.signal?.aborted) return next()
      const key = Symbol()
      // Approval and plan-review also travel through userQuestions. Never install an
      // answerer or replace a signal on a tagged request, including future intents.
      if (request.questions.some(q => q.intent !== undefined)) {
        approvals.add(key)
        notify()
        try { return await next() } finally { if (approvals.delete(key)) notify() }
      }
      const close = () => { if (open.delete(key)) notify() }
      const reply = Promise.withResolvers<AskUserQuestionAnswer>()
      const ui = new AbortController()
      // rc.1 dispatches a shallow copy into the waterfall. Give only the downstream UI a
      // cancellable signal so a winning answer dismisses its card, not the parent tool call.
      const upstream = request.signal
      request.signal = upstream ? AbortSignal.any([upstream, ui.signal]) : ui.signal
      const abort = () => { close(); reply.reject(upstream?.reason) }
      upstream?.addEventListener('abort', abort, { once: true })
      open.set(key, {
        state: 'open', questions: request.questions,
        submit(answer) {
          if (!open.has(key) || upstream?.aborted) return false
          close()
          reply.resolve(answer)
          ui.abort()
          return true
        },
      })
      notify()
      try {
        return await Promise.race([next(), reply.promise])
      } finally {
        upstream?.removeEventListener('abort', abort)
        close()
      }
    }, { prepend: true }))
  }

  function scan() {
    // The Gateway can also see waits predating our subscription. Their payloads are
    // deliberately unavailable; an unknown question may be a CUA or plan approval.
    const gateway: { getPendingRemoteEvents(): readonly { agentId: string; event: string }[] } | undefined = ctx.get('typertGateway')
    let approval = approvals.size > 0
    let forwarded = 0
    for (const wait of gateway?.getPendingRemoteEvents() ?? []) {
      if (wait.agentId !== parent.id) continue
      if (wait.event === 'approval/request') approval = true
      if (wait.event === 'user-questions/request') forwarded++
    }
    if (forwarded > open.size) approval = true
    const current = new Map<string | symbol, Batch>(open)
    const projection = ctx.get('sessionProjections')?.getProjections(session, ['userQuestions'])
    if (projection && !('error' in projection)) {
      for (const { callId, state, questions } of projection.values.userQuestions?.active ?? []) {
        // An open projected call is not yet (or no longer) a live answerer. Only the
        // waterfall above can settle it. Late replies go through the host's own queue.
        if (state !== 'continued') continue
        const queued = (message: Agent['inbox']['nextStep'][number]) =>
          message.source.kind === 'user-question-reply' && message.source.callId === callId
        if (parent.inbox.nextStep.some(queued) || parent.inbox.nextTurn.some(queued)) continue
        current.set(callId, { state, questions, submit: answer => ctx.get('userQuestions')?.answer(parent, callId, answer) ?? false })
      }
    }
    // Bind an opaque id to this exact question set. A timeout, changed options, or
    // a subsequent call reusing a question id must not inherit an in-flight decision.
    const next = new Map<string | symbol, { id: string; signature: string }>()
    const batches = new Map<string, Batch>()
    for (const [key, batch] of current) {
      if (batch.questions.some(q => q.intent !== undefined)) { approval = true; continue }
      const signature = JSON.stringify(batch.questions)
      const previous = tickets.get(key)
      const id = previous?.signature === signature ? previous.id : randomUUID()
      next.set(key, { id, signature })
      batches.set(id, batch)
    }
    tickets = next
    return { approval, batches }
  }

  return {
    context() {
      const snapshot = ctx.get('sessionProjections')?.getProjections(session, ['contextPressure'])
      if (snapshot && !('error' in snapshot) && snapshot.values.contextPressure) return snapshot.values.contextPressure
      return ctx.get('tokenMeter')?.contextPressure(session) ?? {}
    },
    pending() {
      const { approval, batches } = scan()
      const questions = Array.from(batches, ([id, batch]) => ({ id, state: batch.state, questions: structuredClone(batch.questions) }))
      return { approval, questions }
    },
    answer(id, answers) {
      const { approval, batches } = scan()
      const batch = batches.get(id)
      if (approval || !batch || ctx.get('agents')?.get(parent.id) !== parent) return false
      const answer = validate(batch.questions, answers)
      if (!answer) return false
      try { return batch.submit(answer) } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'REPLY_QUEUED') return false
        throw error
      }
    },
    async compact() {
      if (scan().approval) throw new Error('主会话正在等待用户审批。')
      const execution = await ctx.get('commands')?.execute(parent, '/compact', [], ctx.fiber.signal)
      if (!execution) throw new Error('主会话没有可用的 /compact 命令。')
      if (execution.result.kind === 'error') throw new Error(execution.result.text)
    },
    subscribe(changed) {
      if (!listeners.size) listen()
      listeners.add(changed)
      return () => {
        if (!listeners.delete(changed) || listeners.size) return
        for (const dispose of disposers.splice(0)) dispose()
        open.clear()
        approvals.clear()
        tickets.clear()
      }
    },
  }
}

import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createAssistantMessage, createToolResultMessage, ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore, { Session } from '@deepseek-ai/dsh-session-store'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import UserQuestionService, { type AskUserQuestionAnswer, type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { createSupervisorHost } from '../src/runtime/supervisor-host.ts'

const route = { provider: 'offline', model: 'test' }
const choice = { id: 'colour', question: 'Colour?', options: [{ label: 'red' }, { label: 'blue' }] }
const red = { colour: ['red'] }
const human = { answers: [{ id: 'colour', selected: ['blue'] }] }

// Real Cordis waterfall, rc.1 Session projections, commands, questions and approvals.
// Only the agent's delivery queue and the human UI are stand-ins; no provider or disk.
async function fixture(t: TestContext) {
  const ctx = new Context()
  const plugins = [ctx.plugin(SessionDataService, []), ctx.plugin(SessionStore), ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(TokenMeter), ctx.plugin(UserQuestionService), ctx.plugin(ApprovalService), ctx.plugin(CommandRuntime)]
  for (const plugin of plugins) await plugin
  const id = SessionId('parent')
  const data = new ArraySessionData({ header: buildSessionHeader(id), events: [], inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
  const session = Session.fromData(data, { mode: 'create' })
  const detach = ctx.get('sessions')!.enter(session)
  ctx.get('sessions')!.announce(session)
  const queue: UserMessage[] = []
  const parent = { ctx, session, id, inbox: { nextStep: queue, nextTurn: [] }, steer: (msg: UserMessage) => queue.push(msg) } as unknown as Agent
  const agents = new Map([[id, parent]])
  ctx.provide('agents', agents)
  const remote: Array<{ event: string; agentId: string }> = []
  ctx.provide('typertGateway', { getPendingRemoteEvents: () => remote })
  const ui = Promise.withResolvers<AskUserQuestionAnswer>()
  const cards: Array<AbortSignal | undefined> = []
  ctx.on('user-questions/request', request => {
    cards.push(request.signal)
    return new Promise((resolve, reject) => {
      request.signal?.addEventListener('abort', () => reject(request.signal?.reason), { once: true })
      ui.promise.then(resolve, reject)
    })
  })
  let changes = 0
  const host = createSupervisorHost(ctx, parent)
  const off = host.subscribe(() => { changes++ })
  t.after(async () => {
    off(); detach()
    for (const plugin of plugins.reverse()) await plugin.dispose()
  })
  const batch = () => {
    const { questions } = host.pending()
    assert.equal(questions.length, 1)
    return questions[0] as { id: string; state: string; questions: AskUserQuestionItem[] }
  }
  return { ctx, host, session, parent, agents, queue, remote, ui, cards, batch, off, changes: () => changes, ask: ctx.get('userQuestions')! }
}

test('host context uses the actual recorded route, prompt usage and next-request projection', async t => {
  const { session, host } = await fixture(t)
  assert.deepEqual(host.context(), {})
  session.append('request/context', { ...route, contextWindow: 1000 })
  session.append('assistant/message', { turn: 1, step: 1, stream: [],
    message: createAssistantMessage({ source: route, content: [{ type: 'text', text: 'output' }] }),
    usage: { inputTokens: 80, cacheReadTokens: 32, cacheWriteTokens: 8, outputTokens: 12 } }, { surfaceOp: 'append' })
  const pressure = host.context() as { pressureTokens: number; projectedTokens: number; contextWindow: number }
  assert.equal(pressure.contextWindow, 1000)
  assert.equal(pressure.pressureTokens, 120)
  assert.ok(pressure.projectedTokens > pressure.pressureTokens)
})

test('host awaits the scoped /compact execution, including command/done, and propagates errors', async t => {
  const { ctx, host, parent, session } = await fixture(t)
  await assert.rejects(host.compact(), /compact/)
  const done = Promise.withResolvers<void>()
  const remove = ctx.get('commands')!.register({ name: 'compact', description: 'test', async handler(invocation) {
    assert.equal(invocation.agent, parent)
    assert.equal(invocation.rawInput, '')
    assert.deepEqual(invocation.attachments, [])
    assert.ok(invocation.signal instanceof AbortSignal)
    await done.promise
    return { kind: 'success' }
  } })
  let resolved = false
  const pending = host.compact().then(() => { resolved = true })
  assert.equal((await session.readEvents()).at(-1)?.type, 'command/run')
  assert.equal(resolved, false)
  done.resolve()
  await pending
  assert.equal((await session.readEvents()).at(-1)?.type, 'command/done')
  remove()
  ctx.get('commands')!.register({ name: 'compact', description: 'test', handler: () => ({ kind: 'error', text: 'busy' }) })
  await assert.rejects(host.compact(), /busy/)
})

test('foreground answers validate the whole batch and dismiss only the UI, not the tool', async t => {
  const { host, ask, parent, cards, batch, changes } = await fixture(t)
  const tool = new AbortController()
  const questions = [choice, { ...choice, id: 'colours', multiSelect: true }, { id: 'note', question: 'Why?' }]
  const waiting = ask.askTimed({ agent: parent, questions, signal: tool.signal }, ToolCallId('timed'), 10_000)
  await Promise.resolve()
  assert.ok(changes() > 0)
  const shown = batch()
  const id = shown.id
  assert.equal(shown.state, 'open')
  assert.deepEqual(shown.questions, questions)
  shown.questions[0]!.options![0]!.label = 'forged'
  const valid = { ...red, colours: ['red', 'blue'], note: ['because'] }
  assert.equal(host.answer('stale', valid), false)
  for (const invalid of [red, { ...valid, extra: ['x'] }, { ...valid, colour: ['forged'] },
    { ...valid, colour: ['red', 'blue'] }, { ...valid, colours: ['red', 'red'] }, { ...valid, colours: [] },
    { ...valid, note: [' '] }, { ...valid, note: ['a', 'b'] }, Object.create(valid)]) {
    assert.equal(host.answer(id, invalid), false)
  }
  assert.equal(cards[0]?.aborted, false)
  assert.equal(host.answer(id, valid), true)
  assert.equal(host.answer(id, valid), false)
  assert.deepEqual(await waiting, { answers: [
    { id: 'colour', selected: ['red'] }, { id: 'colours', selected: ['red', 'blue'] }, { id: 'note', selected: [], custom: 'because' },
  ] })
  assert.equal(cards[0]?.aborted, true)
  assert.equal(tool.signal.aborted, false)
  assert.deepEqual(host.pending(), { approval: false, questions: [] })
})

test('a live human response, cancellation, or disposal withdraws the exact foreground ticket', async t => {
  const { host, ask, parent, batch, ui, cards, off, changes } = await fixture(t)
  const tool = new AbortController()
  const first = ask.ask({ agent: parent, questions: [choice], signal: tool.signal })
  const old = batch().id
  tool.abort()
  assert.deepEqual(host.pending().questions, [])
  assert.equal(host.answer(old, red), false)
  await assert.rejects(first)
  const second = ask.ask({ agent: parent, questions: [choice] })
  const fresh = batch().id
  assert.notEqual(fresh, old)
  assert.equal(host.answer(old, red), false)
  const another = ask.ask({ agent: parent, questions: [choice] })
  const other = (host.pending().questions as { id: string }[]).find(q => q.id !== fresh)!
  assert.equal(host.answer(other.id, red), true)
  assert.deepEqual((await another).answers[0]?.selected, ['red'])
  assert.equal(batch().id, fresh)
  off(); off()
  const count = changes()
  assert.equal(host.answer(fresh, red), false)
  assert.equal(cards[1]?.aborted, false)
  ui.resolve(human)
  assert.deepEqual(await second, human)
  assert.equal(changes(), count)
})

test('tickets are bound to one live parent and the exact options shown to the supervisor', async t => {
  const { parent, agents, ask, host, batch, ui } = await fixture(t)
  const sibling = { ...parent, id: SessionId('sibling') }
  agents.set(sibling.id, sibling)
  const unrelated = ask.ask({ agent: sibling, questions: [choice] })
  assert.deepEqual(host.pending(), { approval: false, questions: [] })
  const item = structuredClone(choice)
  const waiting = ask.ask({ agent: parent, questions: [item] })
  const old = batch().id
  item.options.push({ label: 'green' })
  assert.equal(host.answer(old, red), false)
  const fresh = batch().id
  assert.notEqual(fresh, old)
  agents.set(parent.id, { ...parent })
  assert.equal(host.answer(fresh, red), false)
  ui.resolve(human)
  assert.deepEqual(await unrelated, human)
  assert.deepEqual(await waiting, human)
  assert.deepEqual(host.pending(), { approval: false, questions: [] })
})

test('continued timed questions use the rc.1 userQuestions service, not a synthetic reply', async t => {
  const { host, session, queue, batch, changes } = await fixture(t)
  const callId = ToolCallId('late')
  const name = 'ask_user_question'
  session.append('request/header', { header: { config: route, tools: [{ name, description: 'test',
    parameters: { type: 'object', properties: { timeout: { type: 'integer' } } } }] }, reason: 'initial' })
  session.append('tool/call', { turn: 1, step: 1, callId, name, arguments: JSON.stringify({ questions: [choice] }) })
  assert.equal(host.pending().questions.length, 0)
  session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId, isError: false,
    content: [{ type: 'text', text: JSON.stringify({ pending: true, callId }) }] }) }, { surfaceOp: 'append' })
  await Promise.resolve()
  assert.ok(changes() > 0)
  const { id, state } = batch()
  assert.equal(state, 'continued')
  assert.equal(host.answer(id, { colour: ['unlisted'] }), false)
  assert.equal(host.answer(id, red), true)
  assert.equal(host.answer(id, red), false)
  assert.equal(queue.length, 1)
  assert.deepEqual(queue[0]!.source, { kind: 'user-question-reply', callId, outcome: 'answered' })
  session.append('user/message', queue.shift()!, { surfaceOp: 'append' })
  assert.deepEqual(host.pending().questions, [])
  assert.equal(host.answer(id, red), false)
})

test('only the user can decide approvals and plan reviews, even alongside an ordinary question', async t => {
  const { ctx, parent, session, ask, host, batch, ui, cards, remote } = await fixture(t)
  const pending = ask.ask({ agent: parent, questions: [choice] })
  const id = batch().id
  session.append('turn/start', { turn: 1 })
  const decision = Promise.withResolvers<'rejected'>()
  ctx.on('approval/request', () => decision.promise)
  const approval = ctx.get('approval')!.request({ agent: parent, toolName: 'test' })
  assert.equal(host.pending().approval, true)
  assert.equal(host.answer(id, red), false)
  await assert.rejects(host.compact(), /审批/)
  decision.resolve('rejected')
  assert.equal(await approval, 'rejected')
  assert.equal(host.pending().approval, false)
  const signal = new AbortController().signal
  const guarded = [{ kind: 'approval', approve: 'red', reject: 'blue' }, { kind: 'plan-review', approve: 'red' }] as const
  const requests = guarded.map(intent => ask.ask({ agent: parent, signal, questions: [{ ...choice, intent, detail: 'review' }] }))
  assert.equal(host.pending().approval, true)
  assert.equal(batch().id, id)
  assert.equal(host.answer(id, red), false)
  assert.equal(cards[1], signal)
  assert.equal(cards[2], signal)
  ui.resolve(human)
  for (const item of [pending, ...requests]) assert.deepEqual(await item, human)
  assert.equal(host.answer(id, red), false)
  remote.push({ agentId: 'other', event: 'approval/request' })
  assert.equal(host.pending().approval, false)
  for (const event of ['approval/request', 'user-questions/request']) {
    remote.push({ agentId: parent.id, event })
    assert.deepEqual(host.pending(), { approval: true, questions: [] })
    remote.pop()
  }
})

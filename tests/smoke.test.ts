import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { AgentRegistry, type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage, LlmAdapter, LlmRuntime, ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, SessionLogOffset, type SessionHeader } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { MEMORY_SETTINGS_SCHEMA, normalizeMemorySettings, readHostUserSettings } from '../src/contracts/settings.ts'
import { buildMemoryWakePrompt, buildSupervisorWakePrompt } from '../src/agent/prompt.ts'
import { buildMaintainerTools } from '../src/agent/maintainer-tools.ts'
import { DshSessionMaintainer, acquireWorkerLock } from '../src/agent/session-maintainer.ts'
import { ObserverAgent } from '../src/agent/observer-model.ts'
import { prepareResearch } from '../src/agent/research.ts'
import { resolveMemoryPaths } from '../src/storage/space-fs.ts'
import { mergeWithSharedConfig } from '../src/storage/shared-config.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'
import { DshMemoryRemote } from '../src/runtime/remote.ts'
import { projectDshEventsToDialogue, syncSingleDshSession } from '../src/sync/dsh-dialogue.ts'
import { MemorySqliteStore, formatDialogueSlice } from '../src/storage/sqlite-store.ts'
import { draftStage, supervisorChannels, tabDraft } from '../src/client/supervisor-channel.ts'
import { emptyView } from '../src/runtime/supervisor.ts'
import { modelCatalogSchema, modelEffortsSchema, overviewSchema, supervisorInputSchema, updateSettingsInputSchema } from '../src/contracts/remote-schema.ts'

function memory(t: TestContext, ctx?: Context) {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-memory-'))
  const settings = normalizeMemorySettings({ dir: rootDir })
  const runtime = new MemoryRuntime({ getSettings: () => settings, ...(ctx && { ctx }) })
  t.after(async () => {
    await runtime.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  })
  return runtime
}

test('memory, local recall and rollback', async t => {
  const runtime = memory(t)
  runtime.saveMemoryManual('原记忆')
  writeFileSync(join(runtime.recall().libraryDir, 'guide.md'), '# 部署\n用 devctl 发布')
  writeFileSync(join(runtime.getStatus().dir, 'supervisor', '工程设计.md'), '# 工程设计\n先算现成手段能覆盖到哪')
  const memSearch = (await runtime.deepRecall({ query: 'devctl', noSync: true })).text
  assert.match(memSearch, /memory\/guide\.md:L/)
  assert.doesNotMatch(memSearch, /library\//)
  const supSearch = (await runtime.deepRecall({ query: '现成手段', noSync: true })).text
  assert.doesNotMatch(supSearch, /supervisor\/工程设计\.md/)
  runtime.saveMemoryManual('新记忆')
  assert.equal(runtime.recall().memory.trim(), '新记忆')
  runtime.rollbackSnapshot(runtime.getStatus().snapshots[0]!.id)
  assert.equal(runtime.recall().memory.trim(), '原记忆')
  const rebuilt = await runtime.rebuild()
  assert.equal(runtime.recall().memory.trim(), '')
  assert.ok(rebuilt.snapshotId > 0)
})

const quota = { code: 'QUOTA', status: 429, message: 'Offline quota exhausted' } as const
type BeforeText = (text: string, request: GenerateOptions) => Promise<void>
async function offlineHost(ctx: Context, replies: (string | typeof quota | { name: string; args: object })[], provider = 'offline', beforeText?: BeforeText) {
  const plugins = [ctx.plugin(SessionDataService, []), ctx.plugin(SessionStore), ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(AgentRegistry), ctx.plugin(SystemPrompt), ctx.plugin(ToolsService), ctx.plugin(LlmRuntime), ctx.plugin(AgentLoop)]
  for (const plugin of plugins) await plugin
  const removeRoot = ctx.get('tools')!.setRoot(new NativeToolRegistry())
  const removeModel = ctx.get('llm')!.registerAdapter([provider], new class extends LlmAdapter {
    override async listModels(provider: string) {
      return ['writer', 'critic', 'desktop'].map(id => ({ id, provider, name: id }))
    }
    override async resolveModel(provider: string, id: string) {
      const efforts = ['low', 'high'].map(name => ({ id: ReasoningEffortId(name), name }))
      return { provider, id, name: id, reasoning: { efforts } }
    }
    override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      let next = replies.shift()
      if (!next) throw new Error('Unexpected model call')
      // One fixture describes one judgment, delivered over the real tool + natural answer path.
      if (typeof next === 'string' && /^\{"(?:observation|reply)":/.test(next)) {
        const { reply, observation, ...fields } = JSON.parse(next)
        const args = Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null && value !== ''))
        next = reply || observation
        if (Object.keys(args).length) {
          replies.unshift(next as string)
          next = { name: 'supervisor_action', args }
        }
      }
      if (typeof next !== 'string') {
        if ('code' in next) {
          yield { type: 'finish', reason: { kind: 'error', failure: next } }
          return
        }
        yield { type: 'tool-call-delta', index: 0, id: `call-${replies.length}` as never, name: next.name, argumentsDelta: JSON.stringify(next.args) }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (beforeText) await beforeText(next, request)
      yield { type: 'text-delta', index: 0, text: next }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }())
  return async () => {
    removeModel(); removeRoot()
    for (const plugin of plugins.reverse()) await plugin.dispose()
  }
}

test('the observer inherits tool declarations, but only read calls can execute and the parent queue is untouched', async t => {
  const ctx = new Context()
  const stop = await offlineHost(ctx, ['初稿', { name: 'write', args: {} }, { name: 'read', args: {} }, '已核对'])
  const effects: string[] = []
  const tools = ctx.get('tools')!
  const unregister = ['read', 'write'].map(name => tools.register(defineTool({ name, description: name, parameters: {},
    output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
    async execute() { effects.push(name); return name },
  })))
  const data = new ArraySessionData({ header: buildSessionHeader(SessionId('read-only')), events: [],
    inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
  const main = await ctx.get('agents')!.createFromData(data, { agentOptions: { provider: 'offline', model: 'test' } })
  t.after(async () => { await main.dispose(); unregister.forEach(fn => fn()); await stop() })
  const prompt = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  main.agent.followup(prompt('写稿'))
  await main.agent.whenIdle()
  const pending = prompt('下一步')
  main.agent.inbox.append('next-turn', pending)
  const seed = await main.agent.session.readEvents()
  const observer = new ObserverAgent(ctx, main.agent, () => true, seed)
  const results: boolean[] = []
  const off = ctx.on('session/event', (session, event) => {
    if (session !== main.agent.session && event.type === 'tool/result') results.push(event.data.message.isError)
  })
  try {
    assert.equal(await observer.run('核对', AbortSignal.timeout(5000)), '已核对')
    assert.deepEqual(effects, ['read'])
    assert.deepEqual(results, [true, false])
    assert.deepEqual(main.agent.inbox.nextTurn, [pending])
    assert.deepEqual(await main.agent.session.readEvents(), seed)
  } finally { off(); await observer.dispose() }
})

test('only seeded Codex observers opt into parent cache affinity, with no dependency on the connector', async t => {
  const ctx = new Context()
  const provider = 'openai-codex'
  const stop = await offlineHost(ctx, ['initial', 'legacy', 'blind', 'observe', 'private'], provider)
  const data = new ArraySessionData({ header: buildSessionHeader(SessionId('main')), events: [],
    inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
  const main = await ctx.get('agents')!.createFromData(data, { agentOptions: { provider, model: 'test' } })
  t.after(async () => { await main.dispose(); await stop() })
  main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'seed' }] }))
  await main.agent.whenIdle()
  const seed = await main.agent.session.readEvents()
  const signal = AbortSignal.timeout(5000)
  const legacy = new ObserverAgent(ctx, main.agent, () => true, seed)
  try { assert.equal(await legacy.run('legacy', signal), 'legacy') } finally { await legacy.dispose() }
  const linked: Agent[] = []
  class Cache extends Service {
    constructor(context: Context) { super(context, 'openaiCodexForkCache') }
    attach(observer: Agent, parent: Agent) {
      assert.equal(parent, main.agent)
      assert.equal(observer.session.header.parentSession, parent.id)
      assert.equal(observer.session.header.isSeeded, true)
      linked.push(observer)
    }
  }
  const cache = ctx.plugin(Cache)
  await cache
  const exam = new ObserverAgent(ctx, main.agent, () => true, 'exam')
  const observer = new ObserverAgent(ctx, main.agent, () => true, seed)
  try {
    assert.equal(await exam.run('exam', signal), 'blind')
    assert.equal(linked.length, 0)
    assert.equal(await observer.run('observe', signal), 'observe')
    assert.equal(await observer.run('private', signal), 'private')
    assert.equal(linked.length, 1)
    assert.notEqual(linked[0]!.id, main.agent.id)
    assert.deepEqual(await main.agent.session.readEvents(), seed)
  } finally {
    await observer.dispose()
    await exam.dispose()
    await cache.dispose()
  }
})

async function offlineFork(t: TestContext, replies: (string | typeof quota)[], blank = false, beforeText?: BeforeText) {
  const ctx = new Context()
  // Node's after hooks run in registration order; release SQLite before removing the temp directory.
  let store: MemorySqliteStore | undefined
  t.after(() => store?.close())
  const runtime = memory(t, ctx)
  const stop = await offlineHost(ctx, replies, 'offline', beforeText)
  const sessionId = SessionId('main')
  const data = new ArraySessionData({ header: buildSessionHeader(sessionId, { cwd: runtime.getStatus().dir + '/work' }), events: [], inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
  const main = await ctx.get('agents')!.createFromData(data, { agentOptions: { provider: 'offline', model: 'test' } })
  const prompts: { id: string; text: string }[] = []
  const off = ctx.on('session/event', (session, event) => {
    if (session.id !== sessionId && event.type === 'user/message' && event.data.source.kind === 'vibe-memory-observation') {
      const block = event.data.content[0]
      if (block?.type === 'text') prompts.push({ id: session.id, text: block.text })
    }
    runtime.observer(session.id)?.event(event)
  })
  const inserted = ctx.on('agent/inbox/inserted', ({ agent, message }) => runtime.observer(agent.id)?.inbox(message, false))
  const discarded = ctx.on('agent/inbox/discarded', ({ agent, message }) => runtime.observer(agent.id)?.inbox(message, true))
  t.after(async () => {
    off(); inserted(); discarded(); await main.dispose(); await stop()
  })
  if (!blank) {
    main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '请写稿' }] }))
    await main.agent.whenIdle()
  }
  await runtime.supervise({ sessionId, action: 'start' })
  const view = () => runtime.observer(sessionId)!.snapshot()
  await t.waitFor(() => assert.ok(!view().busy && view().canAsk))
  store = new MemorySqliteStore(join(runtime.getStatus().dir, '.meta', 'state.sqlite'))
  return { main, runtime, sessionId, view, store, prompts, agents: ctx.get('agents')! }
}

test('the native side session stays live after a turn and its composer replaces the fork, never the parent', async t => {
  const replies = ['正文', '看过了', '只在这里答', '新判断']
  const { main, runtime, sessionId, view, agents, store } = await offlineFork(t, replies)
  const firstId = SessionId(view().forkId!)
  const first = agents.get(firstId)!
  assert.equal(first.status, 'idle')
  assert.equal(first.session.header.origin, 'side')
  assert.equal(first.session.header.parentSession, sessionId)
  assert.equal(first.session.header.cwd, main.agent.session.header.cwd)
  assert.ok(first.ctx.get('tools')!.get('supervisor_action', first))
  assert.equal(main.agent.ctx.get('tools')!.get('supervisor_action', main.agent), undefined)
  await assert.rejects(runtime.supervise({ sessionId: firstId, action: 'start' }), /分叉/)
  const parent = await main.agent.session.readEvents()
  const input = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '私聊原话' }] })
  first.followup(input)
  await t.waitFor(() => assert.equal(view().history.at(-1)?.text, '只在这里答'))
  const secondId = SessionId(view().forkId!)
  assert.notEqual(secondId, firstId)
  await t.waitFor(() => assert.equal(agents.get(firstId), undefined))
  assert.equal(await syncSingleDshSession({ listSessions: async () => [], readSession: async () => { throw new Error('private fork read') } }, store, secondId).then(r => r.skipped), true)
  const log = await agents.get(secondId)!.session.readEvents()
  assert.equal(log.filter(e => e.type === 'user/message' && e.data.id === input.id).length, 1)
  assert.ok(log.some(e => e.type === 'session/end-seed'))
  assert.deepEqual(log.filter(e => e.type === 'assistant/message').map(e => e.data.message.content[0]?.text), ['正文', '只在这里答'])
  assert.deepEqual(await main.agent.session.readEvents(), parent)
  await runtime.supervise({ sessionId, action: 'refresh' })
  await t.waitFor(() => assert.equal(view().observation, '新判断'))
  const thirdId = SessionId(view().forkId!)
  assert.notEqual(thirdId, secondId)
  assert.equal(agents.get(secondId), undefined)
  assert.ok(agents.get(thirdId))
  await runtime.supervise({ sessionId, action: 'stop' })
  await t.waitFor(() => assert.equal(agents.get(thirdId), undefined))
  assert.deepEqual(replies, [])
})

test('a real DSH fork can relay a suggestion without impersonating the user or leaking private chat', async t => {
  let received: GenerateOptions['messages'] = []
  const { main, runtime, sessionId, view, store } = await offlineFork(t, [
    '初稿', JSON.stringify({ observation: '缺例子', suggestion: '补个例子', action: { kind: 'send' } }), JSON.stringify({ reply: '私聊答复', action: { kind: 'none' } }),
    '二稿', JSON.stringify({ observation: '已补例子', suggestion: null, note: '' }),
  ], false, async (text, request) => { if (text === '二稿') received = request.messages })
  await runtime.supervise({ sessionId, action: 'ask', text: '私聊问题' })
  await t.waitFor(() => assert.equal(view().history.at(-1)?.text, '私聊答复'))
  await runtime.supervise({ sessionId, action: 'auto', auto: true })
  await t.waitFor(() => assert.equal(view().observation, '已补例子'))
  assert.equal(view().auto, true)
  assert.equal(view().standby, true)
  assert.equal(view().sent, 1)
  const { session } = main.agent
  const log = await session.readEvents()
  assert.doesNotMatch(JSON.stringify(log), /私聊/)
  const relay = log.findLast(e => e.type === 'user/message')
  assert.equal(relay?.type, 'user/message')
  assert.equal(relay.data.source.kind, 'vibe-memory-supervisor')
  assert.deepEqual(relay.data.content, [{ type: 'text', text: '[监督者]：补个例子' }])
  assert.deepEqual(received.findLast(m => m.role === 'user')?.content, relay.data.content)
  assert.doesNotMatch(JSON.stringify(received), /私聊/)
  const { turns } = projectDshEventsToDialogue(session.header, log)
  assert.deepEqual(turns.map(t => t.role), ['user', 'assistant', 'supervisor', 'assistant'])
  assert.equal(turns[2]!.text, '[监督者代发] 补个例子')
  const cases = store.observerCases()
  assert.equal(cases.length, 1)
  const receipt = cases[0]!
  assert.equal(receipt.replySource, 'relay')
  assert.equal(receipt.replySeq, relay.seq)
  assert.match(receipt.scene, /初稿/)
  assert.equal(receipt.reply, '补个例子')
  assert.equal(receipt.outcome?.assistant, '二稿')
  assert.equal(receipt.outcome?.end, 'completed')
  assert.doesNotMatch(JSON.stringify(receipt), /私聊/)
})

test('restoring a live DSH session reloads coaching and switches without replaying a previous command', async t => {
  const { main, runtime, sessionId, view, prompts, store } = await offlineFork(t, [
    '初稿', JSON.stringify({ observation: '等用户', suggestion: null }),
    JSON.stringify({ reply: '以后只盯原稿', note: '查看原件', auto: true, action: { kind: 'none' } }),
    '真人发起的新一轮', JSON.stringify({ observation: '已核对', suggestion: null }),
  ])
  await runtime.supervise({ sessionId, action: 'ask', text: '自动盯着，别只听汇报' })
  await t.waitFor(() => assert.equal(view().auto, true))
  const timeline = view().timeline
  const prefix = await main.agent.session.readEvents()
  runtime.stopObserver(sessionId)
  assert.equal(store.supervisorEnabled(sessionId), true)
  runtime.restoreObserver(main.agent)
  assert.deepEqual(view().timeline, timeline)
  assert.ok(view().standby && view().auto && !view().busy && !view().suggestion)
  assert.equal(prompts.length, 2)
  assert.deepEqual(await main.agent.session.readEvents(), prefix)
  main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '这回看一下' }] }))
  await t.waitFor(() => assert.equal(view().observation, '已核对'))
  const payload = JSON.parse(prompts.at(-1)!.text.split('\n').at(-1)!)
  assert.equal(payload.note, '查看原件')
  assert.equal(payload.feedback, '这回看一下')
  assert.deepEqual(payload.pendingChat, [])
  await runtime.supervise({ sessionId, action: 'stop' })
  assert.equal(store.supervisorEnabled(sessionId), false)
})

test('private one-shot stop and correct uses the real DSH cancellation latch without enabling auto', async t => {
  const started = Promise.withResolvers<void>()
  const hold = Promise.withResolvers<void>()
  const { main, runtime, sessionId, view } = await offlineFork(t, [
    '背景', JSON.stringify({ observation: '观望' }), '原任务中',
    JSON.stringify({ reply: '我会纠正范围', action: { kind: 'stop_send' }, suggestion: '只写黄金三章' }),
    '新稿', JSON.stringify({ observation: '已纠正' }),
  ], false, async text => { if (text === '原任务中') { started.resolve(); await hold.promise } })
  try {
    main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '动笔' }] }))
    await started.promise
    await runtime.supervise({ sessionId, action: 'ask', text: '停掉它，让它只写黄金三章' })
    await t.waitFor(() => assert.equal(view().sent, 1))
  } finally { hold.resolve() }
  await t.waitFor(() => assert.equal(view().observation, '已纠正'))
  const log = await main.agent.session.readEvents()
  assert.ok(log.some(e => e.type === 'turn/end' && e.data.reason.kind === 'aborted'))
  assert.deepEqual(log.filter(e => e.type === 'user/message' && e.data.source.kind === 'vibe-memory-supervisor')
    .map(e => e.data.content), [[{ type: 'text', text: '[监督者]：只写黄金三章' }]])
  assert.equal(view().auto, false)
})

test('standby accepts private questions without relaying them or losing the next automatic turn', async t => {
  const silent = JSON.stringify({ observation: '暂无新任务', suggestion: null, note: '' })
  const advice = JSON.stringify({ observation: '缺例子', suggestion: '补个例子', action: { kind: 'send' } })
  const { main, runtime, sessionId, view, prompts } = await offlineFork(t, ['回顾', silent,
    JSON.stringify({ reply: '私下答复', suggestion: null }), '初稿', advice, '二稿', silent])
  const armed = await runtime.supervise({ sessionId, action: 'auto', auto: true })
  assert.ok(armed.auto && armed.standby && armed.canAsk)
  const { session } = main.agent
  const before = await session.readEvents()
  const asking = await runtime.supervise({ sessionId, action: 'ask', text: '你能驱动 RSI 吗' })
  assert.equal(asking.canAsk, true)
  assert.equal(asking.replying, true)
  assert.deepEqual(asking.history, [{ role: 'user', text: '你能驱动 RSI 吗' }])
  await t.waitFor(() => assert.equal(view().history.at(-1)?.text, '私下答复'))
  assert.equal(view().replying, false)
  assert.match(prompts.at(-1)!.text, /当前开关：已开启/)
  assert.ok(view().auto && view().standby && view().canAsk)
  assert.equal(view().sent, 0)
  assert.equal(view().updatedAt, armed.updatedAt)
  assert.deepEqual(await session.readEvents(), before)
  main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '开始写' }] }))
  await t.waitFor(() => assert.ok(view().sent === 1 && view().standby && view().canAsk))
  assert.equal(view().history.length, 2)
  assert.notEqual(prompts.at(-1)!.id, prompts[0]!.id)
  for (const prompt of prompts.slice(-2)) {
    assert.deepEqual(JSON.parse(prompt.text.split('\n').at(-1)!).supervisorChat, view().history)
  }
  assert.doesNotMatch(JSON.stringify(await session.readEvents()), /驱动 RSI|私下答复/)
  await runtime.supervise({ sessionId, action: 'stop' })
  assert.deepEqual((await runtime.supervise({ sessionId, action: 'read' })).history, [])
})

test('an explicit request in supervisor chat can start a chain past six turns; only suggestions reach the parent', async t => {
  const silent = JSON.stringify({ observation: '等用户', suggestion: null, note: '' })
  const privateReply = JSON.stringify({ reply: '私下的答复', action: { kind: 'send' }, suggestion: '发起构思' })
  const advice = JSON.stringify({ observation: '看过稿子', suggestion: '对照后继续', action: { kind: 'send' } })
  const replies = ['回顾', silent, privateReply, ...Array.from({ length: 8 }, (_, i) => [`稿${i}`, i < 7 ? advice : silent]).flat()]
  const { main, runtime, sessionId, view, prompts } = await offlineFork(t, replies)
  await runtime.supervise({ sessionId, action: 'auto', auto: true })
  await runtime.supervise({ sessionId, action: 'ask', text: '现在驱动，私下指点只给你看' })
  await t.waitFor(() => assert.ok(view().standby && view().sent === 8 && view().canAsk), { timeout: 10000 })
  assert.equal(view().auto, true)
  assert.equal(view().history.length, 2)
  assert.equal(replies.length, 0)
  const log = await main.agent.session.readEvents()
  const { turns } = projectDshEventsToDialogue(main.agent.session.header, log)
  const relayed = turns.filter(t => t.role === 'supervisor')
  assert.equal(relayed.length, 8)
  assert.match(relayed[0]!.text, /发起构思/)
  assert.doesNotMatch(JSON.stringify(log), /私下的答复|私下指点/)
  assert.match(prompts.at(-1)!.text, /已代发 8 次/)
  assert.match(prompts.at(-1)!.text, /私下指点/)
})

test('manual mode shows a privately requested suggestion without sending it, and keeps the chat usable', async t => {
  const { main, runtime, sessionId, view, prompts } = await offlineFork(t, [
    '回顾', JSON.stringify({ observation: '等用户', suggestion: null, note: '' }),
    JSON.stringify({ reply: '建议已经拟好', suggestion: '下一稿' }),
  ])
  const before = await main.agent.session.readEvents()
  await runtime.supervise({ sessionId, action: 'ask', text: '帮我拟一句' })
  await t.waitFor(() => assert.equal(view().suggestion, '下一稿'))
  assert.match(prompts.at(-1)!.text, /当前开关：已关闭/)
  assert.equal(view().canAsk, true)
  assert.equal(view().sent, 0)
  assert.deepEqual(await main.agent.session.readEvents(), before)
})

test('mid-turn coaching is visible to the next fork, without interrupting or messaging the working parent', async t => {
  const hold = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const silent = JSON.stringify({ observation: '等待', suggestion: null, note: '' })
  const { main, runtime, sessionId, view, prompts } = await offlineFork(t, [
    '回顾', silent, '主创交稿', JSON.stringify({ reply: '记下了', observation: '仍在构思', suggestion: null, note: '' }), silent,
  ], false, async text => {
    if (text === '主创交稿') { started.resolve(); await hold.promise }
  })
  try {
    await runtime.supervise({ sessionId, action: 'auto', auto: true })
    main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '开始写' }] }))
    await started.promise
    await runtime.supervise({ sessionId, action: 'ask', text: '私下指点：看真实原件' })
    await t.waitFor(() => assert.equal(view().history.at(-1)?.text, '记下了'))
    assert.equal(main.agent.status, 'running')
    assert.equal(view().sent, 0)
  } finally { hold.resolve() }
  await t.waitFor(() => assert.ok(view().auto && view().standby && view().observation === '等待'))
  assert.match(prompts.at(-1)!.text, /私下指点/)
  assert.match(prompts.at(-1)!.text, /记下了/)
  assert.doesNotMatch(JSON.stringify(await main.agent.session.readEvents()), /私下指点|记下了/)
})

test('the client echoes chat before RPC acknowledgement and swaps the echo for one confirmed message', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() })
  const ack = Promise.withResolvers<void>()
  const channel = supervisorChannels(async input => {
    const view = { ...emptyView(), enabled: true }
    if (input.action === 'ask') {
      await ack.promise
      view.history.push({ role: 'user', text: input.text! })
      view.replying = true
    }
    return view
  })('demo')
  const hook = channel.hooks.supervisor
  const unsubscribe = hook.subscribe(() => {})
  t.after(() => {
    unsubscribe()
    if (original) Object.defineProperty(globalThis, 'document', original)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  const pending = channel.run('ask', { text: '马上显示' })
  assert.equal(hook.getSnapshot().sending, '马上显示')
  ack.resolve()
  await pending
  assert.equal(hook.getSnapshot().sending, undefined)
  assert.deepEqual(hook.getSnapshot().view?.history, [{ role: 'user', text: '马上显示' }])
})

test('auto stays armed across silent judgments and a human turn, and counts only actual relays', async t => {
  const silent = JSON.stringify({ observation: '无需代发', suggestion: null, note: '' })
  const advice = JSON.stringify({ observation: '还缺一处', suggestion: '补个例子', action: { kind: 'send' } })
  const replies = ['回顾', silent, '初稿', silent, '修订', advice, '已补', silent]
  const { main, runtime, sessionId, view } = await offlineFork(t, replies)
  const armed = await runtime.supervise({ sessionId, action: 'auto', auto: true })
  assert.equal(armed.auto, true)
  assert.equal(armed.standby, true)
  assert.equal(armed.sent, 0)
  assert.equal(replies.length, 6)
  const send = (text: string) => main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
  send('开始写')
  await t.waitFor(() => assert.ok(view().standby && view().updatedAt > armed.updatedAt))
  assert.equal(view().sent, 0)
  send('再看看')
  await t.waitFor(() => assert.ok(view().sent === 1 && view().canAsk))
  assert.equal(view().auto, true)
  assert.equal(view().standby, true)
  const { session } = main.agent
  const { turns } = projectDshEventsToDialogue(session.header, await session.readEvents())
  assert.deepEqual(turns.map(t => t.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'supervisor', 'assistant'])
  assert.equal(replies.length, 0)
})

async function stoppedRelay(t: TestContext, next: string[]) {
  const started = Promise.withResolvers<void>()
  const hold = Promise.withResolvers<void>()
  const ctx = await offlineFork(t, ['背景', JSON.stringify({ observation: '初稿', suggestion: '原任务', action: { kind: 'send' } }), '进行中', ...next], false, async text => {
    if (text === '进行中') { started.resolve(); await hold.promise }
  })
  const { runtime, sessionId, main, view } = ctx
  try {
    await runtime.supervise({ sessionId, action: 'auto', auto: true })
    await started.promise
    main.agent.cancel({ kind: 'user' })
  } finally { hold.resolve() }
  await main.agent.whenIdle()
  const end = (await main.agent.session.readEvents()).findLast(e => e.type === 'turn/end')
  assert.equal(end?.data.reason.kind, 'aborted')
  assert.ok(view().auto && view().standby)
  assert.equal(view().sent, 1)
  assert.equal(view().suggestion, '')
  assert.equal(view().busy, false)
  return ctx
}

test('a chat auto-drive command replaces the old suggestion and starts continuous relay in one action', async t => {
  const { main, runtime, sessionId, view } = await offlineFork(t, [
    '背景', JSON.stringify({ observation: '等候', suggestion: '过时的任务', note: '' }),
    JSON.stringify({ reply: '按新范围驱动', auto: true, action: { kind: 'send' }, suggestion: '只写黄金三章' }),
    '新稿', JSON.stringify({ observation: '再推', suggestion: '继续重构', action: { kind: 'send' } }),
    '修订稿', JSON.stringify({ observation: '交稿', suggestion: null, note: '' }),
  ])
  assert.equal(view().auto, false)
  const asked = await runtime.supervise({ sessionId, action: 'ask', text: '接下来你自动推，只写黄金三章' })
  assert.ok(!asked.auto && asked.replying && asked.canAsk)
  await t.waitFor(() => assert.ok(view().sent === 2 && view().standby && view().observation === '交稿'))
  const log = await main.agent.session.readEvents()
  const sent = log.flatMap(e => e.type === 'user/message' && e.data.source.kind === 'vibe-memory-supervisor' ? [e.data.content[0]] : [])
  assert.deepEqual(sent, ['[监督者]：只写黄金三章', '[监督者]：继续重构'].map(text => ({ type: 'text', text })))
})

test('stop, coach, resend: the revised instruction and subsequent judgments auto-send without toggling again', async t => {
  const { main, runtime, sessionId, view } = await stoppedRelay(t, [
    JSON.stringify({ observation: '已停', reply: '记下了', suggestion: null, note: '' }),
    JSON.stringify({ reply: '按新要求重发', action: { kind: 'send' }, suggestion: '先只写黄金三章' }),
    '新稿', JSON.stringify({ observation: '再推一轮', suggestion: '继续打磨这三章', action: { kind: 'send' } }),
    '修订稿', JSON.stringify({ observation: '新稿已交', suggestion: null, note: '' }),
  ])
  await runtime.supervise({ sessionId, action: 'ask', text: '只写黄金三章' })
  await t.waitFor(() => assert.equal(view().history.at(-1)?.text, '记下了'))
  assert.ok(view().auto && view().standby && view().sent === 1)
  await runtime.supervise({ sessionId, action: 'ask', text: '重发' })
  await t.waitFor(() => assert.ok(view().auto && view().standby && view().observation === '新稿已交'))
  assert.equal(view().sent, 3)
  const log = await main.agent.session.readEvents()
  const sent = log.flatMap(e => e.type === 'user/message' && e.data.source.kind === 'vibe-memory-supervisor' ? [e.data.content[0]] : [])
  assert.deepEqual(sent, ['[监督者]：原任务', '[监督者]：先只写黄金三章', '[监督者]：继续打磨这三章'].map(text => ({ type: 'text', text })))
})

test('after stop a private draft stays unsent across auto toggles until explicitly sent', async t => {
  const { runtime, sessionId, view, prompts } = await stoppedRelay(t, [
    JSON.stringify({ observation: '新指点', reply: '好的', suggestion: '改写开头', note: '' }),
    '新稿', JSON.stringify({ observation: '已改', suggestion: null, note: '' }),
  ])
  await runtime.supervise({ sessionId, action: 'auto', auto: false })
  assert.equal(prompts.length, 1)
  await runtime.supervise({ sessionId, action: 'ask', text: '现在让主创改写开头' })
  await t.waitFor(() => assert.equal(view().suggestion, '改写开头'))
  assert.equal(view().auto, false)
  const armed = await runtime.supervise({ sessionId, action: 'auto', auto: true })
  assert.equal(armed.sent, 0)
  await runtime.supervise({ sessionId, action: 'send', suggestionAt: armed.updatedAt })
  await t.waitFor(() => assert.ok(view().sent === 1 && view().standby && view().observation === '已改'))
})

test('a quota error on the first relay pauses without polling, then a human continuation restores the chain', async t => {
  const advice = JSON.stringify({ observation: '待续', suggestion: '驱动下一轮', action: { kind: 'send' } })
  const replies = ['背景', advice, quota, '首稿', advice, '二稿', JSON.stringify({ observation: '等用户', suggestion: null, note: '' })]
  const { main, runtime, sessionId, view, prompts } = await offlineFork(t, replies)
  await runtime.supervise({ sessionId, action: 'auto', auto: true })
  await main.agent.whenIdle()
  assert.equal(view().quotaPause, 'main')
  assert.ok(view().auto && view().standby && !view().busy)
  assert.equal(view().suggestion, '')
  assert.equal(view().sent, 1)
  assert.equal(prompts.length, 1)
  await runtime.supervise({ sessionId, action: 'refresh' })
  assert.equal(replies.length, 4)
  main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }))
  await t.waitFor(() => assert.ok(view().sent === 2 && view().standby && !view().busy))
  assert.equal(view().quotaPause, null)
  assert.equal(view().auto, true)
  const { session } = main.agent
  const { turns } = projectDshEventsToDialogue(session.header, await session.readEvents())
  assert.deepEqual(turns.filter(t => t.role !== 'assistant').map(t => t.role), ['user', 'supervisor', 'user', 'supervisor'])
  assert.equal(replies.length, 0)
})

test('manual disarm during quota pause remains off after the user retries', async t => {
  const advice = JSON.stringify({ observation: '待续', suggestion: '再试', action: { kind: 'send' } })
  const { main, runtime, sessionId, view } = await offlineFork(t, ['背景', advice, quota, '首稿', advice])
  await runtime.supervise({ sessionId, action: 'auto', auto: true })
  await main.agent.whenIdle()
  assert.equal(view().quotaPause, 'main')
  await runtime.supervise({ sessionId, action: 'auto', auto: false })
  main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }))
  await t.waitFor(() => assert.equal(view().suggestion, '再试'))
  assert.equal(view().quotaPause, null)
  assert.equal(view().auto, false)
  assert.equal(view().sent, 1)
})

test('observer quota pause retries only the observation on refresh, not the completed draft', async t => {
  const advice = JSON.stringify({ observation: '待续', suggestion: '再试', action: { kind: 'send' } })
  const done = JSON.stringify({ observation: '完成', suggestion: null, note: '' })
  const replies = ['背景', advice, '首稿', quota, advice, '二稿', done]
  const { main, runtime, sessionId, view } = await offlineFork(t, replies)
  await runtime.supervise({ sessionId, action: 'auto', auto: true })
  await t.waitFor(() => assert.equal(view().quotaPause, 'observer'))
  assert.ok(view().auto && view().standby)
  assert.equal(view().sent, 1)
  assert.equal(replies.length, 3)
  await runtime.supervise({ sessionId, action: 'refresh' })
  await t.waitFor(() => assert.ok(view().sent === 2 && view().standby && view().observation === '完成'))
  assert.equal(view().quotaPause, null)
  assert.equal(view().auto, true)
  const { session } = main.agent
  const { turns } = projectDshEventsToDialogue(session.header, await session.readEvents())
  assert.deepEqual(turns.filter(t => t.role === 'assistant').map(t => t.text), ['背景', '首稿', '二稿'])
})

test('unchecking while on standby prevents the next suggestion from being sent', async t => {
  const { main, runtime, sessionId, view } = await offlineFork(t, [
    '回顾', JSON.stringify({ observation: '先等', suggestion: null, note: '' }),
    '初稿', JSON.stringify({ observation: '可改', suggestion: '继续', note: '' }),
  ])
  await runtime.supervise({ sessionId, action: 'auto', auto: true })
  assert.equal(view().standby, true)
  await runtime.supervise({ sessionId, action: 'auto', auto: false })
  assert.equal(view().standby, false)
  main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '开始写' }] }))
  await t.waitFor(() => assert.equal(view().suggestion, '继续'))
  assert.equal(view().auto, false)
  assert.equal(view().sent, 0)
})

test('a blank session can wait for its first prompt and an observer error awaits input without disarming auto', async t => {
  const { main, runtime, sessionId, view } = await offlineFork(t, ['初稿', '   '], true)
  await runtime.supervise({ sessionId, action: 'auto', auto: true })
  await t.waitFor(() => assert.ok(view().standby && view().auto))
  assert.equal(view().canAsk, true)
  main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '开写' }] }))
  await t.waitFor(() => assert.ok(view().error))
  assert.equal(view().auto, true)
  assert.equal(view().standby, true)
  assert.equal(view().sent, 0)
})

test('a blank session can start from supervisor chat without copying private context into the parent', async t => {
  const { main, runtime, sessionId, view, prompts } = await offlineFork(t, [
    JSON.stringify({ reply: '私下答复', observation: '等待第一稿', action: { kind: 'send' }, suggestion: '开始构思', note: '' }),
    '初稿', JSON.stringify({ observation: '已交第一稿', suggestion: null, note: '' }),
  ], true)
  await runtime.supervise({ sessionId, action: 'auto', auto: true })
  await t.waitFor(() => assert.ok(view().standby))
  const sent = await runtime.supervise({ sessionId, action: 'ask', text: '按私下约定现在驱动' })
  assert.equal(sent.history[0]?.text, '按私下约定现在驱动')
  await t.waitFor(() => assert.ok(view().sent === 1 && view().standby && view().observation === '已交第一稿'))
  assert.equal(view().history[1]?.text, '私下答复')
  assert.match(prompts.at(-1)!.text, /私下约定/)
  const log = JSON.stringify(await main.agent.session.readEvents())
  assert.match(log, /开始构思/)
  assert.doesNotMatch(log, /私下约定|私下答复/)
})

test('Tab receipts follow the draft through undo, rejected send and retry; edited text stays local', () => {
  const tab = tabDraft()
  const calls: unknown[] = []
  const update = (draft: string, phase = 'plain') => tab.update(draftStage({ draft, phase, attachmentIds: [], queue: [] }),
    (action, fields) => { calls.push({ action, ...fields }) })
  tab.inserted(1, '撤销')
  update('撤销'); update(''); update('撤销', 'sending'); update('')
  assert.deepEqual(calls, [])
  tab.inserted(2, '建议')
  update('建议'); update('修改内容'); update('修改内容', 'sending'); update('修改内容', 'sending')
  update('修改内容'); update('修改内容', 'sending'); update(''); update('别的输入', 'sending')
  assert.deepEqual(calls, [
    { action: 'tab', suggestionAt: 2, text: '建议' }, { action: 'tab', suggestionAt: 2 },
    { action: 'tab', suggestionAt: 2, text: '建议' },
  ])
})

test('identical manual wording is not Tab; committed Tab origins survive real DSH replay', async t => {
  const suggestion = '拿原代码并排看'
  const advice = JSON.stringify({ observation: '缺原件', suggestion, note: '' })
  const { main, runtime, sessionId, view, store } = await offlineFork(t, ['初稿', advice, '二稿', advice, '三稿', advice, '四稿', advice])
  const { session } = main.agent
  const send = async (text: string, tab: boolean) => {
    const suggestionAt = view().updatedAt
    const draft = tabDraft()
    if (tab) draft.inserted(suggestionAt, suggestion)
    draft.update('sending', (action, fields) => runtime.supervise(supervisorInputSchema.parse({ sessionId, action, ...fields })))
    main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await main.agent.whenIdle()
    await t.waitFor(() => assert.ok(view().canAsk && view().updatedAt > suggestionAt))
  }
  await send(suggestion, false)
  await send(suggestion, true)
  await send(`${suggestion}，标出第一次分叉`, true)
  assert.deepEqual(store.observerCases().map(c => c.replySource), ['tab-edited', 'tab', 'manual'])
  assert.deepEqual(store.observerCases().map(c => c.outcome?.assistant), ['四稿', '三稿', '二稿'])
  const log = await session.readEvents()
  assert.doesNotMatch(JSON.stringify(log), /Tab 原样采纳|Tab 修改后发送|\[监督者\]：/)
  const query = { listSessions: async () => [], readSession: async () => ({ session: session.header, events: log }) }
  await syncSingleDshSession(query, store, sessionId)
  const turns = store.getDialogue(`dsh:${sessionId}`)!.turns
  assert.deepEqual(turns.filter(t => t.role === 'user').map(t => t.adoption), [undefined, undefined, 'tab', 'tab-edited'])
  assert.equal(turns[4]!.text, suggestion)
  assert.match(formatDialogueSlice(turns).text, /【用户 · 3 · Tab 原样采纳】/)
  const read = await runtime.deepRecall({ sourceKey: `dsh:${sessionId}`, noSync: true })
  assert.match(read.text, /【用户 · 4 · Tab 修改后发送】/)
  assert.match(store.listRecentWindow()[0]!.lastUserText, /Tab 修改后发送/)
  assert.match(store.searchDialogues('第一次分叉')[0]!.snippet, /Tab 修改后发送/)
  assert.match((await runtime.deepRecall({ query: '第一次分叉', noSync: true })).text, /Tab 修改后发送/)
})

test('discarded queue entries leave no Tab receipt for the next user message', async t => {
  const suggestion = '对比下'
  const advice = JSON.stringify({ observation: '缺比较', suggestion, note: '' })
  const { main, runtime, sessionId, view, store } = await offlineFork(t, ['初稿', advice, '二稿', advice])
  const observer = runtime.observer(sessionId)!
  const suggestionAt = view().updatedAt
  const message = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: suggestion }] })
  await runtime.supervise({ sessionId, action: 'tab', suggestionAt, text: suggestion })
  const discarded = message()
  observer.inbox(discarded, false)
  observer.inbox(discarded, true)
  assert.deepEqual(store.observerCases(), [])
  main.agent.followup(message())
  await main.agent.whenIdle()
  assert.equal(store.tabAdoptions(sessionId).size, 0)
  assert.deepEqual(store.observerCases().map(c => c.replySource), ['manual'])
})

test('two maintainer guides live in their own directories; legacy single guide leaves maintainer/', async t => {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-memory-'))
  mkdirSync(join(rootDir, 'maintainer'), { recursive: true })
  writeFileSync(join(rootDir, 'maintainer', 'AGENTS.md'), '# 旧的单一维护者指引')
  writeFileSync(join(rootDir, 'maintainer', 'QUESTIONS.md'), '## 旧问题\n线索')
  const settings = normalizeMemorySettings({ dir: rootDir })
  const runtime = new MemoryRuntime({ getSettings: () => settings })
  t.after(async () => { await runtime.dispose(); rmSync(rootDir, { recursive: true, force: true }) })
  await runtime.ensureWorkspacesRegistered()

  // A guide in maintainer/ would be inherited by both maintainers (parent AGENTS.md files are loaded).
  assert.equal(existsSync(join(rootDir, 'maintainer', 'AGENTS.md')), false)
  assert.equal(existsSync(join(rootDir, 'maintainer', 'QUESTIONS.md')), false)
  assert.equal(existsSync(join(rootDir, 'AGENTS.md')), false)
  assert.match(readFileSync(join(rootDir, '.meta', 'AGENTS.legacy.md'), 'utf8'), /旧的单一维护者指引/)
  assert.match(readFileSync(join(rootDir, 'maintainer', 'supervisor', 'QUESTIONS.md'), 'utf8'), /## 旧问题/)
  const memoryGuide = readFileSync(join(rootDir, 'maintainer', 'memory', 'AGENTS.md'), 'utf8')
  const supervisorGuide = readFileSync(join(rootDir, 'maintainer', 'supervisor', 'AGENTS.md'), 'utf8')
  assert.match(memoryGuide, /`\.\.\/\.\.\/memory\/MEMORY\.md`/)
  assert.match(memoryGuide, /`\.\.\/\.\.\/\.meta\/sources\/`/)
  assert.doesNotMatch(memoryGuide, /QUESTIONS|memory_blind_test|--target supervisor/)
  assert.match(supervisorGuide, /`\.\.\/\.\.\/supervisor\/SUPERVISOR\.md`/)
  assert.match(supervisorGuide, /`\.\/QUESTIONS\.md`/)
  assert.doesNotMatch(supervisorGuide, /mark-reviewed \S|--target memory|sources register/)
  for (const guide of [memoryGuide, supervisorGuide]) assert.doesNotMatch(guide, /(?<!其)他/)
  assert.equal(readFileSync(join(rootDir, 'supervisor', 'SUPERVISOR.md'), 'utf8'), '')
})

test('memory maintenance and supervisor study use separate sessions and cursors', async t => {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-memory-'))
  isolateDsh(t, rootDir)
  const settings = normalizeMemorySettings({ dir: rootDir })
  const calls: Array<{ role: string; prompt: string }> = []
  const runtime = new MemoryRuntime({
    getSettings: () => settings,
    createMaintainer: ({ role, store }) => ({
      role,
      getSessionId: () => store.getKv(`maintainer_session_id:${role}`) || undefined,
      isRunning: () => false,
      async runTurn(request) {
        calls.push({ role, prompt: request.prompt })
        store.setKv(`maintainer_session_id:${role}`, `${role}-session`)
        return { sessionId: `${role}-session`, reply: '已看' }
      },
      async resetSession() { store.setKv(`maintainer_session_id:${role}`, '') },
      async dispose() {},
    }),
  })
  assert.equal(runtime.getStatus().dir, rootDir)
  const store = new MemorySqliteStore(join(rootDir, '.meta', 'state.sqlite'))
  t.after(async () => { store.close(); await runtime.dispose(); rmSync(rootDir, { recursive: true, force: true }) })

  store.upsertDialogue({
    doc: {
      sourceKey: 'codex:readme', harness: 'codex', sessionId: 'readme', title: '写 README',
      updatedAt: Date.now() + 60_000,
      turns: [{ role: 'user', text: '写个 README' }, { role: 'assistant', text: '写好了' }],
    },
    watermark: 'w1',
  })
  writeFileSync(join(rootDir, 'maintainer', 'supervisor', 'QUESTIONS.md'), '## 写文档时用户站在哪看\n线索')

  const maintained = await runtime.maintain({ manual: true })
  assert.equal(maintained.ran, true)
  assert.equal(calls[0]!.role, 'memory')
  assert.match(calls[0]!.prompt, /codex:readme/)
  assert.doesNotMatch(calls[0]!.prompt, /QUESTIONS|写文档时用户站在哪看|supervisor\//)
  store.markReviewed(['codex:readme'])
  const unreviewed = () => store.listDialogues({ onlyUnreviewed: true, limit: 500 }).length
  const pending = unreviewed()

  const studied = await runtime.study({ manual: true })
  assert.equal(studied.ran, true)
  assert.equal(calls[1]!.role, 'supervisor')
  assert.match(calls[1]!.prompt, /写文档时用户站在哪看/)
  assert.match(calls[1]!.prompt, /codex:readme/)
  assert.match(calls[1]!.prompt, /当面/)
  // Studying reads the store without consuming the memory maintainer's reviewed cursor.
  assert.equal(unreviewed(), pending)
  store.upsertDialogue({
    doc: {
      sourceKey: 'codex:readme', harness: 'codex', sessionId: 'readme', title: '写 README',
      updatedAt: Date.now() + 120_000,
      turns: [{ role: 'user', text: '写个 README' }, { role: 'assistant', text: '写好了' }, { role: 'user', text: '底账是什么' }],
    },
    watermark: 'w2',
  })
  assert.equal(unreviewed(), pending + 1)
  await runtime.study({ manual: true })
  assert.equal(unreviewed(), pending + 1)
  assert.ok(!store.pendingResearch().some(d => d.sourceKey === 'codex:readme'))

  const status = runtime.getStatus()
  assert.equal(status.maintainerSessionId, 'memory-session')
  assert.equal(status.supervisorMaintainerSessionId, 'supervisor-session')

  // Nothing new and not due: a background study does not wake the supervisor maintainer.
  calls.length = 0
  assert.equal((await runtime.study({ manual: false })).ran, false)
  assert.equal(calls.length, 0)

  await runtime.resetMaintainerSession('supervisor')
  assert.equal(runtime.getStatus().maintainerSessionId, 'memory-session')
  assert.equal(runtime.getStatus().supervisorMaintainerSessionId, undefined)
})

test('wake turns of both maintainers are stripped from pure dialogues; human calibration stays', () => {
  const text = (t: string) => [{ type: 'text', text: t }]
  const user = (t: string, time: number) => ({ type: 'user/message', time, data: { role: 'user', source: { kind: 'user' }, content: text(t) } })
  const reply = (t: string, time: number) => ({ type: 'assistant/message', time, data: { message: { content: text(t) } } })
  const events = [
    user(buildMemoryWakePrompt({ unreviewed: [], currentTokens: 10, tokenLimit: 300 }), 1), reply('已标已阅', 2),
    user('底账是什么', 3), reply('改成直白说法', 4),
    user(buildSupervisorWakePrompt({ research: '研究材料' }), 5), reply('候选已记入 QUESTIONS', 6),
    user(buildMemoryWakePrompt({ unreviewed: [], currentTokens: 10, tokenLimit: 300, manual: true }), 7), reply('无需改动', 8),
    user(buildSupervisorWakePrompt({ research: '研究材料', manual: true }), 9), reply('已汇报', 10),
    user('后台例行维护唤醒。\n当前 memory/MEMORY.md（索引）用量：1 / 300 tokens。', 11), reply('旧版唤醒回复', 12),
  ]
  const doc = projectDshEventsToDialogue(buildSessionHeader(SessionId('maintainer')), events as never, '后台例行记忆维护唤醒')
  assert.deepEqual(doc.turns.map(t => t.text), ['底账是什么', '改成直白说法'])
  assert.equal(doc.title, undefined)
})

test('comparisons older than every current supervisor document are settled, not studied', t => {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-memory-'))
  const paths = resolveMemoryPaths(normalizeMemorySettings({ dir: rootDir }))
  mkdirSync(paths.supervisorDir, { recursive: true })
  const store = new MemorySqliteStore(join(rootDir, 'state.sqlite'))
  t.after(() => { store.close(); rmSync(rootDir, { recursive: true, force: true }) })
  const sample = (key: string, observedAt: number) => ({
    sourceKey: key, throughSeq: 1, observedAt, scene: 'scene', observation: 'obs', suggestion: '拿原代码并排看',
    replySeq: 2, repliedAt: observedAt + 1, reply: '底账是什么', replySource: 'manual' as const,
  })
  store.saveObserverCase(sample('dsh:old', 1_000))
  writeFileSync(paths.supervisorFile, '- 说话风格：极简口语')
  writeFileSync(join(paths.supervisorDir, '写文档.md'), '# 写文档｜站在读者那边')
  store.saveObserverCase(sample('dsh:new', Date.now() + 60_000))
  const research = prepareResearch(paths, store, { manual: false })
  assert.match(research.text, /dsh:new/)
  assert.doesNotMatch(research.text, /dsh:old/)
  assert.match(research.text, /写文档\.md/)
  assert.deepEqual(store.observerCases(10, true).map(c => c.sourceKey), ['dsh:new'])
  research.acknowledge()
  assert.deepEqual(store.observerCases(10, true), [])
})

function isolateDsh(t: TestContext, rootDir: string) {
  // Never scan the machine's real session history in the importer tests.
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(rootDir, 'dsh')
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
  })
}

function isolatedLibrary(t: TestContext) {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-memory-'))
  const settings = normalizeMemorySettings({ dir: rootDir })
  const paths = resolveMemoryPaths(settings)
  const store = new MemorySqliteStore(paths.dbFile)
  isolateDsh(t, rootDir)
  t.after(() => {
    store.close()
    rmSync(rootDir, { recursive: true, force: true })
  })
  return { settings, paths, store }
}

function hostDefault(ctx: Context, model: string) {
  ctx.provide('agentDefaultModel')
  ctx.set('agentDefaultModel', { currentSelection: () => ({ provider: 'offline', model, reasoningEffort: 'high' }) })
}

test('maintenance inherits the DSH default on creation and resumes a persisted failed wake without replacing the session', async t => {
  const { settings, paths, store } = isolatedLibrary(t)
  const ctx = new Context()
  const stop = await offlineHost(ctx, ['研究完成', '维护完成'])
  const data = ctx.get('sessionData')!
  const agents = ctx.get('agents')!
  // Real AgentLoop and projections; only replace the persistence backend and model adapter.
  Object.assign(data, {
    async createData(header: SessionHeader) {
      return new ArraySessionData({ header, events: [], inheritedEventCount: SessionLogOffset(0) }, data)
    },
  })
  const id = SessionId('supervisor-missing-route')
  const broken = await agents.create({ sessionId: id, meta: { cwd: paths.supervisorMaintainerDir } })
  const prompt = buildSupervisorWakePrompt({ research: '研究材料' })
  broken.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }))
  await broken.agent.whenIdle()
  assert.equal(broken.agent.inbox.nextTurn.length, 1) // pre-step failure returned the synthetic wake
  const { session } = broken.agent
  const events = await session.readEvents()
  const end = events.find(e => e.type === 'turn/end')
  assert.match(JSON.stringify(end?.data), /has no provider\/model/)
  assert.equal(events.some(e => e.type === 'request/header'), false)
  await broken.dispose()
  ctx.provide('sessionPersistence')
  ctx.set('sessionPersistence', {}) // AgentLoop checks availability before calling sessionData.open.
  Object.assign(data, {
    async open(key: SessionId) {
      assert.equal(key, id)
      return new ArraySessionData({ header: session.header, events: [...events], inheritedEventCount: SessionLogOffset(0) }, data)
    },
  })
  store.setKv('maintainer_session_id:supervisor', id)
  hostDefault(ctx, 'desktop')
  const deps = { ctx, paths, store, getSettings: () => settings }
  const study = new DshSessionMaintainer({ ...deps, role: 'supervisor' })
  const memory = new DshSessionMaintainer({ ...deps, getSettings: () => ({ ...settings, maintainerEffort: 'low' }) })
  try {
    const result = await study.runTurn({ prompt: buildSupervisorWakePrompt({ research: '最新研究材料' }), skipIfQueued: true })
    assert.deepEqual(result, { sessionId: id, reply: '研究完成' })
    assert.deepEqual(agents.get(id)?.model.current(), { provider: 'offline', model: 'desktop', reasoningEffort: 'high' })
    const sent = (await agents.get(id)!.session.readEvents()).filter(e => e.type === 'user/message')
    assert.equal(sent.length, 1)
    assert.match(JSON.stringify(sent[0]?.data), /最新研究材料/)
    const fresh = await memory.runTurn({ prompt: '维护', skipIfQueued: true })
    assert.equal(fresh.reply, '维护完成')
    assert.deepEqual(agents.get(SessionId(fresh.sessionId))?.model.current(), { provider: 'offline', model: 'desktop', reasoningEffort: 'low' })
  } finally {
    await study.dispose(); await memory.dispose(); await stop()
  }
})

test('live maintenance checks for a route before enqueue, preserves selections and reports turn failure', async t => {
  const { settings, paths, store } = isolatedLibrary(t)
  const ctx = new Context()
  const stop = await offlineHost(ctx, ['恢复成功', '沿用自选', quota])
  const header = buildSessionHeader(SessionId('live-maintainer'), { cwd: paths.supervisorMaintainerDir })
  const data = new ArraySessionData({ header, events: [], inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
  const live = await ctx.get('agents')!.createFromData(data)
  const study = new DshSessionMaintainer({ ctx, paths, store, role: 'supervisor', getSettings: () => settings })
  study.adoptAgent(live.agent)
  const wake = () => study.runTurn({ prompt: '研究', skipIfQueued: true })
  try {
    await assert.rejects(wake(), /maintainerProvider.*maintainerModel/)
    assert.equal(live.agent.inbox.nextTurn.length, 0)
    assert.equal((await live.agent.session.readEvents()).some(e => e.type === 'turn/start'), false)
    // Matching text alone is not evidence of a returned wake: it could be pasted by the user.
    const pasted = createUserMessage({ source: { kind: 'user' }, content: [
      { type: 'text', text: buildSupervisorWakePrompt({ research: '引用旧消息' }) },
    ] })
    live.agent.inbox.append('next-turn', pasted)
    assert.equal((await wake()).skipped, true)
    assert.equal(live.agent.inbox.nextTurn[0]?.id, pasted.id)
    live.agent.inbox.remove(pasted.id)
    hostDefault(ctx, 'desktop')
    settings.maintainerProvider = 'offline'
    await assert.rejects(wake(), /maintainerProvider.*maintainerModel/)
    settings.maintainerModel = 'dedicated'
    assert.equal((await wake()).reply, '恢复成功')
    assert.deepEqual(live.agent.model.current(), { provider: 'offline', model: 'dedicated' })
    live.agent.model.select({ provider: 'offline', model: 'sidebar' })
    assert.equal((await wake()).reply, '沿用自选')
    assert.equal(live.agent.model.current()?.model, 'sidebar')
    await assert.rejects(wake(), /Offline quota exhausted/)
  } finally {
    await study.dispose(); await live.dispose(); await stop()
  }
})

test('settings pin independent models on existing sessions, survive restart and allow switching back', async t => {
  const { settings, paths } = isolatedLibrary(t)
  const configFile = join(paths.rootDir, 'models.json')
  const previous = process.env.VIBE_MEMORY_CONFIG
  process.env.VIBE_MEMORY_CONFIG = configFile
  t.after(() => {
    if (previous === undefined) delete process.env.VIBE_MEMORY_CONFIG
    else process.env.VIBE_MEMORY_CONFIG = previous
  })
  const ctx = new Context()
  const stop = await offlineHost(ctx, ['研究', '维护', '默认', '自选'])
  hostDefault(ctx, 'desktop')
  const runtime = new MemoryRuntime({ ctx, getSettings: () => settings })
  const remote = new DshMemoryRemote(ctx, { runtime })
  const open = async (id: string, cwd: string) => {
    const header = buildSessionHeader(SessionId(id), { cwd })
    const data = new ArraySessionData({ header, events: [], inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
    const live = await ctx.get('agents')!.createFromData(data)
    live.agent.model.select({ provider: 'offline', model: 'old' })
    runtime.adoptIfMaintainerAgent(live.agent)
    return live
  }
  const memory = await open('memory-existing', paths.memoryMaintainerDir)
  const supervisor = await open('supervisor-existing', paths.supervisorMaintainerDir)
  const study = () => remote.studyNow({ topic: '对照' })
  try {
    const catalog = modelCatalogSchema.parse(await remote.modelCatalog())
    assert.equal(catalog.defaultModel?.model, 'desktop')
    assert.equal(catalog.providers[0]?.models[1]?.id, 'critic')
    const selected = { provider: 'offline', model: 'critic', reasoningEffort: 'low' }
    assert.deepEqual(modelEffortsSchema.parse(await remote.modelEfforts(selected)).map(x => x.id), ['low', 'high'])
    assert.equal(updateSettingsInputSchema.safeParse({ memoryWakeModel: { model: 'missing-provider' } }).success, false)
    const patch = { supervisorWakeModel: selected, memoryWakeModel: { provider: 'offline', model: 'writer' } }
    const ov = overviewSchema.parse(await remote.updateSettings(patch))
    assert.deepEqual(ov.status.supervisorWakeModel, selected)
    assert.deepEqual(ov.status.memoryWakeModel, patch.memoryWakeModel)
    await assert.rejects(remote.updateSettings({ ...patch, supervisorWakeModel: { ...selected, reasoningEffort: 'bad' } }))
    await remote.updateSettings({ memoryTokenLimit: 600 })
    const reloaded = normalizeMemorySettings(MEMORY_SETTINGS_SCHEMA(JSON.parse(readFileSync(configFile, 'utf8'))))
    assert.deepEqual(reloaded.supervisorWakeModel, selected)
    assert.deepEqual(reloaded.memoryWakeModel, patch.memoryWakeModel)
    assert.equal(reloaded.memoryTokenLimit, 600)
    assert.equal(supervisor.agent.model.current()?.model, 'old')
    assert.equal((await study()).sessionId, supervisor.agent.id)
    assert.deepEqual(supervisor.agent.model.current(), selected)
    assert.equal(memory.agent.model.current()?.model, 'old')
    assert.equal((await remote.maintainNow()).sessionId, memory.agent.id)
    assert.deepEqual(memory.agent.model.current(), patch.memoryWakeModel)
    await remote.updateSettings({ supervisorWakeModel: 'default' })
    assert.equal((await study()).reply, '默认')
    assert.equal(supervisor.agent.model.current()?.model, 'desktop')
    await remote.updateSettings({ supervisorWakeModel: 'session' })
    supervisor.agent.model.select({ provider: 'offline', model: 'sidebar' })
    assert.equal((await study()).reply, '自选')
    assert.equal(supervisor.agent.model.current()?.model, 'sidebar')
    assert.deepEqual(mergeWithSharedConfig(undefined).memoryWakeModel, patch.memoryWakeModel)
  } finally {
    await runtime.dispose(); await supervisor.dispose(); await memory.dispose(); await stop()
  }
})

test('persistent dual DSH maintainer sessions handle wakes in place, enforce role tools & wake ceilings, and skip when queued', async t => {
  const { settings, paths, store } = isolatedLibrary(t)
  assert.equal(settings.maintainIntervalMinutes, 720)
  assert.equal(normalizeMemorySettings({ maintainIntervalMinutes: 60 }).maintainIntervalMinutes, 60)
  const ctx = new Context()
  const replies: (string | { name: string; args: object })[] = []
  const stop = await offlineHost(ctx, replies)
  const runtime = new MemoryRuntime({ ctx, getSettings: () => settings })
  await runtime.ensureWorkspacesRegistered()
  const agents = ctx.get('agents')!
  const face = async (id: string, cwd: string) => {
    const header = buildSessionHeader(SessionId(id), { cwd })
    const data = new ArraySessionData({ header, events: [], inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
    const handle = await agents.createFromData(data, { agentOptions: { provider: 'offline', model: 'test' } })
    assert.equal(runtime.adoptIfMaintainerAgent(handle.agent), true)
    return handle
  }
  const memory = await face('face-memory', paths.memoryMaintainerDir)
  const supervisor = await face('face-supervisor', paths.supervisorMaintainerDir)
  const initialSeqs = [memory.agent.session.seq, supervisor.agent.session.seq]
  const events: string[] = []
  const observed = ctx.on('session/event', (_session, event) => {
    if (['user/message', 'tool/result'].includes(event.type)) events.push(JSON.stringify(event.data))
  })
  const sourceKey = 'codex:append'
  const seed = (texts: string[]) => store.upsertDialogue({ watermark: String(texts.length), doc: {
    sourceKey, harness: 'codex', sessionId: 'append', updatedAt: 1000, turns: texts.map(text => ({ role: 'user', text })),
  } })
  try {
    const tools = ctx.get('tools')!
    assert.ok(tools.get('memory_sources', memory.agent))
    assert.equal(tools.get('memory_blind_test', memory.agent), undefined)
    assert.ok(tools.get('memory_blind_test', supervisor.agent))
    assert.equal(tools.get('memory_sources', supervisor.agent), undefined)

    await runtime.sync()
    seed(['old'])
    store.markReviewed([sourceKey])
    seed(['old', 'recent'])
    replies.push(
      { name: 'memory_write_brief', args: { target: 'supervisor', content: '越界' } },
      { name: 'memory_write_brief', args: { target: 'memory', content: '- 项目/a.md：入口' } },
      { name: 'memory_dialogues', args: { action: 'mark_reviewed', sourceKey, throughTurns: 3 } },
      { name: 'memory_dialogues', args: { action: 'mark_reviewed', sourceKey, throughTurns: 2 } },
      '已维护',
    )
    const first = await runtime.maintain()
    assert.equal(first.ran, true)
    assert.equal(first.sessionId, 'face-memory')
    assert.equal(first.reply, '已维护')
    assert.match(events.join('\n'), /offset=1, 新增 1\/2/)
    assert.match(events.join('\n'), /SUPERVISOR\.md 归监督维护者/)
    assert.equal(store.getDialogue(sourceKey)?.reviewedTurns, 2)
    assert.equal(readFileSync(paths.memoryFile, 'utf8'), '- 项目/a.md：入口')
    assert.equal(readFileSync(paths.supervisorFile, 'utf8'), '')
    assert.ok(memory.agent.session.seq > initialSeqs[0]!)

    // Interval throttle blocks an immediate second auto-maintain, while manual runs proceed.
    seed(['old', 'recent', 'more'])
    assert.equal((await runtime.maintain()).ran, false)

    // Queued user input in the sidebar session causes background wakes to skip without interrupting.
    writeFileSync(paths.questionsFile, '## 候选问题\n线索')
    supervisor.agent.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: '我正在聊' }],
      source: { kind: 'user' },
    }))
    const skippedStudy = await runtime.study({ manual: false })
    assert.equal(skippedStudy.ran, false)
    supervisor.agent.inbox.remove(supervisor.agent.inbox.nextTurn[0]!.id)

    replies.push(
      { name: 'memory_write_brief', args: { target: 'memory', content: '越界' } },
      { name: 'memory_write_brief', args: { target: 'supervisor', content: '不能擅写' } },
      { name: 'memory_questions', args: { content: '## 研究结果' } },
      { name: 'memory_dialogues', args: { action: 'mark_reviewed', sourceKey } },
      '候选已研究',
    )
    const study = await runtime.study({ manual: true })
    assert.equal(study.ran, true)
    assert.equal(study.sessionId, 'face-supervisor')
    assert.equal(study.reply, '候选已研究')
    assert.equal(readFileSync(paths.questionsFile, 'utf8'), '## 研究结果')
    assert.equal(readFileSync(paths.supervisorFile, 'utf8'), '')
    assert.equal(tools.get('memory_questions', supervisor.agent), undefined)
    assert.equal(store.getDialogue(sourceKey)?.reviewedTurns, 2)
    assert.equal(readFileSync(paths.memoryFile, 'utf8'), '- 项目/a.md：入口')
    assert.ok(supervisor.agent.session.seq > initialSeqs[1]!)
    assert.equal(runtime.getStatus().maintainerSessionId, 'face-memory')
    assert.equal(runtime.getStatus().supervisorMaintainerSessionId, 'face-supervisor')
  } finally {
    observed(); await runtime.dispose(); await supervisor.dispose(); await memory.dispose(); await stop()
  }
})

test('maintain.lock excludes concurrent maintenance across roles and releases on abort or completion', async t => {
  const { settings, paths, store } = isolatedLibrary(t)
  const held = acquireWorkerLock(paths)
  assert.ok(held)
  assert.equal(acquireWorkerLock(paths), undefined)
  const deps = { ctx: new Context(), getSettings: () => settings, paths, store }
  const memory = new DshSessionMaintainer(deps)
  const supervisor = new DshSessionMaintainer({ ...deps, role: 'supervisor' })
  try {
    assert.equal((await supervisor.runTurn({ prompt: 'auto', skipIfQueued: true })).skipped, true)
    await assert.rejects(memory.runTurn({ prompt: 'manual' }), /已有维护任务在运行/)
  } finally {
    held.close()
  }
  const reacquired = acquireWorkerLock(paths)
  assert.ok(reacquired)
  reacquired.close()
})

test('remote RPC overview, updateSettings (autoMaintain off + shared config), and dual readBrief/saveBrief', async t => {
  const { settings, paths, store } = isolatedLibrary(t)
  const configFile = join(paths.rootDir, 'test-shared-config.json')
  const prevConfig = process.env.VIBE_MEMORY_CONFIG
  process.env.VIBE_MEMORY_CONFIG = configFile
  t.after(() => {
    if (prevConfig === undefined) delete process.env.VIBE_MEMORY_CONFIG
    else process.env.VIBE_MEMORY_CONFIG = prevConfig
  })

  let maintainCalls = 0
  const hostUpdates: Array<{ ns: string; patch: object }> = []
  const ctx = new Context()
  ;(ctx as unknown as { provide?: (k: string) => void; set?: (k: string, v: unknown) => void }).provide?.('settings')
  ;(ctx as unknown as { set?: (k: string, v: unknown) => void }).set?.('settings', {
    async update(ns: string, patch: object) { hostUpdates.push({ ns, patch }) },
  })
  const runtime = new MemoryRuntime({
    ctx,
    getSettings: () => settings,
    createMaintainer: ({ role }) => ({
      role,
      getSessionId: () => store.getKv(`maintainer_session_id:${role}`) || undefined,
      isRunning: () => false,
      async runTurn() {
        maintainCalls++
        store.setKv(`maintainer_session_id:${role}`, `${role}-sid`)
        return { sessionId: `${role}-sid`, reply: 'ok' }
      },
      async resetSession() { store.setKv(`maintainer_session_id:${role}`, '') },
      async dispose() {},
    }),
  })
  const remote = new DshMemoryRemote(ctx, { runtime })
  try {
    store.upsertDialogue({
      watermark: '1',
      doc: {
        sourceKey: 'codex:pick', harness: 'codex', sessionId: 'pick', updatedAt: 1_000,
        turns: [{ role: 'user', text: '为什么这么设计' }, { role: 'assistant', text: '解释' }],
      },
    })
    store.markReviewed(['codex:pick'], Date.now(), [1])

    const initial = overviewSchema.parse(await remote.overview())
    assert.equal(initial.settings.autoMaintain, true)
    assert.equal(initial.status.memoryMaintainerDir, paths.memoryMaintainerDir)
    assert.equal(initial.status.supervisorMaintainerDir, paths.supervisorMaintainerDir)
    assert.equal(initial.status.pendingPicksCount, 1)

    const patch = {
      autoMaintain: false,
      maintainIntervalMinutes: 360,
      memoryTokenLimit: 450,
    }
    const updated = overviewSchema.parse(await remote.updateSettings(patch))
    assert.equal(updated.settings.autoMaintain, false)
    assert.equal(updated.settings.maintainIntervalMinutes, 360)
    assert.equal(updated.status.memoryTokenLimit, 450)
    assert.equal(runtime.getEffectiveSettings().autoMaintain, false)
    const persisted = JSON.parse(readFileSync(configFile, 'utf8'))
    assert.equal(persisted.autoMaintain, false)
    assert.equal(persisted.maintainIntervalMinutes, 360)
    assert.equal(persisted.memoryTokenLimit, 450)
    assert.deepEqual(hostUpdates[0], { ns: 'dsh-memory-preferences', patch })

    // Restart / cross-profile: schema defaults must not clobber explicit shared settings.
    const fromDefaultProfile = mergeWithSharedConfig(normalizeMemorySettings({}))
    assert.equal(fromDefaultProfile.autoMaintain, false)
    assert.equal(fromDefaultProfile.maintainIntervalMinutes, 360)
    assert.equal(fromDefaultProfile.memoryTokenLimit, 450)

    const maintainer = {
      maintainerSessionId: 'pinned', maintainerPreset: 'custom',
      maintainerProvider: 'offline', maintainerModel: 'writer', maintainerEffort: 'low',
    }
    const fromConfiguredHost = mergeWithSharedConfig(normalizeMemorySettings(maintainer))
    assert.partialDeepStrictEqual(fromConfiguredHost, { ...patch, ...maintainer })

    ;(ctx as unknown as { set?: (k: string, v: unknown) => void }).set?.('settings', {
      describe: () => [{ ns: 'dsh-memory-preferences', value: normalizeMemorySettings({}), user: undefined }],
    })
    const hostUser = readHostUserSettings(ctx, 'dsh-memory-preferences')
    assert.equal(hostUser.found, true)
    assert.equal(hostUser.user, undefined)
    const fromHostUserLayer = mergeWithSharedConfig(hostUser.user, { explicitHost: true })
    assert.equal(fromHostUserLayer.autoMaintain, false)
    assert.equal(fromHostUserLayer.maintainIntervalMinutes, 360)
    assert.equal(fromHostUserLayer.memoryTokenLimit, 450)

    const savedMem = await remote.saveBrief({ target: 'memory', content: '- 项目/a.md：入口' })
    assert.equal(savedMem.limit, 450)
    assert.deepEqual(await remote.readMemory(), { memory: '- 项目/a.md：入口', tokens: savedMem.tokens, limit: 450 })
    const savedSup = await remote.saveBrief({ target: 'supervisor', content: '- 极简口语，直指问题' })
    assert.ok(savedSup.tokens > 0)
    assert.equal((await remote.readBrief({ target: 'memory' })).content, '- 项目/a.md：入口')
    assert.equal((await remote.readBrief({ target: 'supervisor' })).content, '- 极简口语，直指问题')
    await assert.rejects(remote.saveBrief({ target: 'memory', content: 'stale edit', expectedContent: '' }), /brief-conflict/)
    assert.equal((await remote.readBrief({ target: 'memory' })).content, '- 项目/a.md：入口')
    const afterBriefs = overviewSchema.parse(await remote.overview())
    assert.equal(afterBriefs.status.supervisorTokens, savedSup.tokens)
    const lock = acquireWorkerLock(paths)!
    try {
      await assert.rejects(remote.saveBrief({ target: 'memory', content: 'locked' }), /已有维护任务/)
      await assert.rejects(remote.rollback({ snapshotId: afterBriefs.status.snapshots[0]!.id }), /已有维护任务/)
      assert.equal((await remote.readBrief({ target: 'memory' })).content, '- 项目/a.md：入口')
    } finally { lock.close() }

    assert.deepEqual(await remote.sync(), { ok: true })
    await remote.maintainNow()
    await remote.studyNow({ topic: '写文档视角' })
    assert.equal(maintainCalls, 2)
    assert.equal(runtime.getStatus().maintainerSessionId, 'memory-sid')
    assert.equal(runtime.getStatus().supervisorMaintainerSessionId, 'supervisor-sid')
    const reopened = new MemoryRuntime({ getSettings: () => settings })
    try {
      const { status } = overviewSchema.parse(await new DshMemoryRemote(new Context(), { runtime: reopened }).overview())
      assert.equal(status.dir, paths.rootDir)
      assert.equal(status.lastMemoryRun?.reply, 'ok')
      assert.equal(status.lastSupervisorRun?.reply, 'ok')
    } finally { await reopened.dispose() }
    await remote.resetSession({ role: 'supervisor' })
    assert.equal(runtime.getStatus().lastSupervisorRun, undefined)
    assert.equal(runtime.getStatus().lastMemoryRun?.reply, 'ok')
    assert.equal(runtime.getStatus().maintainerSessionId, 'memory-sid')
    assert.equal(runtime.getStatus().supervisorMaintainerSessionId, undefined)
  } finally {
    await runtime.dispose()
  }
})

test('first foreground calls await the same parallel import and a different session refreshes inside cooldown', async t => {
  const { settings, paths, store } = isolatedLibrary(t)
  const runtime = new MemoryRuntime({ getSettings: () => settings })
  const cwd = paths.rootDir
  // Both scripts must be alive together; a serial importer fails the rendezvous.
  for (const name of ['gemini', 'codex']) {
    const scriptPath = join(cwd, `${name}.mjs`)
    writeFileSync(scriptPath, [
      `import { writeFileSync, readFileSync, existsSync, watch } from 'node:fs'`,
      `const peer = '${name === 'gemini' ? 'codex' : 'gemini'}.ready'`,
      `writeFileSync('${name}.ready', '')`,
      `if (!existsSync(peer)) await new Promise((resolve, reject) => {`,
      `  const timeout = setTimeout(() => { watcher.close(); reject(new Error('serial import')) }, 1600)`,
      `  const done = () => { if (existsSync(peer)) { clearTimeout(timeout); watcher.close(); resolve() } }`,
      `  const watcher = watch('.', done); done()`,
      `})`,
      `const text = readFileSync('latest', 'utf8')`,
      `console.log(JSON.stringify({ sessionId: 'story', cwd: process.cwd(), watermark: text, turns: [{ role: 'user', text }] }))`,
    ].join('\n'))
    store.registerSource({ name, scriptPath })
  }
  try {
    const latest = join(cwd, 'latest')
    writeFileSync(latest, '刚结束的第 209 条')
    const [index, dialogue] = await Promise.all([
      runtime.recallFresh({ cwd, excludeSessionId: 'first' }),
      runtime.deepRecall({ sourceKey: 'gemini:story', callerSessionId: 'first' }),
    ])
    assert.equal(index.recentDialogues.length, 2)
    assert.match(dialogue.text, /第 209 条/)
    writeFileSync(latest, '新增第 210 条')
    assert.doesNotMatch((await runtime.deepRecall({ sourceKey: 'gemini:story', noSync: true })).text, /第 210 条/)
    assert.match((await runtime.deepRecall({ sourceKey: 'gemini:story', callerSessionId: 'first' })).text, /第 209 条/)
    assert.match((await runtime.deepRecall({ sourceKey: 'gemini:story', callerSessionId: 'next' })).text, /第 210 条/)
  } finally { await runtime.dispose() }
})

test('a short wait or cancellation never cancels another caller’s refresh or starts a duplicate sync', async t => {
  const { settings } = isolatedLibrary(t)
  let scans = 0
  const gate = Promise.withResolvers<void>()
  const runtime = new MemoryRuntime({ getSettings: () => settings, getSessionQuery: () => ({
    async listSessions() { scans++; await gate.promise; return [] },
    async readSession() { throw new Error('no session') },
  }) })
  const sync = runtime.sync()
  try {
    const controller = new AbortController()
    const cancelled = runtime.deepRecall({ signal: controller.signal })
    controller.abort()
    await assert.rejects(cancelled, { name: 'AbortError' })
    const waiting = runtime.syncIfStale()
    assert.equal(await runtime.syncIfStale({ timeoutMs: 15 }), false)
    gate.resolve()
    assert.equal(await waiting, true)
    assert.equal(scans, 1)
  } finally { gate.resolve(); await sync; await runtime.dispose() }
})

test('the memory maintainer can hand off proactive questions without writing conclusions or promoting Tab wording', async t => {
  const { settings, paths, store } = isolatedLibrary(t)
  const runtime = new MemoryRuntime({ getSettings: () => settings })
  await runtime.ensureWorkspacesRegistered()
  const dialogueTool = (role: 'memory' | 'supervisor') => buildMaintainerTools({ role, paths, store, getTokenLimit: () => 300 })
    .find(tool => tool.name === 'memory_dialogues')!
  const sourceKey = 'gemini:question'
  const seed = (key: string, text: string) => store.upsertDialogue({ watermark: text, doc: {
    sourceKey: key, sessionId: key.split(':')[1]!, harness: 'gemini', updatedAt: Date.now(), turns: [
      { role: 'user', text: '聊聊维护成本' }, { role: 'assistant', text: '可以压低每轮成本。' },
      { role: 'user', text }, { role: 'supervisor', text: '代发' }, { role: 'user', adoption: 'tab', text: '采纳' },
    ],
  } })
  try {
    seed(sourceKey, '真正需要及时的是对话提取吧')
    const mark = { action: 'mark_reviewed', sourceKey, pickUsers: [2] }
    await assert.rejects(dialogueTool('supervisor').execute(mark, {} as never), /已阅/)
    await assert.rejects(dialogueTool('memory').execute({ ...mark, pickUsers: [2, 3] }, {} as never), /Tab/)
    assert.equal(store.getDialogue(sourceKey)!.reviewedAt, null)
    assert.deepEqual(store.pendingPicks(), [])
    await dialogueTool('memory').execute(mark, {} as never)
    await dialogueTool('memory').execute(mark, {} as never)
    assert.equal(store.pendingPicks().length, 1)
    assert.equal(store.pendingPicks()[0]!.offset, 2)
    assert.equal(prepareResearch(paths, store, { manual: false }).text, '')
    assert.match(prepareResearch(paths, store, { manual: true }).text, /gemini:question/)
    for (const key of ['gemini:second', 'gemini:third']) {
      seed(key, '如果换个前提呢')
      store.markReviewed([key], Date.now(), [2])
    }
    const batch = prepareResearch(paths, store, { manual: false })
    assert.match(batch.text, /主动追问、重审前提/)
    assert.match(batch.text, /"sourceKey":"gemini:question","offset":2/)
    assert.doesNotMatch(batch.text, /真正需要及时的是/)
    assert.equal(store.pendingPicks().length, 3)
    seed('gemini:later', '另一场')
    store.markReviewed(['gemini:later'], Date.now(), [2])
    batch.acknowledge()
    assert.deepEqual(store.pendingPicks().map(p => p.sourceKey), ['gemini:later'])
    seed('gemini:later', '原话被替换')
    assert.deepEqual(store.pendingPicks(), [])
    assert.match(readFileSync(paths.memoryAgentsFile, 'utf8'), /pickUsers/)
    assert.match(readFileSync(paths.supervisorAgentsFile, 'utf8'), /主动追问/)
    assert.equal(readFileSync(paths.supervisorFile, 'utf8'), '')
  } finally { await runtime.dispose() }
})

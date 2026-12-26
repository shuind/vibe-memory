import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { AgentRegistry, type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage, LlmAdapter, LlmRuntime, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { normalizeMemorySettings, readHostUserSettings } from '../src/contracts/settings.ts'
import { buildMemoryWakePrompt, buildSupervisorWakePrompt } from '../src/agent/prompt.ts'
import { buildMaintainerTools } from '../src/agent/maintainer-tools.ts'
import { DshSessionMaintainer, acquireWorkerLock } from '../src/agent/session-maintainer.ts'
import { ObserverAgent } from '../src/agent/observer-model.ts'
import { prepareResearch } from '../src/agent/research.ts'
import { resolveSpacePaths } from '../src/storage/space-fs.ts'
import { mergeWithSharedConfig } from '../src/storage/shared-config.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'
import { DshMemoryRemote } from '../src/runtime/remote.ts'
import { projectDshEventsToDialogue, syncSingleDshSession } from '../src/sync/dsh-dialogue.ts'
import { MemorySqliteStore, formatDialogueSlice } from '../src/storage/sqlite-store.ts'
import { draftStage, tabDraft } from '../src/client/supervisor-channel.ts'
import { overviewSchema, supervisorInputSchema } from '../src/contracts/remote-schema.ts'

function memory(t: TestContext, ctx?: Context) {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-memory-'))
  const settings = normalizeMemorySettings({ rootDir })
  const runtime = new MemoryRuntime({ getSettings: () => settings, ...(ctx && { ctx }) })
  t.after(async () => {
    await runtime.dispose()
    rmSync(rootDir, { recursive: true, force: true })
  })
  return runtime
}

test('memory, local recall and rollback', async t => {
  const runtime = memory(t)
  runtime.saveMemoryManual('default', '原记忆')
  writeFileSync(join(runtime.recall().libraryDir, 'guide.md'), '# 部署\n用 devctl 发布')
  writeFileSync(join(runtime.getSpaceStatus().dir, 'supervisor', '工程设计.md'), '# 工程设计\n先算现成手段能覆盖到哪')
  const memSearch = (await runtime.deepRecall({ query: 'devctl', noSync: true })).text
  assert.match(memSearch, /memory\/guide\.md:L/)
  assert.doesNotMatch(memSearch, /library\//)
  const supSearch = (await runtime.deepRecall({ query: '现成手段', noSync: true })).text
  assert.doesNotMatch(supSearch, /supervisor\/工程设计\.md/)
  runtime.saveMemoryManual('default', '新记忆')
  assert.equal(runtime.recall().memory.trim(), '新记忆')
  runtime.rollbackSnapshot('default', runtime.getSpaceStatus().snapshots[0]!.id)
  assert.equal(runtime.recall().memory.trim(), '原记忆')
  const rebuilt = await runtime.rebuildSpace('default')
  assert.equal(runtime.recall().memory.trim(), '')
  assert.ok(rebuilt.snapshotId > 0)
})

async function offlineHost(ctx: Context, replies: (string | { name: string; args: object })[], provider = 'offline') {
  const plugins = [ctx.plugin(SessionDataService, []), ctx.plugin(SessionStore), ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(AgentRegistry), ctx.plugin(SystemPrompt), ctx.plugin(ToolsService), ctx.plugin(LlmRuntime), ctx.plugin(AgentLoop)]
  for (const plugin of plugins) await plugin
  const removeRoot = ctx.get('tools')!.setRoot(new NativeToolRegistry())
  const removeModel = ctx.get('llm')!.registerAdapter([provider], new class extends LlmAdapter {
    override async resolveModel(provider: string, id: string) { return { provider, id, name: id } }
    override async *stream(): AsyncIterable<StreamChunk> {
      const next = replies.shift()
      if (!next) throw new Error('Unexpected model call')
      if (typeof next !== 'string') {
        yield { type: 'tool-call-delta', index: 0, id: `call-${replies.length}` as never, name: next.name, argumentsDelta: JSON.stringify(next.args) }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'text-delta', index: 0, text: next }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }())
  return async () => {
    removeModel(); removeRoot()
    for (const plugin of plugins.reverse()) await plugin.dispose()
  }
}

test('only seeded Codex observers opt into parent cache affinity, with no dependency on the connector', async t => {
  const ctx = new Context()
  const provider = 'openai-codex'
  const stop = await offlineHost(ctx, ['initial', 'legacy', 'blind', 'observe', 'private'], provider)
  const data = new ArraySessionData({ header: buildSessionHeader(SessionId('main')), events: [],
    inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
  const main = await ctx.get('agents')!.createFromData(data, { mode: 'create', agentOptions: { provider, model: 'test' } })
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

async function offlineFork(t: TestContext, replies: string[]) {
  const ctx = new Context()
  // Node's after hooks run in registration order; release SQLite before removing the temp space.
  let store: MemorySqliteStore | undefined
  t.after(() => store?.close())
  const runtime = memory(t, ctx)
  const stop = await offlineHost(ctx, replies)
  const sessionId = SessionId('main')
  const data = new ArraySessionData({ header: buildSessionHeader(sessionId), events: [], inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
  const main = await ctx.get('agents')!.createFromData(data, { mode: 'create', agentOptions: { provider: 'offline', model: 'test' } })
  const off = ctx.on('session/event', (session, event) => runtime.observer(session.id)?.event(event))
  const inserted = ctx.on('agent/inbox/inserted', ({ agent, message }) => runtime.observer(agent.id)?.inbox(message, false))
  const discarded = ctx.on('agent/inbox/discarded', ({ agent, message }) => runtime.observer(agent.id)?.inbox(message, true))
  t.after(async () => {
    off(); inserted(); discarded(); await main.dispose(); await stop()
  })
  main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '请写稿' }] }))
  await main.agent.whenIdle()
  await runtime.supervise({ sessionId, action: 'start' })
  const view = () => runtime.observer(sessionId)!.snapshot()
  await t.waitFor(() => assert.equal(view().canAsk, true))
  store = new MemorySqliteStore(join(runtime.getSpaceStatus().dir, '.meta', 'state.sqlite'))
  return { main, runtime, sessionId, view, store }
}

test('a real DSH fork can relay a suggestion without impersonating the user or leaking private chat', async t => {
  const { main, runtime, sessionId, view, store } = await offlineFork(t, [
    '初稿', JSON.stringify({ observation: '缺例子', suggestion: '补个例子', note: '' }), '私聊答复',
    '二稿', JSON.stringify({ observation: '已补例子', suggestion: null, note: '' }),
  ])
  await runtime.supervise({ sessionId, action: 'ask', text: '私聊问题' })
  await t.waitFor(() => assert.equal(view().history.at(-1)?.text, '私聊答复'))
  await runtime.supervise({ sessionId, action: 'auto', auto: true })
  await t.waitFor(() => assert.equal(view().observation, '已补例子'))
  assert.equal(view().auto, false)
  const { session } = main.agent
  const log = await session.readEvents()
  assert.doesNotMatch(JSON.stringify(log), /私聊/)
  const { turns } = projectDshEventsToDialogue(session.header, log)
  assert.deepEqual(turns.map(t => t.role), ['user', 'assistant', 'supervisor', 'assistant'])
  assert.match(turns[2]!.text, /补个例子/)
  assert.deepEqual(store.observerCases(), [])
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
  const log = await session.readEvents()
  assert.doesNotMatch(JSON.stringify(log), /Tab 原样采纳|Tab 修改后发送/)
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
  const space = join(rootDir, 'default')
  mkdirSync(join(space, 'maintainer'), { recursive: true })
  writeFileSync(join(space, 'maintainer', 'AGENTS.md'), '# 旧的单一维护者指引')
  writeFileSync(join(space, 'maintainer', 'QUESTIONS.md'), '## 旧问题\n线索')
  const settings = normalizeMemorySettings({ rootDir })
  const runtime = new MemoryRuntime({ getSettings: () => settings })
  t.after(async () => { await runtime.dispose(); rmSync(rootDir, { recursive: true, force: true }) })
  await runtime.ensureWorkspacesRegistered()

  // A guide in maintainer/ would be inherited by both maintainers (parent AGENTS.md files are loaded).
  assert.equal(existsSync(join(space, 'maintainer', 'AGENTS.md')), false)
  assert.equal(existsSync(join(space, 'maintainer', 'QUESTIONS.md')), false)
  assert.equal(existsSync(join(space, 'AGENTS.md')), false)
  assert.match(readFileSync(join(space, '.meta', 'AGENTS.legacy.md'), 'utf8'), /旧的单一维护者指引/)
  assert.match(readFileSync(join(space, 'maintainer', 'supervisor', 'QUESTIONS.md'), 'utf8'), /## 旧问题/)
  const memoryGuide = readFileSync(join(space, 'maintainer', 'memory', 'AGENTS.md'), 'utf8')
  const supervisorGuide = readFileSync(join(space, 'maintainer', 'supervisor', 'AGENTS.md'), 'utf8')
  assert.match(memoryGuide, /`\.\.\/\.\.\/memory\/MEMORY\.md`/)
  assert.match(memoryGuide, /`\.\.\/\.\.\/\.meta\/sources\/`/)
  assert.doesNotMatch(memoryGuide, /QUESTIONS|memory_blind_test|--target supervisor/)
  assert.match(supervisorGuide, /`\.\.\/\.\.\/supervisor\/SUPERVISOR\.md`/)
  assert.match(supervisorGuide, /`\.\/QUESTIONS\.md`/)
  assert.doesNotMatch(supervisorGuide, /mark-reviewed \S|--target memory|sources register/)
  for (const guide of [memoryGuide, supervisorGuide]) assert.doesNotMatch(guide, /(?<!其)他/)
  assert.equal(readFileSync(join(space, 'supervisor', 'SUPERVISOR.md'), 'utf8'), '')
})

test('memory maintenance and supervisor study use separate sessions and cursors', async t => {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-memory-'))
  isolateDsh(t, rootDir)
  const settings = normalizeMemorySettings({ rootDir })
  const calls: Array<{ role: string; prompt: string }> = []
  const runtime = new MemoryRuntime({
    getSettings: () => settings,
    createMaintainer: ({ role, store }) => ({
      spaceId: 'default',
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
  const dir = runtime.getSpaceStatus().dir
  const store = new MemorySqliteStore(join(dir, '.meta', 'state.sqlite'))
  t.after(async () => { store.close(); await runtime.dispose(); rmSync(rootDir, { recursive: true, force: true }) })

  store.upsertDialogue({
    doc: {
      sourceKey: 'codex:readme', harness: 'codex', sessionId: 'readme', title: '写 README',
      updatedAt: Date.now() + 60_000,
      turns: [{ role: 'user', text: '写个 README' }, { role: 'assistant', text: '写好了' }],
    },
    watermark: 'w1',
  })
  writeFileSync(join(dir, 'maintainer', 'supervisor', 'QUESTIONS.md'), '## 写文档时用户站在哪看\n线索')

  const maintained = await runtime.maintainSpace('default', { manual: true })
  assert.equal(maintained.ran, true)
  assert.equal(calls[0]!.role, 'memory')
  assert.match(calls[0]!.prompt, /codex:readme/)
  assert.doesNotMatch(calls[0]!.prompt, /QUESTIONS|写文档时用户站在哪看|supervisor\//)
  store.markReviewed(['codex:readme'])
  const unreviewed = () => store.listDialogues({ onlyUnreviewed: true, limit: 500 }).length
  const pending = unreviewed()

  const studied = await runtime.studySpace('default', { manual: true })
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
  await runtime.studySpace('default', { manual: true })
  assert.equal(unreviewed(), pending + 1)
  assert.ok(Number(store.getKv('supervisor_seen_at')) > 0)

  const status = runtime.getSpaceStatus()
  assert.equal(status.maintainerSessionId, 'memory-session')
  assert.equal(status.supervisorMaintainerSessionId, 'supervisor-session')

  // Nothing new and not due: a background study does not wake the supervisor maintainer.
  calls.length = 0
  assert.equal((await runtime.studySpace('default', { manual: false })).ran, false)
  assert.equal(calls.length, 0)

  await runtime.resetMaintainerSession('default', 'supervisor')
  assert.equal(runtime.getSpaceStatus().maintainerSessionId, 'memory-session')
  assert.equal(runtime.getSpaceStatus().supervisorMaintainerSessionId, undefined)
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
  const settings = normalizeMemorySettings({ rootDir })
  const paths = resolveSpacePaths(settings, settings.spaces[0]!)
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

function isolatedSpace(t: TestContext) {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-memory-'))
  const settings = normalizeMemorySettings({ rootDir })
  const paths = resolveSpacePaths(settings, settings.spaces[0]!)
  const store = new MemorySqliteStore(paths.dbFile)
  isolateDsh(t, rootDir)
  t.after(() => {
    store.close()
    rmSync(rootDir, { recursive: true, force: true })
  })
  return { settings, paths, store }
}

test('persistent dual DSH maintainer sessions handle wakes in place, enforce role tools & wake ceilings, and skip when queued', async t => {
  const { settings, paths, store } = isolatedSpace(t)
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
    const handle = await agents.createFromData(data, { mode: 'create', agentOptions: { provider: 'offline', model: 'test' } })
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

    await runtime.syncSpace()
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
    const first = await runtime.maintainSpace('default')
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
    assert.equal((await runtime.maintainSpace('default')).ran, false)

    // Queued user input in the sidebar session causes background wakes to skip without interrupting.
    writeFileSync(paths.questionsFile, '## 候选问题\n线索')
    supervisor.agent.inbox.append('next-turn', createUserMessage({
      content: [{ type: 'text', text: '我正在聊' }],
      source: { kind: 'user' },
    }))
    const skippedStudy = await runtime.studySpace('default', { manual: false })
    assert.equal(skippedStudy.ran, false)
    supervisor.agent.inbox.nextTurn.length = 0

    replies.push(
      { name: 'memory_write_brief', args: { target: 'memory', content: '越界' } },
      { name: 'memory_dialogues', args: { action: 'mark_reviewed', sourceKey } },
      '候选已研究',
    )
    const study = await runtime.studySpace('default', { manual: true })
    assert.equal(study.ran, true)
    assert.equal(study.sessionId, 'face-supervisor')
    assert.equal(study.reply, '候选已研究')
    assert.equal(store.getDialogue(sourceKey)?.reviewedTurns, 2)
    assert.equal(readFileSync(paths.memoryFile, 'utf8'), '- 项目/a.md：入口')
    assert.ok(supervisor.agent.session.seq > initialSeqs[1]!)
    assert.equal(runtime.getSpaceStatus().maintainerSessionId, 'face-memory')
    assert.equal(runtime.getSpaceStatus().supervisorMaintainerSessionId, 'face-supervisor')
  } finally {
    observed(); await runtime.dispose(); await supervisor.dispose(); await memory.dispose(); await stop()
  }
})

test('maintain.lock excludes concurrent maintenance across roles and releases on abort or completion', async t => {
  const { settings, paths, store } = isolatedSpace(t)
  const held = acquireWorkerLock(paths)
  assert.ok(held)
  assert.equal(acquireWorkerLock(paths), undefined)
  const deps = { ctx: new Context(), getSpace: () => settings.spaces[0]!, paths, store }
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
  const { settings, paths, store } = isolatedSpace(t)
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
      spaceId: 'default',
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
    assert.equal(initial.spaces[0]!.memoryMaintainerDir, paths.memoryMaintainerDir)
    assert.equal(initial.spaces[0]!.supervisorMaintainerDir, paths.supervisorMaintainerDir)
    assert.equal(initial.spaces[0]!.pendingPicksCount, 1)

    const updated = overviewSchema.parse(await remote.updateSettings({
      autoMaintain: false,
      maintainIntervalMinutes: 360,
      spaceId: 'default',
      memoryTokenLimit: 450,
    }))
    assert.equal(updated.settings.autoMaintain, false)
    assert.equal(updated.settings.maintainIntervalMinutes, 360)
    assert.equal(updated.spaces[0]!.memoryTokenLimit, 450)
    assert.equal(runtime.getEffectiveSettings().autoMaintain, false)
    const persisted = JSON.parse(readFileSync(configFile, 'utf8'))
    assert.equal(persisted.autoMaintain, false)
    assert.equal(persisted.maintainIntervalMinutes, 360)
    assert.equal(persisted.spaces[0].memoryTokenLimit, 450)
    assert.equal(hostUpdates[0]?.ns, 'dsh-memory-preferences')
    assert.equal((hostUpdates[0]?.patch as { spaces?: Array<{ memoryTokenLimit: number }> })?.spaces?.[0]?.memoryTokenLimit, 450)

    // Restart / cross-profile regression: Schema defaults from prefsService.current() or spaces with workspacePrefixes
    // must never clobber explicit values saved in ~/.vibe-memory/config.json.
    const fromDefaultProfile = mergeWithSharedConfig(normalizeMemorySettings({}))
    assert.equal(fromDefaultProfile.autoMaintain, false)
    assert.equal(fromDefaultProfile.maintainIntervalMinutes, 360)
    assert.equal(fromDefaultProfile.spaces[0]!.memoryTokenLimit, 450)

    const fromPrefixedHost = mergeWithSharedConfig(normalizeMemorySettings({
      spaces: [{ id: 'default', label: '默认', workspacePrefixes: ['C:/work/alpha'] }],
    }))
    assert.equal(fromPrefixedHost.autoMaintain, false)
    assert.equal(fromPrefixedHost.maintainIntervalMinutes, 360)
    assert.equal(fromPrefixedHost.spaces[0]!.memoryTokenLimit, 450)
    assert.deepEqual(fromPrefixedHost.spaces[0]!.workspacePrefixes, ['C:/work/alpha'])

    ;(ctx as unknown as { set?: (k: string, v: unknown) => void }).set?.('settings', {
      describe: () => [{ ns: 'dsh-memory-preferences', value: normalizeMemorySettings({}), user: undefined }],
    })
    const hostUser = readHostUserSettings(ctx, 'dsh-memory-preferences')
    assert.equal(hostUser.found, true)
    assert.equal(hostUser.user, undefined)
    const fromHostUserLayer = mergeWithSharedConfig(hostUser.user, { explicitHost: true })
    assert.equal(fromHostUserLayer.autoMaintain, false)
    assert.equal(fromHostUserLayer.maintainIntervalMinutes, 360)
    assert.equal(fromHostUserLayer.spaces[0]!.memoryTokenLimit, 450)

    const savedMem = await remote.saveBrief({ spaceId: 'default', target: 'memory', content: '- 项目/a.md：入口' })
    assert.equal(savedMem.limit, 450)
    const savedSup = await remote.saveBrief({ spaceId: 'default', target: 'supervisor', content: '- 极简口语，直指问题' })
    assert.ok(savedSup.tokens > 0)
    assert.equal((await remote.readBrief({ spaceId: 'default', target: 'memory' })).content, '- 项目/a.md：入口')
    assert.equal((await remote.readBrief({ spaceId: 'default', target: 'supervisor' })).content, '- 极简口语，直指问题')
    const afterBriefs = overviewSchema.parse(await remote.overview())
    assert.equal(afterBriefs.spaces[0]!.supervisorTokens, savedSup.tokens)

    await remote.maintainNow({ spaceId: 'default' })
    await remote.studyNow({ spaceId: 'default', topic: '写文档视角' })
    assert.equal(maintainCalls, 2)
    assert.equal(runtime.getSpaceStatus().maintainerSessionId, 'memory-sid')
    assert.equal(runtime.getSpaceStatus().supervisorMaintainerSessionId, 'supervisor-sid')
    await remote.resetSession({ spaceId: 'default', role: 'supervisor' })
    assert.equal(runtime.getSpaceStatus().maintainerSessionId, 'memory-sid')
    assert.equal(runtime.getSpaceStatus().supervisorMaintainerSessionId, undefined)
  } finally {
    await runtime.dispose()
  }
})

test('first foreground calls await the same parallel import and a different session refreshes inside cooldown', async t => {
  const { settings, paths, store } = isolatedSpace(t)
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
  const { settings } = isolatedSpace(t)
  let scans = 0
  const gate = Promise.withResolvers<void>()
  const runtime = new MemoryRuntime({ getSettings: () => settings, getSessionQuery: () => ({
    async listSessions() { scans++; await gate.promise; return [] },
    async readSession() { throw new Error('no session') },
  }) })
  const sync = runtime.syncSpace()
  try {
    const controller = new AbortController()
    const cancelled = runtime.deepRecall({ signal: controller.signal })
    controller.abort()
    await assert.rejects(cancelled, { name: 'AbortError' })
    const waiting = runtime.syncSpaceIfStale()
    assert.equal(await runtime.syncSpaceIfStale(undefined, { timeoutMs: 15 }), false)
    gate.resolve()
    assert.equal(await waiting, true)
    assert.equal(scans, 1)
  } finally { gate.resolve(); await sync; await runtime.dispose() }
})

test('the memory maintainer can hand off proactive questions without writing conclusions or promoting Tab wording', async t => {
  const { settings, paths, store } = isolatedSpace(t)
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

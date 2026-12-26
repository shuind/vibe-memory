import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage, LlmAdapter, LlmRuntime, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'
import { projectDshEventsToDialogue, syncSingleDshSession } from '../src/sync/dsh-dialogue.ts'
import { MemorySqliteStore, formatDialogueSlice } from '../src/storage/sqlite-store.ts'
import { draftStage, tabDraft } from '../src/client/supervisor-channel.ts'
import { supervisorInputSchema } from '../src/contracts/remote-schema.ts'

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

async function offlineFork(t: TestContext, replies: string[]) {
  const ctx = new Context()
  // Node's after hooks run in registration order; release SQLite before removing the temp space.
  let store: MemorySqliteStore | undefined
  t.after(() => store?.close())
  const runtime = memory(t, ctx)
  const plugins = [ctx.plugin(SessionDataService, []), ctx.plugin(SessionStore), ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(AgentRegistry), ctx.plugin(SystemPrompt), ctx.plugin(ToolsService), ctx.plugin(LlmRuntime), ctx.plugin(AgentLoop)]
  for (const plugin of plugins) await plugin
  const removeRoot = ctx.get('tools')!.setRoot(new NativeToolRegistry())
  const removeModel = ctx.get('llm')!.registerAdapter(['offline'], new class extends LlmAdapter {
    override async resolveModel(provider: string, id: string) { return { provider, id, name: id } }
    override async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: replies.shift()! }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }())
  const sessionId = SessionId('main')
  const data = new ArraySessionData({ header: buildSessionHeader(sessionId), events: [], inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
  const main = await ctx.get('agents')!.createFromData(data, { mode: 'create', agentOptions: { provider: 'offline', model: 'test' } })
  const off = ctx.on('session/event', (session, event) => runtime.observer(session.id)?.event(event))
  const inserted = ctx.on('agent/inbox/inserted', ({ agent, message }) => runtime.observer(agent.id)?.inbox(message, false))
  const discarded = ctx.on('agent/inbox/discarded', ({ agent, message }) => runtime.observer(agent.id)?.inbox(message, true))
  t.after(async () => {
    off(); inserted(); discarded(); await main.dispose(); removeModel(); removeRoot()
    for (const plugin of plugins.reverse()) await plugin.dispose()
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

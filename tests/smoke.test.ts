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
import { projectDshEventsToDialogue } from '../src/sync/dsh-dialogue.ts'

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
  assert.match(supSearch, /supervisor\/工程设计\.md:L/)
  assert.doesNotMatch(supSearch, /library\/|\.\.\//)
  runtime.saveMemoryManual('default', '新记忆')
  assert.equal(runtime.recall().memory.trim(), '新记忆')
  runtime.rollbackSnapshot('default', runtime.getSpaceStatus().snapshots[0]!.id)
  assert.equal(runtime.recall().memory.trim(), '原记忆')
  const rebuilt = await runtime.rebuildSpace('default')
  assert.equal(runtime.recall().memory.trim(), '')
  assert.ok(rebuilt.snapshotId > 0)
})

test('a real DSH fork can relay a suggestion without impersonating the user or leaking private chat', async t => {
  const ctx = new Context()
  const runtime = memory(t, ctx)
  const plugins = [ctx.plugin(SessionDataService, []), ctx.plugin(SessionStore), ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(AgentRegistry), ctx.plugin(SystemPrompt), ctx.plugin(ToolsService), ctx.plugin(LlmRuntime), ctx.plugin(AgentLoop)]
  for (const plugin of plugins) await plugin
  const replies = ['初稿', JSON.stringify({ observation: '缺例子', suggestion: '补个例子', note: '' }), '私聊答复',
    '二稿', JSON.stringify({ observation: '已补例子', suggestion: null, note: '' })]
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
  t.after(async () => {
    off(); await main.dispose(); removeModel(); removeRoot()
    for (const plugin of plugins.reverse()) await plugin.dispose()
  })
  main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '请写稿' }] }))
  await main.agent.whenIdle()
  await runtime.supervise({ sessionId, action: 'start' })
  const view = () => runtime.observer(sessionId)!.snapshot()
  await t.waitFor(() => assert.equal(view().canAsk, true))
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
})

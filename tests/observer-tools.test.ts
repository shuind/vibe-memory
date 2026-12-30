import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { createUserMessage, LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import { buildSessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import Projection from '@deepseek-ai/dsh-session-projection'
import Store from '@deepseek-ai/dsh-session-store'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import Prompt from '@deepseek-ai/dsh-system-prompt'
import * as Files from '@deepseek-ai/dsh-tool-fs'
import * as Search from '@deepseek-ai/dsh-tool-fs-search'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import { ObserverAgent } from '../src/agent/observer-model.ts'
import { isReadProgram } from '../src/agent/observer-tools.ts'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { registerForegroundMemoryTools } from '../src/runtime/foreground-tools.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'

test('observer SDK accepts only complete literal reads, including batches; no dynamic execution, escalation or mixed writes', () => {
  const read = 'inspect(await tools.read({file_path:"file.md",offset:1}))'
  assert.equal(isReadProgram(read, false), true)
  assert.equal(isReadProgram(`inspect((await tools.deeprecall({query:'原话'})).text); ${read}`, false), true)
  assert.equal(isReadProgram('inspect(await tools.web_fetch({url:"https://example.com"}))', true), true)
  assert.equal(isReadProgram('return await tools.recall({})', false, true), true)
  for (const code of [
    '', 'return await tools.recall({})', 'inspect(await tools.web_fetch({}))', 'inspect(await tools.web_search({}))',
    'inspect(await tools.read({file_path:process.cwd()}))', 'inspect(await tools["read"]({}))',
    'inspect(await tools.read({[evil()]:1}))', 'inspect(await tools.read({get file_path(){return bad()}}))',
    'inspect(await tools.read({file_path:`${evil()}`}))', 'inspect(await tools.read({...x}))',
    'inspect(await tools.read({__proto__:{}}))', 'inspect(await tools.read({sandbox_permissions:"workspace-write"}))',
    'inspect(await Promise.all([tools.read({}),tools.write({})]))', 'inspect(await tools.run_code({}))',
    'inspect(await tools.recall({}),bad())', 'inspect(await tools.recall({})).constructor()',
    'inspect(await tools.pwsh({}))', 'inspect(await tools.userApproval({}))', 'inspect(await tools.ask_user({}))',
    'inspect(await import("node:fs"))', `// ${read}\nbad()`, `${read};await import('node:fs')`, `${read};`.repeat(17),
  ]) assert.equal(isReadProgram(code, false), false, code)
})

const sdk = (code: string, extra = {}) => ({ name: 'run_code', args: { code, description: '核对只读查询实际返回的证据', ...extra } })
const hybrid = process.env.VIBE_TEST_HYBRID
// Optional path to the Codex Harness bundle; the standard suite also exercises rc.1's stock SDK-only root.
for (const mode of hybrid ? ['PTC', 'Hybrid'] : ['PTC']) test(`observer ${mode}: real read SDK, unchanged parent prefix, no general program or unsolicited web access`, async t => {
  const ctx = new Context()
  const cwd = mkdtempSync(join(tmpdir(), 'observer-sdk-'))
  const runtime = new MemoryRuntime({ getSettings: () => normalizeMemorySettings({ rootDir: join(cwd, 'memory-root') }) })
  runtime.saveMemoryManual('default', 'RECALL_INDEX_OK')
  writeFileSync(join(runtime.recall().libraryDir, 'evidence.md'), '# 证据\nDEEP_RETRIEVAL_OK')
  writeFileSync(join(cwd, 'draft.md'), 'DELIVERY_ORIGINAL')
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
  writeFileSync(join(cwd, 'pixel.png'), pixel)
  ctx.provide('attachments', {
    imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 1024, maxMessageImageBytes: 1024 },
    imageHostPath: () => join(cwd, 'pixel.png'),
    async saveImage({ data, mediaType }) {
      assert.deepEqual(Buffer.from(data), pixel)
      return { attachmentId: 'a'.repeat(64), mediaType, width: 1, height: 1, bytes: data.length }
    },
  })
  const policy = { mode: 'danger-full-access' }
  ctx.provide('sandboxPolicy', { defaultMode: policy.mode, resolve: () => policy })
  ctx.provide('sandbox', {})
  ctx.provide('workingDirectory', { ensure: async () => cwd })
  const plugins = [ctx.plugin(SessionDataService, []), ctx.plugin(Store), ctx.plugin(Projection), ctx.plugin(AgentRegistry),
    ctx.plugin(Prompt), ctx.plugin(Tools), ctx.plugin(LlmRuntime), ctx.plugin(AgentLoop), ctx.plugin(LocalFileSystem, { cwd }),
    ctx.plugin(LocalSubprocess), ctx.plugin(NodePtcRuntime), ctx.plugin(Files, { read: true, readImage: true, write: false, edit: false }),
    ctx.plugin(Search, { sampleOverCapGlobResults: false })]
  const cleanup: (() => unknown)[] = []
  t.after(async () => {
    for (const off of cleanup.reverse()) await off()
    for (const plugin of plugins.reverse()) await plugin.dispose()
    await runtime.dispose()
    rmSync(cwd, { recursive: true, force: true })
  })
  for (const p of plugins) await p
  const tools = ctx.get('tools')!
  if (mode === 'Hybrid') {
    // DSH supplies singletons to both plugins: scope routing uses a private symbol, PTC values use instanceof.
    const hooks = registerHooks({ resolve(id, context, next) {
      if (id.startsWith('@deepseek-ai/')) return next(id, { ...context, parentURL: import.meta.url })
      return next(id, context)
    } })
    const { CodexHybridExecutor } = await import(pathToFileURL(hybrid!).href).finally(() => hooks.deregister())
    const registry = new CodexHybridExecutor(ctx, { enableInspect: true, compactSdk: true, dualTools: ['grep'] })
    cleanup.push(tools.register(registry.inspectTool()), registry.mountRoot())
  } else cleanup.push(new PtcToolRegistry(ctx, { name: 'run_code' }).mountRoot())
  // Use the real local index and query implementation, never synchronize a user's live sources in this fixture.
  cleanup.push(registerForegroundMemoryTools(ctx, {
    recallFresh: async options => runtime.recall(options?.cwd),
    deepRecall: options => runtime.deepRecall({ ...options, noSync: true }),
  } as MemoryRuntime))
  const effects: string[] = []
  for (const name of ['web_fetch', 'web_search', 'write']) cleanup.push(tools.register(defineTool({
    name, description: name, parameters: {}, output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute() { effects.push(name); return name },
  })))
  const replies: (string | { name: string; args: object })[] = ['seed']
  let id = 0
  cleanup.push(ctx.get('llm')!.registerAdapter(['offline'], new class extends LlmAdapter {
    override async resolveModel(provider: string, id: string) { return { provider, id, name: id, inputModalities: ['text', 'image'] } }
    override async *stream() {
      const reply = replies.shift()!
      if (typeof reply === 'string') {
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } else {
        yield { type: 'tool-call-delta', index: 0, id: `sdk-${id++}`, name: reply.name, argumentsDelta: JSON.stringify(reply.args) }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      }
    }
  }()))
  const data = new ArraySessionData({ header: buildSessionHeader(SessionId('sdk-parent'), { cwd }), events: [],
    inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
  const main = await ctx.get('agents')!.createFromData(data, { agentOptions: { provider: 'offline', model: 'test' } })
  cleanup.push(() => main.dispose())
  main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '核对交付' }] }))
  await main.agent.whenIdle()
  const seed = await main.agent.session.readEvents()
  const declarations = tools.getAll(main.agent)
  assert.equal(tools.get('deeprecall', main.agent), undefined)
  const logs: { failed: boolean; text: string }[] = []
  const prefixes: unknown[] = []
  const tails: string[] = []
  cleanup.push(ctx.on('session/event', (s, event) => {
    if (s.id === main.agent.id) return
    if (event.type === 'user/message') tails.push(JSON.stringify(event.data))
    if (event.type === 'tool/result') logs.push({ failed: event.data.message.isError, text: JSON.stringify(event.data.message.content) })
  }), ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent && exec.agent !== main.agent && !exec.parent) prefixes.push(tools.getAll(exec.agent))
    return next()
  }))
  const local = new ObserverAgent(ctx, main.agent, () => true, seed)
  const online = new ObserverAgent(ctx, main.agent, () => true, seed, true)
  cleanup.push(() => local.dispose(), () => online.dispose())
  const signal = AbortSignal.timeout(30_000)
  const query = `inspect(await tools.deeprecall({query:'DEEP_RETRIEVAL_OK'}))`
  const web = sdk('inspect(await tools.web_fetch({}))')
  const call = (name: string, args = {}) => mode === 'Hybrid' ? { name, args } : sdk(`inspect(await tools.${name}(${JSON.stringify(args)}))`)
  replies.push(sdk(query), sdk('inspect(await tools.recall({}))'),
    sdk(`inspect(await Promise.all([tools.read({file_path:'draft.md'}),tools.glob({pattern:'draft.md'}),tools.grep({pattern:'DELIVERY_ORIGINAL'})]))`),
    call('read_image', { file_path: 'pixel.png' }), ...(mode === 'Hybrid' ? [call('inspect', { files: [{ path: 'draft.md' }] }), call('grep', { pattern: 'DELIVERY_ORIGINAL' })] : []), 'checked')
  const progress: string[] = []
  assert.equal(await local.run('核对', signal, name => progress.push(name)), 'checked')
  assert.ok(tails.some(tail => tail.includes('tools.deeprecall')))
  assert.equal(logs.length, mode === 'Hybrid' ? 6 : 4)
  for (const log of logs) assert.equal(log.failed, false, log.text)
  assert.match(logs[0]!.text, /DEEP_RETRIEVAL_OK/)
  assert.match(logs[1]!.text, /RECALL_INDEX_OK/)
  assert.match(logs[2]!.text, /DELIVERY_ORIGINAL/)
  assert.match(logs[2]!.text, /draft[.]md/)
  assert.match(logs[3]!.text, /image\/png/)
  for (const name of ['deeprecall', 'recall', 'read', 'glob', 'grep', 'read_image']) assert.ok(progress.includes(name), name)
  if (mode === 'Hybrid') {
    assert.match(logs[4]!.text, /DELIVERY_ORIGINAL/)
    assert.match(logs[5]!.text, /DELIVERY_ORIGINAL/)
  }
  assert.ok(prefixes.length > 0)
  for (const prefix of prefixes) assert.deepEqual(prefix, declarations)
  logs.length = 0
  replies.push(web, call('web_search'), sdk(`${query};await tools.write({})`), sdk('inspect(await import("node:fs"))'),
    sdk(query, { sandbox_permissions: 'workspace-write', justification: 'test' }), 'denied')
  assert.equal(await local.run('私聊', signal), 'denied')
  assert.equal(logs.length, 5)
  for (const log of logs) assert.equal(log.failed, true, log.text)
  assert.deepEqual(effects, [])
  logs.length = 0
  replies.push(web, call('web_search'), 'public')
  assert.equal(await online.run('允许联网', signal), 'public')
  for (const log of logs) assert.equal(log.failed, false, log.text)
  assert.deepEqual(effects, ['web_fetch', 'web_search'])
  // The same live child must consult the current setting, not its initial permission.
  online.setWeb(false)
  logs.length = 0
  replies.push(web, call('web_search'), 'revoked')
  assert.equal(await online.run('收回联网权限', signal), 'revoked')
  assert.deepEqual(logs.map(log => log.failed), [true, true])
  assert.deepEqual(effects, ['web_fetch', 'web_search'])
  assert.deepEqual(await main.agent.session.readEvents(), seed)
  assert.deepEqual(tools.getAll(main.agent), declarations)
  // A regular parent call still uses the full SDK, with both forks alive. `write` is a counter only.
  replies.push(sdk('const value = await tools.write({}); inspect(value)'), 'done')
  main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '主会话' }] }))
  await main.agent.whenIdle()
  assert.deepEqual(effects, ['web_fetch', 'web_search', 'write'])
})

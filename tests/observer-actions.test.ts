import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { createUserMessage, LlmAdapter, LlmRuntime, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import { buildSessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import Projection from '@deepseek-ai/dsh-session-projection'
import Store from '@deepseek-ai/dsh-session-store'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import Prompt from '@deepseek-ai/dsh-system-prompt'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import Tools from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { observe } from '../src/agent/observe.ts'
import { OBSERVER_ACTION, type ObserverGeneration } from '../src/agent/observer-actions.ts'
import { ObserverAgent } from '../src/agent/observer-model.ts'
import { isReadProgram } from '../src/agent/observer-tools.ts'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { resolveMemoryPaths } from '../src/storage/space-fs.ts'

function workspace() {
  const cwd = mkdtempSync(join(tmpdir(), 'observer-action-'))
  return { cwd, close: () => rmSync(cwd, { recursive: true, force: true }) }
}

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const send = { action: { kind: 'send' }, suggestion: '[监督者]：补个原件', auto: true, note: '查原件' } as const
const legacy = JSON.stringify({ ...send, observation: '缺原件', reply: '我来提醒' })

test('自然语言待命与私聊不产生动作，只有工具决定或旧版纯字符串协议可带操作', async t => {
  const { cwd, close } = workspace()
  t.after(close)
  const paths = resolveMemoryPaths(normalizeMemorySettings({ dir: cwd }))
  const run = (output: string | ObserverGeneration, replying = false) => observe({
    paths, header: buildSessionHeader(SessionId('parent')),
    events: [{ type: 'user/message', data: user('核对资料'), seq: 1, time: 1 } as never],
    adoptions: new Map(), pendingChat: replying ? ['有什么进展？'] : [], situation: {},
    note: '旧要求', feedback: '', state: { auto: false, sent: 0, history: [], quotaPause: null, replying },
    async generate(prompt) {
      assert.match(prompt, /自然语言/)
      assert.match(prompt, /supervisor_action/)
      assert.doesNotMatch(prompt, /只返回.*JSON/)
      return output
    },
  })
  const plain = await run('  正在核验，先不催。  ')
  assert.equal(plain?.observation, '正在核验，先不催。')
  assert.equal(plain?.suggestion, '')
  assert.equal(plain?.note, '旧要求')
  assert.equal(plain?.operation.kind, 'none')
  const chat = await run({ text: legacy, decision: {} }, true)
  assert.equal(chat?.reply, legacy)
  assert.equal(chat?.observation, '')
  assert.equal(chat?.operation.kind, 'none')
  assert.equal(chat?.suggestion, '')
  assert.equal(chat?.auto ?? null, null)
  const decision = await run({ text: '我来提醒', decision: send }, true)
  assert.equal(decision?.operation.kind, 'send')
  assert.equal(decision?.suggestion, '补个原件')
  assert.equal(decision?.note, '查原件')
  assert.equal(decision?.auto, true)
  assert.equal((await run({ text: '缺原件', decision: send }))?.auto, null)
  assert.deepEqual(await run(`\`\`\`json\n${legacy}\n\`\`\``, true), { ...decision, observation: '缺原件' })
  const answer = { kind: 'answer' as const, id: 'group', basis: '本次明确指定', answers: { length: ['三章'] } }
  assert.deepEqual((await run({ text: '有明确要求。', decision: { action: answer } }))?.operation, answer)
  for (const invalid of [
    { action: { kind: 'approve' } }, { action: { kind: 'stop', arbitrary: true } },
    { action: { kind: 'answer', id: 'q', basis: '记忆', answers: {} } },
    { action: { kind: 'replace', id: '  ' }, suggestion: '正文' },
    { action: { kind: 'steer' }, suggestion: '[监督者代发]' },
    { action: { kind: 'send' }, suggestion: '私聊原话' },
    { auto: 'true' }, { sandbox_permissions: 'danger-full-access' },
  ]) await assert.rejects(run({ text: '私聊原话', decision: invalid as never }, true), /未执行操作/)
  await assert.rejects(run(JSON.stringify({ observation: '模拟', action: { kind: 'approve' } })), /未执行操作/)
  await assert.rejects(run({ text: '  ', decision: send }), /未执行操作/)
})

const hybrid = process.env.VIBE_TEST_HYBRID
for (const mode of hybrid ? ['Native', 'PTC', 'Hybrid'] : ['Native', 'PTC']) test(`${mode} 监督专属工具仅本轮暂存，主会话无新声明，失败不执行`, async t => {
  const { cwd, close } = workspace()
  const ctx = new Context()
  const policy = { mode: 'danger-full-access' }
  ctx.provide('sandboxPolicy', { defaultMode: policy.mode, resolve: () => policy })
  ctx.provide('sandbox', {})
  ctx.provide('workingDirectory', { ensure: async () => cwd })
  const plugins = [ctx.plugin(SessionDataService, []), ctx.plugin(Store), ctx.plugin(Projection), ctx.plugin(AgentRegistry),
    ctx.plugin(Prompt), ctx.plugin(Tools), ctx.plugin(LlmRuntime), ctx.plugin(AgentLoop),
    ctx.plugin(LocalFileSystem, { cwd }), ctx.plugin(LocalSubprocess), ctx.plugin(NodePtcRuntime)]
  const cleanup: (() => unknown)[] = []
  t.after(async () => {
    for (const off of cleanup.reverse()) await off()
    for (const plugin of plugins.reverse()) await plugin.dispose()
    close()
  })
  for (const p of plugins) await p
  const tools = ctx.get('tools')!
  if (mode === 'Hybrid') {
    const hooks = registerHooks({ resolve(id, context, next) {
      return id.startsWith('@deepseek-ai/') ? next(id, { ...context, parentURL: import.meta.url }) : next(id, context)
    } })
    const { CodexHybridExecutor } = await import(pathToFileURL(hybrid!).href).finally(() => hooks.deregister())
    cleanup.push(new CodexHybridExecutor(ctx, { compactSdk: true }).mountRoot())
  } else if (mode === 'PTC') cleanup.push(new PtcToolRegistry(ctx, { name: 'run_code' }).mountRoot())
  else cleanup.push(tools.setRoot(new NativeToolRegistry()))

  const code = (args: object) => `inspect(await tools.${OBSERVER_ACTION}(${JSON.stringify(args)}))`
  const sdk = (code: string) => ({ name: 'run_code', args: { code, description: '暂存决定' } })
  const call = (args: object) => mode === 'Native' ? { name: OBSERVER_ACTION, args } : sdk(code(args))
  const replies: (string | ReturnType<typeof call> | Error)[] = ['初稿']
  const requests: GenerateOptions[] = []
  let index = 0
  cleanup.push(ctx.get('llm')!.registerAdapter(['offline'], new class extends LlmAdapter {
    override async resolveModel(provider: string, id: string) { return { provider, id, name: id } }
    override async *stream(request: GenerateOptions) {
      requests.push(request)
      const reply = replies.shift()!
      if (typeof reply === 'string') {
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } else if (reply instanceof Error) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: reply.message } } }
      } else {
        yield { type: 'tool-call-delta', index: 0, id: `tool-${index++}`, name: reply.name, argumentsDelta: JSON.stringify(reply.args) }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      }
    }
  }()))
  const agents = ctx.get('agents')!
  const main = await agents.createFromData(new ArraySessionData({
    header: buildSessionHeader(SessionId('parent'), { cwd }), events: [], inheritedEventCount: SessionLogOffset(0),
  }, ctx.get('sessionData')!), { agentOptions: { provider: 'offline', model: 'test' } })
  cleanup.push(() => main.dispose())
  main.agent.followup(user('请核对'))
  await main.agent.whenIdle()
  const events = await main.agent.session.readEvents()
  const declarations = tools.getAll(main.agent)
  const fork = new ObserverAgent(ctx, main.agent, () => true, events)
  cleanup.push(() => fork.dispose())
  const signal = AbortSignal.timeout(30_000)
  const child = agents.get(await fork.open(signal, () => {}))!
  assert.ok(tools.getRegistration(OBSERVER_ACTION, child))
  if (mode !== 'Native') assert.deepEqual(tools.getAll(child), declarations)
  const run = (...steps: typeof replies) => {
    replies.push(...steps)
    return fork.runWithActions('检查', signal, () => {}, [])
  }
  assert.deepEqual(await run(call(send), '请核对原件'), { text: '请核对原件', decision: send })
  if (mode !== 'Native') {
    assert.deepEqual(requests[1]!.tools, requests[0]!.tools)
    assert.deepEqual(requests[1]!.messages.slice(0, requests[0]!.messages.length), requests[0]!.messages)
  }
  assert.deepEqual(await run(legacy), { text: legacy, decision: {} })
  assert.deepEqual((await run(call({ action: { kind: 'approve' } }), '需本人决定')).decision, {})
  assert.deepEqual((await run(call(send), call({ action: { kind: 'stop' } }), '有冲突')).decision, {})
  const off = child.ctx.on('tools/post-execute', async (exec, _, next) => exec.parent ? next()
    : { kind: 'block', feedback: [{ type: 'text', text: '策略拒绝' }] })
  assert.deepEqual((await run(call(send), '未能提交')).decision, {})
  off()
  await assert.rejects(run(call(send), new Error('quota')), /quota/)
  assert.deepEqual((await run('先等')).decision, {})
  if (mode !== 'Native') {
    assert.equal(isReadProgram(code(send)), false)
    const mixed = sdk(`${code(send)};inspect(await tools.write({}))`)
    const wider = sdk(code({ ...send, sandbox_permissions: 'danger-full-access' }))
    assert.deepEqual((await run(mixed, wider, '仅作答')).decision, {})
    const log = await child.session.readEvents()
    assert.ok(log.filter(e => e.type === 'tool/result').slice(-2).every(e => e.data.message.isError))
    assert.ok(log.some(e => e.type === 'tool/ptc-dispatch' && e.data.name === OBSERVER_ACTION && !e.data.isError))
  }
  assert.equal(tools.getRegistration(OBSERVER_ACTION, main.agent), undefined)
  assert.deepEqual(tools.getAll(main.agent), declarations)
  assert.deepEqual(await main.agent.session.readEvents(), events)
})

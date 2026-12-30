import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { Supervisor } from '../src/runtime/supervisor.ts'
import { supervisorInputSchema } from '../src/contracts/remote-schema.ts'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { resolveSpacePaths } from '../src/storage/space-fs.ts'
import { MemorySqliteStore } from '../src/storage/sqlite-store.ts'
import { extractTextBlocks, SUPERVISOR_SOURCE } from '../src/sync/dsh-dialogue.ts'

const human = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const sessionId = SessionId('session')
const silent = { observation: '无需推进', action: { kind: 'none' } }

function fixture(t: TestContext) {
  const rootDir = mkdtempSync(join(tmpdir(), 'supervisor-'))
  const settings = normalizeMemorySettings({ rootDir })
  const paths = resolveSpacePaths(settings, settings.spaces[0]!)
  const store = new MemorySqliteStore(join(rootDir, 'session.sqlite'))
  const responses: unknown[] = []
  const calls: { prompt: any; signal: AbortSignal; web: () => boolean }[] = []
  const answers: unknown[] = []
  const nextStep: UserMessage[] = [], nextTurn: UserMessage[] = []
  const cancels: unknown[] = []
  const events = [{ type: 'user/message', data: human('只写前三章'), seq: 0, time: 1 }]
  const parent = {
    status: 'idle', session: { id: sessionId, header: buildSessionHeader(sessionId), readEvents: async () => events },
    whenIdle: async () => {},
    inbox: { nextStep, nextTurn,
      remove: (id: string) => change(id), replace: (id: string, message: UserMessage) => change(id, message) },
    followup(message: UserMessage) { nextTurn.push(message) },
    steer(message: UserMessage) { nextStep.push(message) },
    cancel(...args: unknown[]) { cancels.push(args) },
  }
  function change(id: string, replacement?: UserMessage) {
    for (const queue of [nextStep, nextTurn]) {
      const i = queue.findIndex(m => m.id === id)
      if (i !== -1) { queue.splice(i, 1, ...replacement ? [replacement] : []); return true }
    }
    return false
  }
  const blocked = { approval: false, questions: [] as unknown[] }
  const host = {
    pending: () => blocked, context: () => ({ contextWindow: 32_000, projectedTokens: 31_000 }),
    compact: async () => {}, answer: (...args: unknown[]) => { answers.push(args); return true },
    changed: () => {}, subscribe(fn: () => void) { host.changed = fn; return () => { host.changed = () => {} } },
  }
  const watcher = new Supervisor({ parent: parent as never, paths, store, host, active: () => true,
    fork: (prefix, web) => {
      assert.equal(prefix, events)
      return { dispose: async () => {}, setWeb: value => { web = value }, run: async (prompt, signal) => {
        calls.push({ prompt: JSON.parse(prompt.split('\n').at(-1)!), signal, web: () => web })
        const next = await responses.shift()
        if (next instanceof Error) throw next
        return JSON.stringify(next)
      } }
    },
  })
  t.after(async () => { await watcher.stop(); store.close(); rmSync(rootDir, { recursive: true, force: true }) })
  const view = () => watcher.snapshot()
  const event = (type: string, data: unknown, time = 0) => watcher.event({ type, data, time } as never)
  const auto = () => watcher.act({ sessionId, action: 'auto', auto: true })
  const ask = (text: string) => watcher.act({ sessionId, action: 'ask', text })
  const run = () => { parent.status = 'running'; event('turn/start', { turn: 1 }) }
  const step = (step: number, time: number) => {
    const call = { step, name: 'read', arguments: '{}' }
    event('tool/call', call, time); event('tool/call', call, time); event('step/end', { step }, time)
  }
  const end = (reason: unknown = { kind: 'completed' }) => { parent.status = 'idle'; event('turn/end', { reason }) }
  return { watcher, auto, ask, run, step, event, end, host, blocked, responses, calls, view, nextStep, nextTurn, answers, cancels, store }
}

test('网页权限实时作用于在途观察并持久化，不重启分叉，也不给私聊联网', async t => {
  const f = fixture(t)
  const setWeb = (web: boolean) => f.watcher.act(supervisorInputSchema.parse({ sessionId, action: 'web', web }))
  const observation = Promise.withResolvers<unknown>()
  const reply = Promise.withResolvers<unknown>()
  f.responses.push(observation.promise, reply.promise, silent)
  f.watcher.act({ sessionId, action: 'refresh' }); await tick()
  const first = f.calls[0]!
  assert.equal(first.web(), false)
  assert.equal(setWeb(true).web, true)
  assert.equal(first.web(), true)
  assert.equal(f.store.supervisorState(sessionId)?.web, true)
  assert.equal(setWeb(false).web, false)
  assert.equal(first.web(), false)
  assert.equal(f.store.supervisorState(sessionId)?.web, false)
  assert.equal(first.signal.aborted, false)
  assert.equal(f.calls.length, 1)
  observation.resolve(silent); await tick()
  setWeb(true)
  f.ask('私下说'); await tick()
  assert.equal(f.calls[1]!.web(), false)
  setWeb(false); setWeb(true)
  assert.equal(f.calls[1]!.web(), false)
  reply.resolve({ reply: '知道了' }); await tick()
  assert.equal(f.view().history.at(-1)?.text, '知道了')
  f.watcher.act({ sessionId, action: 'clear' })
  assert.equal(f.store.supervisorState(sessionId)?.web, true)
  f.watcher.act({ sessionId, action: 'refresh' }); await tick()
  assert.equal(f.calls[2]!.web(), true)
})

for (const kind of ['stop', 'stop_send', 'steer']) {
  test(`工具步抽检按步去重、按时节流：${kind}`, async t => {
    const f = fixture(t)
    f.run()
    for (let i = 1; i <= 10; i++) f.step(i, 40_000)
    await tick()
    assert.equal(f.calls.length, 0, '手动模式不抽检')
    f.auto(); f.run()
    f.responses.push({ observation: '反复空转', action: { kind }, suggestion: kind === 'stop' ? null : '只写前三章' })
    for (let i = 1; i <= 4; i++) f.step(i, 5000 * i)
    await tick()
    assert.equal(f.calls.length, 0)
    f.step(5, 35_000)
    await tick()
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0]!.prompt.situation.trigger, 'progress')
    assert.equal(f.cancels.length, kind === 'steer' ? 0 : 1)
    if (kind !== 'steer') assert.deepEqual(f.cancels[0], [{ kind: 'user' }, { keepInbox: true }])
    const messages = kind === 'steer' ? f.nextStep : f.nextTurn
    assert.equal(messages.length, kind === 'stop' ? 0 : 1)
    for (const m of messages) {
      assert.equal(m.source.kind, SUPERVISOR_SOURCE)
      assert.equal(extractTextBlocks(m.content), '只写前三章')
    }
    for (let i = 6; i <= 20; i++) f.step(i, 50_000)
    await tick()
    assert.equal(f.calls.length, 1)
  })
}

test('运行中替换和撤回只影响未消费的代发；真人打字撤回排队但不关自动', async t => {
  const f = fixture(t)
  f.run()
  const send = () => {
    f.responses.push({ reply: '收到', auto: true, action: { kind: 'send' }, suggestion: '先拟稿' })
    f.ask('自动推，先拟稿')
  }
  send(); await tick()
  const id = f.nextTurn[0]!.id
  f.responses.push({ reply: '好的', action: { kind: 'replace', id }, suggestion: '先给提纲' })
  f.ask('改成先写提纲'); await tick()
  assert.equal(f.calls.at(-1)!.prompt.situation.queued[0].id, id)
  assert.equal(extractTextBlocks(f.nextTurn[0]!.content), '先给提纲')
  f.responses.push({ reply: '好', action: { kind: 'withdraw', id: f.nextTurn[0]!.id } })
  f.ask('先撤了'); await tick()
  assert.equal(f.nextTurn.length, 0)
  send(); await tick()
  const user = human('这轮我来')
  f.nextTurn.push(user)
  f.watcher.act({ sessionId, action: 'draft', drafting: true })
  assert.deepEqual(f.nextTurn, [user])
  assert.equal(f.view().auto, true)
  f.watcher.inbox(user, false)
  f.nextTurn.shift(); f.run(); f.event('user/message', user)
  f.responses.push({ observation: '还有下一步', action: { kind: 'send' }, suggestion: '再写第二章' })
  f.end(); await tick()
  assert.equal(f.calls.at(-1)!.prompt.feedback, '这轮我来')
  assert.equal(f.view().auto, true)
  assert.equal(extractTextBlocks(f.nextTurn[0]!.content), '再写第二章')
  assert.equal(f.cancels.length, 0)
})

test('最新私聊打断旧分叉并合并原话，问情况不转发，托管双向同步', async t => {
  const f = fixture(t)
  const old = Promise.withResolvers<unknown>()
  f.responses.push(old.promise, { reply: '只讨论', note: '只看原件', auto: true, action: { kind: 'none' } })
  f.ask('接下来自动盯着原件'); await tick()
  assert.ok(f.view().busy && f.view().canAsk)
  f.ask('先告诉我进展'); await tick()
  old.resolve({ reply: '过期', action: { kind: 'send' }, suggestion: '不应发送' }); await tick()
  assert.ok(f.calls[0]!.signal.aborted)
  assert.deepEqual(f.calls[1]!.prompt.pendingChat, ['接下来自动盯着原件', '先告诉我进展'])
  assert.deepEqual(f.view().history.map(m => m.text), ['接下来自动盯着原件', '先告诉我进展', '只讨论'])
  assert.equal(f.view().auto, true)
  f.responses.push({ reply: '好的', auto: false, action: { kind: 'none' } })
  f.ask('先别自动发了'); await tick()
  assert.equal(f.calls.at(-1)!.prompt.note, '只看原件')
  assert.equal(f.view().auto, false)
  assert.equal(f.nextTurn.length, 0)
})

test('读取 token 压力，运行中安排原生压缩，完成后再继续判断', async t => {
  const f = fixture(t)
  const compacted = Promise.withResolvers<void>()
  let compactions = 0
  f.host.compact = async () => { compactions++; await compacted.promise }
  f.auto(); f.run()
  f.responses.push({ reply: '收尾后压缩', action: { kind: 'compact' } }, { observation: '已压缩', suggestion: '下一步', action: { kind: 'send' } })
  f.ask('给主会话压缩一下'); await tick()
  assert.equal(compactions, 0)
  assert.equal(f.calls[0]!.prompt.situation.tokens.projectedTokens, 31_000)
  f.end(); await tick()
  assert.equal(compactions, 1)
  assert.equal(f.calls.length, 1)
  compacted.resolve(); await tick()
  assert.equal(f.calls[1]!.prompt.situation.trigger, 'compacted')
  assert.equal(extractTextBlocks(f.nextTurn[0]!.content), '下一步')
  assert.equal(f.view().timeline.filter(e => e.text.includes('/compact')).length, 2)
})

test('只代答有依据的 userQuestions；开放分岔待命，审批期间拒绝任何模型操作', async t => {
  const f = fixture(t)
  f.auto(); f.run()
  const question = { id: 'n', question: '写几章？', options: [{ label: '三章' }] }
  const answer = { kind: 'answer', id: 'ask1', answers: { n: ['三章'] }, basis: '用户说前三章' }
  f.blocked.questions = [{ id: 'ask1', questions: [question] }]
  f.responses.push({ observation: '有明确委托', action: answer })
  f.host.changed(); f.host.changed(); await tick()
  assert.deepEqual(f.calls[0]!.prompt.situation.questions, f.blocked.questions)
  assert.deepEqual(f.answers, [['ask1', answer.answers]])
  f.blocked.questions = [{ id: 'ask2', questions: [{ id: 'kind', question: '结局？' }] }]
  f.responses.push({ observation: '不猜', action: { kind: 'wait', reason: '结局请你拍板' } })
  f.host.changed(); await tick()
  assert.match(f.view().waitingForUser, /结局/)
  f.blocked.approval = true; f.host.changed(); await tick()
  f.responses.push({ reply: '不能批准', action: answer })
  f.ask('现在什么情况'); await tick()
  assert.equal(f.calls.length, 3)
  assert.equal(f.answers.length, 1)
  assert.match(f.view().waitingForUser, /审批/)
  assert.equal(f.view().auto, true)
  f.blocked.approval = false; f.blocked.questions = []; f.host.changed(); await tick()
  assert.equal(f.view().waitingForUser, '')
})

test('主会话按 providerRetryAfterMs 自动继续；冷却时副驾仍可对话，手动恢复不重复发', async t => {
  const f = fixture(t)
  f.auto(); f.run()
  const failure = { kind: 'error', error: { code: 'QUOTA', status: 429, providerRetryAfterMs: 40 } }
  f.end(failure)
  assert.ok(f.view().retryAt > 0 && f.view().auto)
  f.responses.push({ reply: '还在冷却' })
  f.ask('为什么停了？'); await tick()
  assert.equal(f.view().history.at(-1)?.text, '还在冷却')
  await t.waitFor(() => assert.equal(f.nextTurn.length, 1))
  assert.equal(extractTextBlocks(f.nextTurn.shift()!.content), '继续')
  assert.equal(f.view().quotaPause, null)
  f.run(); f.end(failure)
  f.watcher.act({ sessionId, action: 'resume' })
  f.watcher.act({ sessionId, action: 'resume' })
  assert.equal(f.nextTurn.length, 1)
  assert.equal(f.view().timeline.filter(e => e.kind === 'resume').length, 2)
})

test('监督请求瞬时失败仅重跑未完成私聊；清空后不残留素材', async t => {
  const f = fixture(t)
  f.auto()
  f.responses.push(Object.assign(new Error('503'), { code: 'SERVER', providerRetryAfterMs: 20 }), { ...silent, reply: '已记下' })
  f.ask('一直看原件'); await tick()
  assert.equal(f.view().quotaPause, 'observer')
  await t.waitFor(() => assert.equal(f.view().history.at(-1)?.text, '已记下'))
  assert.equal(f.view().auto, true)
  assert.deepEqual(f.calls[1]!.prompt.pendingChat, ['一直看原件'])
  assert.equal(f.nextTurn.length, 0)
  assert.deepEqual(f.store.getDialogue(`dsh-supervisor:${sessionId}`)?.turns.map(m => m.text), ['一直看原件'])
  f.watcher.act({ sessionId, action: 'clear' })
  assert.equal(f.view().timeline.length, 0)
  assert.deepEqual(f.store.supervisorState(sessionId)?.timeline, [])
  assert.ok(!f.store.getDialogue(`dsh-supervisor:${sessionId}`))
})

test('缺省 action 和显式 none 都只给建议，重开托管也不补发', async t => {
  const f = fixture(t)
  f.auto()
  for (const action of [undefined, { kind: 'none' }]) {
    f.responses.push({ observation: '有分歧', suggestion: '只供选择', action })
    f.watcher.act({ sessionId, action: 'refresh' }); await tick()
    assert.equal(f.view().suggestion, '只供选择')
    f.watcher.act({ sessionId, action: 'auto', auto: false }); f.auto()
    assert.equal(f.nextTurn.length, 0)
  }
})

test('代发只按实际入场记账，保留当时文稿差异，真人接管后不串入下一稿', async t => {
  const f = fixture(t)
  let seq = 1
  const commit = (type: string, data: unknown) => f.watcher.event({ type, data, seq: seq++, time: Date.now() } as never)
  const diff = (oldText: string, newText: string) => ({ diffs: [{ path: '第一章.md', oldText, newText }] })
  commit('tool/result', { message: { isError: false }, meta: diff('草稿', '第一版') })
  f.responses.push({ observation: '对照两版', action: { kind: 'send' }, suggestion: '为什么改这里' })
  f.auto(); f.watcher.act({ sessionId, action: 'refresh' }); await tick()
  assert.deepEqual(f.store.observerCases(), [])
  commit('user/message', f.nextTurn.shift())
  commit('tool/ptc-dispatch', { name: 'write', isError: false, meta: diff('第一版', '第二版') })
  commit('tool/result', { message: { isError: true }, meta: diff('第二版', '失败的第三版') })
  commit('assistant/message', { message: { content: '改后汇报' } })
  commit('user/message', human('停'))
  commit('assistant/message', { message: { content: '接管后的新稿' } })
  const [receipt] = f.store.observerCases()
  assert.equal(receipt?.replySource, 'relay')
  assert.equal(receipt?.beforeChange?.newText, '第一版')
  assert.equal(receipt?.outcome?.change?.oldText, '第一版')
  assert.equal(receipt?.outcome?.change?.newText, '第二版')
  assert.equal(receipt?.outcome?.end, 'user-input')
  assert.equal(receipt?.outcome?.assistant, '改后汇报')
  f.watcher.act({ sessionId, action: 'clear' })
  assert.deepEqual(f.store.observerCases(), [])
})

test('建议按版本一键发送，无署名、不误计真人或复发旧卡片', async t => {
  const f = fixture(t)
  f.responses.push({ observation: '检查原件', suggestion: '[监督者代发] 拿原稿并排看', action: { kind: 'none' } })
  f.watcher.act({ sessionId, action: 'refresh' }); await tick()
  const card = { sessionId, action: 'send' as const, suggestionAt: f.view().updatedAt }
  assert.throws(() => f.watcher.act({ ...card, suggestionAt: card.suggestionAt - 1 }), /已更新/)
  f.watcher.act(card)
  assert.throws(() => f.watcher.act(card), /已更新/)
  assert.equal(f.nextTurn.length, 1)
  assert.deepEqual(f.nextTurn[0]!.content, [{ type: 'text', text: '拿原稿并排看' }])
  assert.equal(f.nextTurn[0]!.source.kind, SUPERVISOR_SOURCE)
  assert.equal(f.view().auto, false)
  assert.deepEqual(f.store.observerCases(), [])
})

test('私人指令跨越主回合自然结束仍只执行一次', async t => {
  const f = fixture(t)
  const slow = Promise.withResolvers<unknown>()
  f.responses.push(slow.promise)
  f.run(); f.ask('让它补一份原稿'); await tick()
  f.end()
  slow.resolve({ reply: '好', action: { kind: 'send' }, suggestion: '补一份原稿' }); await tick()
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.nextTurn.map(m => extractTextBlocks(m.content)), ['补一份原稿'])
})

test('真人打字中断即将发出的代发，过期判断返回也不执行', async t => {
  const f = fixture(t)
  const slow = Promise.withResolvers<unknown>()
  f.responses.push(slow.promise)
  f.auto(); f.run(); f.end(); await tick()
  assert.ok(f.view().busy)
  f.watcher.act({ sessionId, action: 'draft', drafting: true })
  slow.resolve({ observation: '过时', suggestion: '禁止发送', action: { kind: 'send' } })
  await tick()
  assert.equal(f.nextTurn.length, 0)
  assert.equal(f.calls[0]!.signal.aborted, true)
  assert.equal(f.view().auto, true)
  assert.equal(f.view().busy, false)
})

test('冷却到期时如正私聊，等答完自动接续，不重发私聊', async t => {
  const f = fixture(t)
  const slow = Promise.withResolvers<unknown>()
  f.responses.push(slow.promise)
  f.auto(); f.run()
  f.end({ kind: 'error', error: { code: 'ACCOUNT_QUOTA', providerRetryAfterMs: 10 } })
  f.ask('还需要等多久？')
  await t.waitFor(() => assert.equal(f.view().retryAt, 0))
  assert.equal(f.nextTurn.length, 0)
  slow.resolve({ reply: '刚刚恢复' }); await tick()
  assert.equal(f.calls.length, 1)
  assert.equal(extractTextBlocks(f.nextTurn[0]!.content), '继续')
  assert.equal(f.view().quotaPause, null)
})

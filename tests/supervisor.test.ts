import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { supervisorViewSchema } from '../src/contracts/remote-schema.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'
import { MemorySqliteStore } from '../src/storage/sqlite-store.ts'
import { captureSpaceSnapshotFiles, resolveSpacePaths, restoreSpaceSnapshotFiles } from '../src/storage/space-fs.ts'
import { isSyntheticPluginPrompt } from '../src/sync/dsh-dialogue.ts'
import { registerMemoryCommand } from '../src/runtime/commands.ts'

const prediction = { observation: '只核了配置', suggestion: '用旧程序试过吗？', note: '目标是升级能否生效' }
function user(seq: number, text: string, kind = 'user') {
  return { type: 'user/message', seq, time: Date.now(), data: { role: 'user', source: { kind }, content: [{ type: 'text', text }] } } as const
}
function setup() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-witness-'))
  const settings = normalizeMemorySettings({ rootDir, spaces: [{ id: 'default', workspacePrefixes: [] }, { id: 'other', workspacePrefixes: [rootDir + '/other-project'] }] })
  const header = { id: 'a', cwd: rootDir + '/work', origin: 'user' }
  const events: any[] = [
    user(0, '帮我看下升级'), user(1, 'internal-data', 'system'),
    { type: 'tool/call', seq: 2, data: { name: 'run_code', arguments: JSON.stringify({ description: '核对配置', code: 'secret-code' }) } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: '已测试' }, { type: 'reasoning', text: 'hidden-text' }] } } },
  ]
  const prompts: string[] = []
  const calls: string[] = []
  let generate: () => Promise<string> = async () => JSON.stringify(prediction)
  const session = { id: header.id, header, get seq() { return events.length }, async readEvents() { return events.slice() } }
  const agent = { session, model: { current: () => ({ provider: 'offline', model: 'test' }) } }
  const ctx = { get(name: string) {
    if (name === 'agents') return { get: (id: string) => id === header.id ? agent : undefined }
    if (name === 'llm') return { async *stream(input: any) {
      calls.push(input.messages[0].content[0].text)
      yield { type: 'text-delta', index: 0, text: await generate() }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } }
  const runtime = new MemoryRuntime({ ctx: ctx as never, getSettings: () => settings,
    getSessionQuery: () => ({ listSessions: async () => [], readSession: async () => { throw Error() } }),
    createMaintainer: ({ paths }) => ({
      spaceId: paths.id, getSessionId: () => 'maintainer', isRunning: () => false,
      async runTurn(req) { prompts.push(req.prompt); return { sessionId: 'maintainer', reply: 'ok' } },
      async dispose() {}, async resetSession() {},
    }),
  })
  const paths = resolveSpacePaths(settings, settings.spaces[0]!)
  runtime.saveMemoryManual('default', '这是个人记忆')
  const store = new MemorySqliteStore(paths.dbFile)
  onTestFinished(async () => {
    await runtime.dispose()
    store.close()
    fs.rmSync(rootDir, { recursive: true, force: true })
  })
  const act = (action: 'start' | 'read' | 'stop' | 'refresh' | 'ask', text?: string) => runtime.supervise({ sessionId: 'a', action, text })
  function emit(ev: any) { events.push(ev); runtime.observer('a')!.event(ev) }
  return { act, runtime, header, paths, store, prompts, calls, emit, set: (f: typeof generate) => { generate = f } }
}

describe('session opt-in observer', () => {
  it('loads only allowed material, keeps its own context, records pre-reply judgement separately and feeds it back once', async () => {
    const t = setup()
    fs.writeFileSync(path.join(t.paths.libraryDir, '产品.md'), '# 参照\n\n这是另一段确切原例')
    fs.writeFileSync(path.join(t.paths.rootDir, 'private.txt'), 'outside-secret')
    expect((await t.act('read')).enabled).toBe(false)
    expect(t.calls).toHaveLength(0)
    t.set(async () => JSON.stringify(t.calls.length === 1 ? { read: ['产品.md', '../private.txt'] } : prediction))
    expect((await t.act('start')).busy).toBe(true)
    await tick()
    const view = supervisorViewSchema.parse(await t.act('read'))
    expect(view.suggestion).toBe(prediction.suggestion)
    expect(t.calls).toHaveLength(2)
    expect(t.calls[1]).toContain('这是另一段确切原例')
    expect(t.calls[0]).toContain('这是个人记忆')
    expect(t.calls[0]).toContain('核对配置')
    expect(t.calls.join('')).not.toMatch(/outside-secret|secret-code|internal-data|hidden-text/)
    expect((await t.runtime.supervise({sessionId: 'b', action: 'read'})).enabled).toBe(false)
    t.emit(user(4, '不是本人', 'system'))
    expect(t.store.observerCases()).toEqual([])
    t.emit(user(5, '你测的是真旧版吗'))
    expect(t.store.observerCases()[0]).toMatchObject({
      sourceKey: 'dsh:a', throughSeq: 3, replySeq: 5, suggestion: prediction.suggestion, reply: '你测的是真旧版吗',
    })
    expect(t.store.getDialogue('dsh:a')).toBeUndefined()
    expect((await t.act('read')).suggestion).toBe('')
    await t.act('refresh'); await tick()
    expect(t.calls.at(-1)).toContain(prediction.note)
    expect((await t.runtime.maintainSpace()).ran).toBe(true)
    expect(t.prompts[0]).toContain(prediction.suggestion)
    expect(t.prompts[0]).toContain('你测的是真旧版吗')
    expect(isSyntheticPluginPrompt(t.prompts[0]!)).toBe(true)
    expect((await t.runtime.maintainSpace()).ran).toBe(false)
    expect(t.store.observerCases()).toHaveLength(1)
  })
  it('does not contaminate main dialogue or research with private chat; keeps a silence as a real observation', async () => {
    const t = setup()
    await t.act('start'); await tick()
    t.set(async () => JSON.stringify({ answer: 'private-answer' }))
    await t.act('ask', 'private-chat'); await tick()
    expect((await t.act('read')).history.at(-1)?.text).toBe('private-answer')
    t.emit(user(4, '试试'))
    expect(t.store.observerCases()).toEqual([])
    t.set(async () => JSON.stringify({ observation: '先等等' }))
    t.emit({ type: 'turn/end', seq: 5 }); await tick()
    expect(t.calls.at(-1)).not.toContain('private-chat')
    t.emit(user(6, '漏了一处'))
    expect(t.store.observerCases()[0]?.suggestion).toBe('')
    expect(JSON.stringify(t.store.observerCases())).not.toContain('private-')
  })
  it('rejects late results even if the human message is still queued, cancels on stop, rejects inactive or excluded sessions', async () => {
    const t = setup()
    const late = Promise.withResolvers<string>()
    t.set(() => late.promise)
    await t.act('start'); await tick()
    t.runtime.observer('a')!.inbox(user(4, '已经发了').data as never, false)
    late.resolve(JSON.stringify(prediction)); await tick()
    t.emit(user(4, '已经发了'))
    expect(t.store.observerCases()).toEqual([])
    await t.act('refresh'); await t.act('stop'); await tick()
    expect((await t.act('read')).enabled).toBe(false)
    await expect(t.runtime.supervise({sessionId:'cold', action:'start'})).rejects.toThrow()
    t.store.addExcludedSession('a', 'manual')
    await expect(t.act('start')).rejects.toThrow()
  })
})

describe('research between maintenance turns', () => {
  it('can revisit reviewed evidence without new input, keeps hypotheses out of recall and rotates without self-waking', async () => {
    const t = setup()
    const file = path.join(t.paths.rootDir, 'QUESTIONS.md')
    fs.writeFileSync(file, '# 待解\n## 山中岁月\n猜想甲\n## 另外的问题\n猜想乙')
    const snap = captureSpaceSnapshotFiles(t.paths)
    fs.writeFileSync(file, '')
    restoreSpaceSnapshotFiles(t.paths, snap)
    t.store.upsertDialogue({ doc: {sourceKey:'x:old', harness:'x', sessionId:'old', updatedAt:1, turns:[{role:'user',text:'山中岁月'}]}, watermark:'w' })
    t.store.markReviewed(['x:old'])
    expect(JSON.stringify(t.runtime.recall())).not.toContain('猜想甲')
    expect((await t.runtime.maintainSpace()).ran).toBe(true)
    expect(t.prompts[0]).toContain('猜想甲')
    expect(t.prompts[0]).toContain('x:old')
    expect((await t.runtime.maintainSpace()).ran).toBe(false)
    await t.runtime.maintainSpace(undefined, {manual:true})
    expect(t.prompts[1]).toContain('猜想乙')
    const register = vi.fn(() => () => {})
    registerMemoryCommand({get:()=>({register})} as never, t.runtime)
    const result = await (register.mock.calls as any)[0][0].handler({agent:{id:'a'},rawInput:'study 关于命运的期待',signal:new AbortController().signal})
    expect(result.kind).toBe('success')
    expect(t.prompts[2]).toContain('关于命运的期待')
  })
})

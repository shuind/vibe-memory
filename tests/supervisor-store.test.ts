import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService, { defineTool, type ToolDefinition, type ToolGuard } from '@deepseek-ai/dsh-tools'
import { buildMaintainerTools, scopeSupervisorStudy } from '../src/agent/maintainer-tools.ts'
import { buildSupervisorWakePrompt } from '../src/agent/prompt.ts'
import { prepareResearch } from '../src/agent/research.ts'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { executeLocalDeepRecall, formatLocalDeepRecall } from '../src/storage/deep-recall.ts'
import { ensureSpaceLayout, resolveSpacePaths } from '../src/storage/space-fs.ts'
import { MemorySqliteStore } from '../src/storage/sqlite-store.ts'
import { projectDshEventsToDialogue, SUPERVISOR_SOURCE } from '../src/sync/dsh-dialogue.ts'

const id = 'session-a9c29357-example'
const key = `dsh-supervisor:${id}`
const mainKey = `dsh:${id}`
const on = { enabled: true, auto: true, web: false, note: '仅本轮副驾知道的笔记' }
const off = { enabled: false, auto: false, web: true, note: '新的笔记' }
const user = { kind: 'user', text: '  先把两版原件摆在一起\n再判断。  ', at: 42 }

function fixture(t: TestContext) {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-supervisor-'))
  const settings = normalizeMemorySettings({ rootDir })
  const paths = resolveSpacePaths(settings, settings.spaces[0]!)
  ensureSpaceLayout(paths)
  const handles: { close(): void }[] = []
  const open = (readOnly = false) => {
    const store = new MemorySqliteStore(paths.dbFile, { readOnly })
    handles.push(store)
    return store
  }
  t.after(() => {
    for (const handle of handles) handle.close()
    rmSync(rootDir, { recursive: true, force: true })
  })
  return { paths, open }
}

test('legacy read-only databases, two writers, equal timestamps and switch-only updates preserve the timeline', t => {
  const { paths, open } = fixture(t)
  new DatabaseSync(paths.dbFile).close()
  const reader = open(true)
  assert.equal(reader.supervisorState(id), undefined)
  assert.equal(reader.supervisorEnabled(id), false)
  const a = open(), b = open()
  a.saveSupervisorState(id, on)
  assert.deepEqual(reader.supervisorState(id), { ...on, timeline: [] })
  assert.equal(reader.supervisorEnabled(id), true)
  const reply = { kind: 'reply', text: '回复', at: user.at }
  b.saveSupervisorState(id, on, user, paths.rootDir)
  a.saveSupervisorState(id, on, reply)
  b.saveSupervisorState('other', on, reply)
  a.saveSupervisorState(id, on, user)
  b.saveSupervisorState(id, off)
  a.close(); b.close()
  const reopened = open()
  assert.equal(reopened.supervisorEnabled(id), false)
  assert.deepEqual(reopened.supervisorState(id), { ...off, timeline: [user, reply, user] })
  assert.deepEqual(reader.supervisorState('other'), { ...on, timeline: [reply] })
  assert.equal(reader.getDialogue(key)?.cwd, paths.rootDir)
  assert.deepEqual(reader.getDialogue(key)?.turns, [user, user].map(u => ({ role: 'user', text: u.text, timestamp: u.at })))
})

test('deeprecall gets only human side input; DSH lookup, re-sync, relay attribution and memory queue stay independent', t => {
  const { paths, open } = fixture(t)
  const store = open()
  const header = buildSessionHeader(SessionId(id), { cwd: paths.rootDir })
  const relay = { type: 'user/message', time: 2, data: { role: 'user', source: { kind: SUPERVISOR_SOURCE, form: 'relay' },
    content: [{ type: 'text', text: '背景'.repeat(120) + 'relayMarker' }] } }
  const human = { type: 'user/message', time: 1, data: { role: 'user', source: { kind: 'user' }, content: '写个说明' } }
  const sync = (events: unknown[]) => store.upsertDialogue({ watermark: String(events.length),
    doc: projectDshEventsToDialogue(header, events as never) })
  sync([human, relay])
  store.markReviewed([mainKey])
  const before = store.getDialogue(mainKey)
  const kinds = ['reply', 'observation', 'suggestion', 'action', 'wait', 'pause', 'resume', 'error', 'assistant', 'USER', 'unknown']
  const model = kinds.map(kind => ({ kind, text: `neverRecallMe:${kind}`, at: 41 }))
  for (const e of model) store.saveSupervisorState(id, on, e)
  assert.equal(store.getDialogue(key), undefined)
  store.saveSupervisorState(id, on, user, paths.rootDir)
  assert.deepEqual(store.supervisorState(id)?.timeline, [...model, user])
  assert.deepEqual(store.getDialogue(mainKey), before)
  for (const lookup of [id, 'session-', 'a9c29357', mainKey]) {
    assert.deepEqual(store.resolveDialogue(lookup), { status: 'found', dialogue: before })
  }
  assert.deepEqual(store.listDialogues({ onlyUnreviewed: true }), [])
  assert.equal(store.stats().unreviewedCount, 0)
  assert.deepEqual(store.listRecentWindow().map(d => d.sourceKey), [mainKey])
  assert.deepEqual(store.observerCases(), [])
  assert.equal(store.getKv('exam:last'), undefined)
  const input = { store: open(true), paths, spaceId: 'default', spaceLabel: 'default' }
  const hits = (query: string) => executeLocalDeepRecall({ ...input, query }).dialogueHits
  assert.equal(hits('两版原件')[0]?.sourceKey, key)
  assert.equal(hits('两版原件')[0]?.sessionId, id)
  assert.deepEqual(hits('neverRecallMe'), [])
  assert.deepEqual(store.searchDialogues(on.note), [])
  assert.match(hits('relayMarker')[0]!.snippet, /^\[监督者代发\]/)
  const read = (sourceKey: string) => formatLocalDeepRecall(executeLocalDeepRecall({ ...input, sourceKey }))
  assert.ok(read(key).includes(mainKey))
  assert.ok(read(key).includes(user.text.trim()))
  assert.match(read(mainKey), /【监督者代发】/)
  assert.doesNotMatch(read(mainKey), /两版原件|【用户 · 2/)
  sync([human, relay, human])
  assert.equal(store.getDialogue(mainKey)?.reviewedTurns, 2)
  assert.equal(store.getDialogue(key)?.turnCount, 1)
  assert.deepEqual(store.listDialogues({ onlyUnreviewed: true }).map(d => d.sourceKey), [mainKey])
})

test('direct calibration is durable across named studies, stale acknowledgments, rebuild and per-session clear', t => {
  const { paths, open } = fixture(t)
  const store = open()
  store.saveSupervisorState(id, on, user)
  const study = (manual = false) => prepareResearch(paths, store, { manual })
  assert.equal(prepareResearch(paths, store, { manual: false, exclude: [mainKey] }).text, '')
  const first = study()
  assert.ok(first.text.includes(`"sourceKey":"${key}","offset":0,"mainSourceKey":"${mainKey}"`))
  assert.doesNotMatch(first.text, /两版原件/)
  const prompt = buildSupervisorWakePrompt({ research: first.text, hasPendingGuideUpstream: true })
  assert.match(prompt, /只记进 \.\/QUESTIONS\.md/)
  assert.doesNotMatch(prompt, /融合完后删掉/)
  prepareResearch(paths, store, { manual: true, topic: '另外的问题' }).acknowledge()
  assert.equal(store.pendingPicksCount(), 1)
  store.saveSupervisorState(id, on, { ...user, at: 43 })
  first.acknowledge()
  assert.deepEqual(store.pendingPicks().map(p => p.offset), [1])
  study(true).acknowledge()
  assert.equal(store.pendingPicksCount(), 0)
  store.resetAllReviewed()
  assert.equal(store.stats().unreviewedCount, 0)
  assert.deepEqual(store.pendingPicks().map(p => p.offset), [0, 1])
  store.saveSupervisorState('other', on, { ...user, text: '别的会话' })
  const stale = study(true)
  store.clearSupervisorState(id)
  store.clearSupervisorState(id)
  assert.equal(store.supervisorState(id), undefined)
  assert.equal(store.getDialogue(key), undefined)
  assert.deepEqual(store.searchDialogues('两版原件'), [])
  assert.equal(store.supervisorEnabled('other'), true)
  assert.deepEqual(store.pendingPicks().map(p => p.sourceKey), ['dsh-supervisor:other'])
  store.saveSupervisorState(id, off)
  assert.deepEqual(store.supervisorState(id)?.timeline, [])
  store.saveSupervisorState(id, on, user)
  stale.acknowledge()
  assert.deepEqual(store.pendingPicks().map(p => p.sourceKey), [key])
})

test('a failed pick insert rolls back settings, timeline and compressed dialogue together', t => {
  const { paths, open } = fixture(t)
  const store = open()
  store.saveSupervisorState(id, off)
  const db = new DatabaseSync(paths.dbFile)
  try {
    db.exec("CREATE TRIGGER fail_pick BEFORE INSERT ON supervisor_picks BEGIN SELECT RAISE(ABORT,'pick failure'); END")
    assert.throws(() => store.saveSupervisorState(id, on, user), /pick failure/)
    assert.deepEqual(store.supervisorState(id), { ...off, timeline: [] })
    assert.equal(store.getDialogue(key), undefined)
    assert.equal(store.pendingPicksCount(), 0)
  } finally { db.close() }
})

test('study guards permit only reads and the fixed questions file, then expire before the next turn', async t => {
  const { paths } = fixture(t)
  let writer: ToolDefinition | undefined, guard: ToolGuard | undefined
  let notify: (session: { id: string }, event: { type: string }) => void
  const tools = {
    register(tool: ToolDefinition) { writer = tool; return () => { writer = undefined } },
    get() { return writer },
    guard(fn: ToolGuard) { guard = fn; return () => { guard = undefined } },
  }
  const agent = { id, ctx: { get: () => tools, on(_event: string, fn: typeof notify) { notify = fn; return () => {} } } }
  const close = scopeSupervisorStudy(agent as never, paths)
  const denied = (name: string, action?: string) => guard!({ name, arguments: { action } } as never)
  assert.equal(denied('memory_dialogues', 'read'), undefined)
  assert.equal(denied('memory_questions'), undefined)
  assert.ok(denied('memory_dialogues', 'sync'))
  for (const tool of ['memory_blind_test', 'memory_write_brief', 'run_code', 'apply_patch', 'write', 'pwsh']) assert.ok(denied(tool))
  await writer!.execute({ content: '## 备选' }, {} as never)
  assert.equal(await writer!.execute({}, {} as never), '## 备选')
  assert.equal(readFileSync(paths.supervisorFile, 'utf8'), '')
  notify!({ id }, { type: 'turn/end' })
  assert.equal(guard, undefined)
  assert.equal(writer, undefined)
  close()
})

test('rc.1 exposes research tools directly over an SDK-only root, then restores the existing live agent', async t => {
  const { paths, open } = fixture(t)
  const store = open()
  store.saveSupervisorState(id, on, user)
  const ctx = new Context()
  const plugins = [ctx.plugin(SessionDataService, []), ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(SystemPrompt), ctx.plugin(ToolsService)]
  for (const plugin of plugins) await plugin
  const agent = { id } as Agent
  const scope = createScope(ctx, agent)
  Object.assign(agent, { ctx: scope.ctx })
  const tools = ctx.get('tools')!
  // Like codex-hybrid, the root exposes run_code but not the SDK bindings on the wire.
  const run = defineTool({
    name: 'run_code', description: 'SDK entry', parameters: {},
    output: { schema: { type: 'string' }, render: () => [] },
    async execute() { throw new Error('unexpected program') },
  })
  const removeRoot = tools.setRoot({
    register: () => () => {}, include: () => () => {},
    get: name => name === run.name ? run : undefined, getAll: () => [run],
  })
  try {
    for (const def of buildMaintainerTools({ role: 'supervisor', paths, store, getTokenLimit: () => 300 })) {
      scope.ctx.get('tools')!.register(def)
    }
    const invoke = async (name: string, args: object) => (await tools.execute({
      agent, signal: AbortSignal.timeout(2000),
      calls: [{ type: 'tool-call', id: 'call' as never, name, arguments: JSON.stringify(args) }],
    })).results[0]!.result
    assert.equal(tools.get('memory_dialogues', agent), undefined)
    for (let i = 0; i < 2; i++) {
      const close = scopeSupervisorStudy(agent, paths)
      assert.deepEqual(tools.getAll(agent).map(d => d.name), ['memory_dialogues', 'memory_questions'])
      assert.deepEqual(tools.getAll().map(d => d.name), ['run_code'])
      assert.match(JSON.stringify(await invoke('memory_dialogues', { action: 'read', sourceKey: key })), /两版原件/)
      assert.match(JSON.stringify(await invoke('memory_dialogues', { action: 'sync' })), /非当面监督研究/)
      await invoke('memory_questions', { content: `## 候选 ${i}` })
      assert.equal(readFileSync(paths.questionsFile, 'utf8'), `## 候选 ${i}`)
      close()
      assert.equal(tools.get('run_code', agent), run)
      assert.equal(tools.getRegistration('memory_questions', agent), undefined)
      assert.equal(tools.checkGuards({ agent, name: 'run_code' } as never), undefined)
    }
  } finally {
    await scope.dispose(); removeRoot()
    for (const plugin of plugins.reverse()) await plugin.dispose()
  }
})

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage, LlmAdapter, LlmRuntime, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, SessionLogOffset, type SessionEvent } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'
import { MemorySqliteStore } from '../src/storage/sqlite-store.ts'
import { projectDshEventsToDialogue, syncDshSessions, syncSingleDshSession } from '../src/sync/dsh-dialogue.ts'
import { syncDshSessionsFromDisk } from '../src/sync/dsh-disk.ts'

const a = { model: 'base', provider: 'offline-a' }
const b = { model: 'base', provider: 'offline-b' }
const pending = { model: 'next', provider: 'unused' }
const header = buildSessionHeader(SessionId('routes'), { agentPreset: 'not-a-model' })

test('rc.1 offline agent attributes actual requests, not pending choices, presets or switch notices', async t => {
  const ctx = new Context()
  const plugins = [ctx.plugin(SessionDataService, []), ctx.plugin(SessionStore), ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(AgentRegistry), ctx.plugin(SystemPrompt), ctx.plugin(ToolsService), ctx.plugin(LlmRuntime), ctx.plugin(AgentLoop)]
  for (const plugin of plugins) await plugin
  const removeRoot = ctx.get('tools')!.setRoot(new NativeToolRegistry())
  const removeModel = ctx.get('llm')!.registerAdapter([a.provider, b.provider], new class extends LlmAdapter {
    override async resolveModel(provider: string, id: string) { return { provider, id, name: id } }
    override async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'answer' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }())
  const data = new ArraySessionData({ header, events: [], inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
  const main = await ctx.get('agents')!.createFromData(data, { agentOptions: a })
  t.after(async () => {
    await main.dispose(); removeModel(); removeRoot()
    for (const plugin of plugins.reverse()) await plugin.dispose()
  })
  for (const route of [a, a, b]) {
    if (route === b) main.agent.model.select(b)
    main.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'question' }] }))
    await main.agent.whenIdle()
  }
  main.agent.model.select(pending)
  const log = await main.agent.session.readEvents()
  assert.deepEqual(log.filter(e => e.type === 'request/header').map(e => e.data.header.config.provider), [a.provider, b.provider])
  const doc = projectDshEventsToDialogue(header, log)
  assert.deepEqual(doc.turns.map(t => t.model), [undefined, a, undefined, a, undefined, b])
  assert.deepEqual(doc.models, [a, b])
  assert.deepEqual(doc.lastModel, b)
})

function events(...rows: object[]): SessionEvent[] {
  return rows.map((row, seq) => ({ ...row, seq, time: seq + 1 })) as SessionEvent[]
}
const user = (content: string) => ({ type: 'user/message', data: { role: 'user', content } })
const request = (config: object) => ({ type: 'request/header', data: { header: { config } } })
const reply = (content: string, route?: object) => ({ type: 'assistant/message', data: { message: { content,
  ...(route ? { source: { kind: 'model', ...route, replayState: 'discard' } } : {}) } } })

test('full and idle sync share one database across projects; only the recent window follows cwd', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-projects-'))
  const settings = normalizeMemorySettings({ dir: join(root, 'data') })
  const alpha = buildSessionHeader(SessionId('alpha'), { cwd: join(root, 'first') })
  const beta = buildSessionHeader(SessionId('beta'), { cwd: join(root, 'second') })
  const query = {
    listSessions: async () => [{ header: alpha, live: true, persisted: false }],
    readSession: async (id: SessionId) => ({
      session: id === alpha.id ? alpha : beta,
      events: events(user(`project ${id}`), reply(`answer for ${id}`)),
      inheritedEventCount: SessionLogOffset(0),
    }),
  }
  const runtime = new MemoryRuntime({ getSettings: () => settings, getSessionQuery: () => query })
  t.after(async () => { await runtime.dispose(); rmSync(root, { recursive: true, force: true }) })
  assert.equal((await runtime.sync()).dshIngested, 1)
  assert.equal(await runtime.syncDshSessionNow(beta.id), true)
  assert.equal(runtime.getStatus().dialogueCount, 2)
  for (const project of [alpha, beta]) {
    const result = runtime.recall(project.cwd)
    assert.equal(result.rootDir, settings.dir)
    assert.deepEqual(result.recentDialogues.map(d => d.sourceKey), [`dsh:${project.id}`])
  }
  const found = await runtime.deepRecall({ cwd: alpha.cwd, sourceKey: 'dsh:beta', noSync: true })
  assert.match(found.text, /answer for beta/)
})

test('message source wins; header/context fallbacks persist; merged steps retain original turn offsets', () => {
  const doc = projectDshEventsToDialogue(header, events(
    user('first'), request({ ...a, reasoningEffort: 'discard' }), reply('one'), reply('two'),
    user('second'), { type: 'model/selection', data: pending }, reply('three'),
    user('third'), { type: 'request/context', data: b }, reply('four'), reply('five', a), reply('six', a),
    request(pending), { type: 'assistant/attempt', data: {} }, reply('', pending),
    user('[来自当前会话的 deeprecall 请求]'), reply('discard', pending),
  ))
  assert.deepEqual(doc.turns.map(t => t.text), ['first', 'one\n\ntwo', 'second', 'three', 'third', 'four\n\nfive\n\nsix'])
  assert.deepEqual(doc.turns.map(t => t.model), [undefined, a, undefined, a, undefined, undefined])
  assert.deepEqual(doc.models, [a, b])
  assert.deepEqual(doc.lastModel, a)
  assert.doesNotMatch(JSON.stringify(doc), /discard|unused/)
})

test('unknown assistant routes stay unknown without a usable source or request', () => {
  const doc = projectDshEventsToDialogue(header, events(
    user('first'), { type: 'model/selection', data: pending }, reply('one'),
    user('second'), request(a), request({ model: ' ' }), reply('two'), request(b),
  ))
  assert.equal(doc.lastModel, undefined)
  assert.equal(doc.models, undefined)
  assert.ok(doc.turns.every(turn => turn.model === undefined))
})

for (const mode of ['single', 'live', 'cold', 'standalone']) {
  test(`${mode}: dsh2 re-scan backfills routes, keeps reviews and shares the new watermark`, async t => {
    const dshHome = mkdtempSync(join(tmpdir(), 'vibe-memory-dsh-'))
    const store = new MemorySqliteStore(join(dshHome, 'db.sqlite'))
    t.after(() => { store.close(); rmSync(dshHome, { recursive: true, force: true }) })
    const dir = join(dshHome, 'sessions', header.id)
    mkdirSync(dir, { recursive: true })
    const raw = join(dir, 'session.v4.jsonl.zstd')
    const log = events(user('question'), request(a), reply('answer'))
    writeFileSync(raw, Buffer.concat([header, ...log].map(row => zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n')))))
    const stat = statSync(raw)
    const disk = mode === 'cold' || mode === 'standalone'
    const suffix = disk ? `-disk:${stat.size}:${Math.trunc(stat.mtimeMs)}` : ':2:3'
    const sourceKey = `dsh:${header.id}`
    store.upsertDialogue({ watermark: `dsh2${suffix}`, doc: { sourceKey, sessionId: header.id, harness: 'dsh', updatedAt: 3,
      turns: [{ role: 'user', text: 'question' }, { role: 'assistant', text: 'answer' }] } })
    store.markReviewed([sourceKey], 42, [1])
    const query = {
      listSessions: async () => [{ header, live: !disk, persisted: true }],
      readSession: async () => ({ session: header, events: log, inheritedEventCount: SessionLogOffset(0) }),
    }
    if (mode === 'single') await syncSingleDshSession(query, store, header.id)
    else if (mode === 'standalone') assert.deepEqual(syncDshSessionsFromDisk(store, { dshHome }).errors, [])
    else assert.deepEqual((await syncDshSessions(query, store, { dshHome })).errors, [])
    const doc = store.getDialogue(sourceKey)!
    assert.equal(doc.watermark, `dsh3${suffix}`)
    assert.deepEqual(doc.lastModel, a)
    assert.deepEqual(doc.models, [a])
    assert.deepEqual(doc.turns[1]!.model, a)
    assert.equal(doc.reviewedAt, 42)
    assert.equal(doc.reviewedTurns, 2)
    assert.equal(store.pendingPicks().length, 1)
    const repeat = await syncDshSessions(query, store, { dshHome })
    assert.deepEqual(repeat, { scanned: disk ? 0 : 1, skipped: 1, ingested: 0, errors: [] })
    if (disk) assert.equal(syncDshSessionsFromDisk(store, { dshHome }).scanned, 0)
  })
}

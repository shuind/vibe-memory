import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  buildMemoryRemoteDescriptors, listDialoguesInputSchema, listDialoguesOutputSchema,
  readDialogueInputSchema, readDialogueOutputSchema,
} from '../src/contracts/remote-schema.ts'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'
import { DshMemoryRemote } from '../src/runtime/remote.ts'
import { resolveMemoryPaths } from '../src/storage/space-fs.ts'
import { MemorySqliteStore } from '../src/storage/sqlite-store.ts'

function library(t: TestContext) {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-dialogues-'))
  const settings = normalizeMemorySettings({ dir: rootDir })
  const paths = resolveMemoryPaths(settings)
  const store = new MemorySqliteStore(paths.dbFile)
  const runtime = new MemoryRuntime({ getSettings: () => settings })
  const remote = new DshMemoryRemote(new Context(), { runtime })
  t.after(async () => {
    await runtime.dispose()
    store.close()
    rmSync(rootDir, { recursive: true, force: true })
  })
  return { remote, runtime, store, paths }
}

test('dialogue filters precede pagination; facets include the whole library and all model routes', async t => {
  const { store, runtime, remote } = library(t)
  const add = (id: string, updatedAt: number, model: string, body = 'needle', harness = 'dsh') => {
    store.upsertDialogue({ watermark: '1', doc: {
      sourceKey: `${harness}:${id}`, harness, sessionId: id, title: id, updatedAt,
      turns: [{ role: 'user', text: 'question' }, { role: 'assistant', text: body, model: { model } }],
      ...(id === 'partial' ? { lastModel: { model: 'bar', provider: 'local' } } : {}),
    } })
  }
  add('different-model', 9, 'foo-pro')
  add('different-harness', 8, 'foo', 'needle', 'codex')
  add('done', 7, 'foo')
  store.markReviewed(['dsh:done'])
  add('unmatched', 6, 'foo', 'unrelated')
  add('needle-title', 5, 'foo', 'unrelated')
  add('partial', 4, 'foo')
  store.markReviewed(['dsh:partial'], 10, [], 1)
  add('oldest', 1, 'another', 'needle', 'elsewhere')
  const filters = { harness: 'dsh', model: 'FOO', unreviewedOnly: true, limit: 1 }
  const first = listDialoguesOutputSchema.parse(await remote.listDialogues(filters))
  assert.equal(first.items[0]?.sessionId, 'unmatched')
  assert.equal(first.hasMore, true)
  assert.deepEqual(first.facets, { harnesses: ['codex', 'dsh', 'elsewhere'], models: ['another', 'bar', 'foo', 'foo-pro'] })
  const last = await remote.listDialogues({ ...filters, offset: 2 })
  assert.equal(last.items[0]?.sessionId, 'partial')
  assert.equal(last.hasMore, false)
  const query = { ...filters, query: 'needle' }
  const result = await remote.listDialogues(query)
  assert.equal(result.items[0]?.sessionId, 'needle-title')
  assert.equal(result.hasMore, true)
  const page = listDialoguesOutputSchema.parse(await remote.listDialogues({ ...query, offset: 1 }))
  assert.equal(page.hasMore, false)
  assert.equal(page.items[0]?.sessionId, 'partial')
  assert.equal(page.items[0]?.reviewedTurns, 1)
  assert.equal(page.items[0]?.matchedTurn, 1)
  assert.deepEqual(page.items[0]?.lastModel, { model: 'bar', provider: 'local' })
  assert.deepEqual(await remote.listDialogues({ ...query, offset: 2 }), { items: [], hasMore: false, facets: first.facets })
  assert.equal(runtime.listDialogues({ limit: 1 })[0]?.sessionId, 'different-model')
  assert.equal(store.searchDialogues('needle', { model: 'foo' })[0]?.sessionId, 'different-model') // substring outside UI
})

test('full 200-hit pages use lookahead, stable ties and live facets, without the old search cap', async t => {
  const { store, runtime, remote } = library(t)
  const row = (n: number) => ({ watermark: '1', doc: {
    sourceKey: `dsh:${n}`, sessionId: String(n), harness: 'dsh', updatedAt: 1, title: 'alpha',
    turns: [{ role: 'user' as const, text: 'beta' }],
  } })
  store.upsertDialogues(Array.from({ length: 201 }, (_, i) => row(i)))
  assert.equal(runtime.listDialogues({ limit: 500 }).length, 201)
  for (const query of ['', 'alpha beta']) {
    const first = await remote.listDialogues({ query, limit: 200 })
    const last = await remote.listDialogues({ query, limit: 200, offset: 200 })
    assert.equal(first.items.length, 200)
    assert.equal(first.hasMore, true)
    assert.equal(last.hasMore, false)
    assert.equal(last.items.length, 1)
    assert.equal(new Set([...first.items, ...last.items].map(x => x.sourceKey)).size, 201)
  }
  assert.deepEqual(store.dialogueFacets().models, [])
  const peer = new MemorySqliteStore(store.dbPath)
  try {
    peer.upsertDialogue({ ...row(202), doc: { ...row(202).doc, lastModel: { model: 'recent' } } })
    assert.deepEqual(store.dialogueFacets().models, ['recent'])
    store.deleteDialogue('dsh:202')
    assert.deepEqual(store.dialogueFacets().models, [])
  } finally { peer.close() }
})

test('readDialogue pages preserve turn provenance and links without exporting or changing reviews', async t => {
  const { paths, store, remote } = library(t)
  const sourceKey = 'dsh:main'
  const source = 'codex:quote'
  const model = { model: 'foo', provider: 'offline' }
  store.upsertDialogue({ watermark: '1', doc: {
    sourceKey: source, harness: 'codex', sessionId: 'quote', updatedAt: 1,
    turns: [{ role: 'assistant', text: 'quoted', model }],
  } })
  const quoted = { sourceKey: source, turn: 0, chars: 6, ratio: 0.5, lineRange: [1, 1] as const }
  store.upsertDialogue({ watermark: '1', doc: {
    sourceKey, harness: 'dsh', sessionId: 'main', updatedAt: 2, turns: [
      { role: 'user', text: 'look:\nquoted', quoted, origin: 'manual', adoption: 'tab-edited', timestamp: 1 },
      { role: 'assistant', text: 'response', model, timestamp: 2 },
      { role: 'supervisor', text: 'note' },
      { role: 'user', text: 'next', origin: 'automated' },
    ],
  } })
  store.markReviewed([sourceKey], 10, [], 1)
  const before = store.getDialogue(sourceKey)!
  const input = { sourceKey, limit: 2 }
  const raw = await remote.readDialogue(input)
  assert.ok(!('turns' in raw.dialogue) && !('filePath' in raw))
  const first = readDialogueOutputSchema.parse(raw)
  assert.equal(first.dialogue.turnCount, 4)
  assert.equal(first.dialogue.reviewedTurns, 1)
  assert.equal(first.hasMore, true)
  assert.equal(first.offset, 0)
  assert.deepEqual(first.turns[0]?.quoted, quoted)
  assert.deepEqual(first.related, [{ sourceKey: source, harness: 'codex', title: 'quoted', updatedAt: 1,
    direction: 'outgoing', kind: 'quote', hops: 1, chars: 6, fromTurn: 0, toTurn: 0, lastModel: model }])
  const next = readDialogueOutputSchema.parse(await remote.readDialogue({ ...input, offset: 2 }))
  assert.equal(next.offset, 2)
  assert.equal(next.hasMore, false)
  assert.deepEqual([...first.turns, ...next.turns], before.turns)
  assert.deepEqual(store.getDialogue(sourceKey), before)
  assert.equal((await remote.readDialogue({ ...input, sourceKey: source })).related[0]?.direction, 'incoming')
  await assert.rejects(remote.readDialogue({ ...input, sourceKey: 'main' }), /not found/)
  assert.equal(existsSync(paths.exportCacheDir), false)
  assert.equal(existsSync(paths.memoryFile), false)
})

test('browsing a missing dialogue database never initializes it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-empty-'))
  const dir = join(root, 'empty')
  const runtime = new MemoryRuntime({ getSettings: () => normalizeMemorySettings({ dir }) })
  t.after(async () => { await runtime.dispose(); rmSync(root, { recursive: true, force: true }) })
  const remote = new DshMemoryRemote(new Context(), { runtime })
  await assert.rejects(remote.readDialogue({ sourceKey: 'dsh:main' }), /not found/)
  assert.deepEqual(await remote.listDialogues({}), { items: [], facets: { harnesses: [], models: [] }, hasMore: false })
  assert.equal(existsSync(dir), false)
})

test('dialogue RPCs are registered and validate pagination before dispatch', () => {
  const methods = buildMemoryRemoteDescriptors().map(d => d.method)
  for (const name of ['listDialogues', 'readDialogue', 'exportDialogue']) assert.equal(methods.filter(m => m === name).length, 1)
  for (const schema of [listDialoguesInputSchema, readDialogueInputSchema]) {
    const input = schema === listDialoguesInputSchema ? {} : { sourceKey: 'dsh:source' }
    assert.ok(schema.safeParse(input).success)
    for (const invalid of [{ offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 201 }]) {
      assert.equal(schema.safeParse({ ...input, ...invalid }).success, false)
    }
  }
})

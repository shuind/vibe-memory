import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { buildMaintainerTools } from '../src/agent/maintainer-tools.ts'
import { prepareResearch } from '../src/agent/research.ts'
import { runCli } from '../src/cli/index.ts'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import type { DialogueTurn } from '../src/contracts/types.ts'
import { resolveSpacePaths } from '../src/storage/space-fs.ts'
import { MemorySqliteStore } from '../src/storage/sqlite-store.ts'

const key = 'dsh:example'
const turns: DialogueTurn[] = [
  { role: 'user', text: 'first' }, { role: 'assistant', text: 'reply' },
  { role: 'user', text: 'second' }, { role: 'supervisor', text: 'relay' },
]

function fixture(t: TestContext) {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-cursor-'))
  const settings = normalizeMemorySettings({ rootDir })
  const paths = resolveSpacePaths(settings, settings.spaces[0]!)
  const handles: Array<{ close(): void }> = []
  const open = (readOnly = false) => {
    const store = new MemorySqliteStore(paths.dbFile, { readOnly })
    handles.push(store)
    return store
  }
  t.after(() => {
    for (const handle of handles) handle.close()
    rmSync(rootDir, { recursive: true, force: true })
  })
  const store = open()
  let seq = 0
  const sync = (body: DialogueTurn[], sourceKey = key) => store.upsertDialogue({
    watermark: String(++seq), doc: { sourceKey, sessionId: sourceKey.slice(4), harness: 'dsh', updatedAt: seq, turns: body },
  })
  const get = () => store.getDialogue(key)!
  return { rootDir, settings, paths, store, sync, get, open }
}

test('research acknowledges only shown revisions, including late imports, exclusions and in-flight edits', t => {
  const { store, paths, sync, open } = fixture(t)
  const study = (exclude: string[] = []) => prepareResearch(paths, store, { manual: true, exclude })
  for (let i = 0; i < 14; i++) sync(turns, `dsh:${i}`)
  const batch = study(['dsh:0'])
  assert.match(batch.text, /"dsh:12"/)
  assert.doesNotMatch(batch.text, /"dsh:(0|13)"/)
  assert.equal(study(['dsh:0']).text, batch.text)
  sync([...turns, { role: 'user', text: 'changed while studying' }], 'dsh:2')
  batch.acknowledge()
  store.upsertDialogue({ watermark: 'old', doc: { harness: 'dsh', sourceKey: key, sessionId: 'example', updatedAt: 1, turns } })
  batch.acknowledge()
  prepareResearch(paths, store, { manual: true, topic: 'separate question' }).acknowledge()
  assert.deepEqual(open().pendingResearch().map(r => r.sourceKey), ['dsh:0', 'dsh:13', 'dsh:2', key])
  study().acknowledge()
  sync(turns, 'dsh:13') // watermark only
  assert.deepEqual(store.pendingResearch(), [])
  assert.equal(store.stats().unreviewedCount, 15)
  store.resetAllReviewed()
  assert.equal(store.pendingResearch().length, 12)
  sync(turns, 'dsh:live')
  assert.equal(store.pendingResearch()[0]?.sourceKey, 'dsh:live')
})

test('legacy research migration is once-only, even with a wall-clock cursor newer than all imports', t => {
  const { store, paths, sync, open } = fixture(t)
  sync(turns)
  store.setKv('supervisor_seen_at', String(Date.now()))
  store.setKv('min_writer_schema', '2')
  store.close()
  const db = new DatabaseSync(paths.dbFile)
  db.exec('DROP TABLE research_changes; ALTER TABLE supervisor_picks DROP COLUMN work_zstd')
  db.close()
  const migrated = open()
  const batch = prepareResearch(paths, migrated, { manual: true })
  assert.match(batch.text, /dsh:example/)
  batch.acknowledge()
  assert.deepEqual(open().pendingResearch(), [])
  migrated.markReviewed([key], 33, [2])
  assert.deepEqual(migrated.pendingPicks()[0]?.excerpts, { before: 'reply' })
})

test('selected assistant excerpts survive same-path rewrites and never cross the review limit', t => {
  const { store, sync } = fixture(t)
  const v1 = [...turns.slice(0, 3), { role: 'assistant' as const, text: 'revision' }]
  sync(v1)
  store.markReviewed([key], 30, [2])
  sync(v1.map(t => t.role === 'assistant' ? { ...t, text: 'rewritten' } : t))
  assert.deepEqual(store.pendingPicks()[0]?.excerpts, { before: 'reply', after: 'revision' })
  sync(v1, 'dsh:other')
  store.markReviewed(['dsh:other'], 31, [2], 3)
  assert.deepEqual(store.pendingPicks()[1]?.excerpts, { before: 'reply' })
})

test('legacy read-only lookups infer the cursor without DDL; migration backfills only full reviews once', t => {
  const { store, paths, sync, open } = fixture(t)
  sync(turns)
  sync(turns, 'dsh:pending')
  store.markReviewed([key], 42)
  store.close()
  const db = new DatabaseSync(paths.dbFile)
  try {
    db.exec('ALTER TABLE dialogues DROP COLUMN reviewed_turns')
    const reader = open(true)
    assert.equal(reader.getDialogue(key)?.reviewedTurns, 4)
    assert.equal(reader.listDialogues({ onlyUnreviewed: true })[0]?.reviewedTurns, 0)
    assert.equal(reader.resolveDialogue('example').status, 'found')
    assert.equal(reader.searchDialogues('second', { harness: 'dsh' })[1]?.reviewedTurns, 4)
    assert.equal(reader.searchDialogues('', { deepRecallCwd: '' })[0]?.reviewedTurns, 0)
    assert.ok(!db.prepare('PRAGMA table_info(dialogues)').all().some(r => r.name === 'reviewed_turns'))
    const writer = open()
    assert.equal(writer.getDialogue(key)?.reviewedAt, 42)
    assert.equal(writer.getDialogue(key)?.reviewedTurns, 4)
    writer.markReviewed(['dsh:pending'], 43, [], 2)
    assert.equal(reader.getDialogue('dsh:pending')?.reviewedTurns, 2)
    assert.equal(open().getDialogue('dsh:pending')?.reviewedTurns, 2)
  } finally { db.close() }
})

test('sync keeps the reviewed prefix on append, truncation and rewrite; rebuild clears partial reviews and baselines', t => {
  const { store, get, sync } = fixture(t)
  sync(turns.slice(0, 3))
  store.markReviewed([key], 20, [2])
  assert.equal(sync(turns.slice(0, 3).map(turn => ({ ...turn, timestamp: 100 }))).changed, false)
  assert.equal(get().watermark, '2')
  assert.equal(get().reviewedAt, 20)
  assert.equal(get().updatedAt, 1)
  sync(turns)
  assert.equal(store.listDialogues({ onlyUnreviewed: true })[0]?.reviewedTurns, 3)
  assert.equal(get().reviewedAt, null)
  assert.equal(store.pendingPicks().length, 1)
  sync(turns.slice(0, 3))
  assert.equal(store.stats().unreviewedCount, 0)
  sync([turns[0]!, turns[1]!, { ...turns[2]!, adoption: 'tab' }])
  assert.equal(get().reviewedTurns, 2)
  assert.deepEqual(store.pendingPicks(), [])
  sync([turns[0]!, { role: 'assistant', text: 'edited reply' }])
  assert.equal(get().reviewedTurns, 1)
  assert.equal(store.resetAllReviewed().dialoguesReset, 1)
  assert.equal(get().reviewedTurns, 0)
  assert.equal(store.pendingPicksCount(), 0)
})

test('another writer extending the dialogue cannot be acknowledged by a stale throughTurns', t => {
  const { store, sync, get, open } = fixture(t)
  sync(turns.slice(0, 2))
  const reviewer = open()
  const read = reviewer.getDialogue(key)!
  sync(turns)
  reviewer.markReviewed([key], 30, [1], read.turnCount)
  assert.equal(get().reviewedTurns, 2)
  assert.equal(store.stats().unreviewedCount, 1)
  for (const invalid of [-1, 1.5, 5, NaN]) assert.throws(() => store.markReviewed([key], 31, [], invalid), /throughTurns/)
  assert.throws(() => reviewer.markReviewed([key], 31, [2], 2), /throughTurns/)
  assert.throws(() => store.markReviewed([key, 'other'], 31, [], 2), /throughTurns/)
  assert.equal(store.pendingPicks().length, 1)
  store.markReviewed([key], 32)
  reviewer.markReviewed([key], 33, [], 2)
  assert.equal(get().reviewedTurns, 4)
  assert.equal(get().reviewedAt, 32)
})

test('maintainer tools enforce role restrictions, dynamic wake ceilings and atomic picks', async t => {
  const { store, paths, sync, get } = fixture(t)
  sync(turns)
  sync(turns, 'dsh:other')
  let activeLimits: ReadonlyMap<string, number> | undefined = new Map([[key, 2]])
  const toolsFor = (role: 'memory' | 'supervisor') => buildMaintainerTools({
    role, paths, store, getTokenLimit: () => 300, getReviewLimits: () => activeLimits,
  })
  const memoryTools = toolsFor('memory')
  const supervisorTools = toolsFor('supervisor')
  assert.deepEqual(memoryTools.map(d => d.name), ['memory_write_brief', 'memory_dialogues', 'memory_sources'])
  assert.deepEqual(supervisorTools.map(d => d.name), ['memory_write_brief', 'memory_dialogues'])
  const memoryBrief = memoryTools.find(d => d.name === 'memory_write_brief')!
  const supervisorBrief = supervisorTools.find(d => d.name === 'memory_write_brief')!
  await assert.rejects(memoryBrief.execute({ target: 'supervisor', content: 'x' }, {} as never), /SUPERVISOR\.md/)
  await assert.rejects(supervisorBrief.execute({ target: 'memory', content: 'x' }, {} as never), /MEMORY\.md/)
  const memory = memoryTools.find(d => d.name === 'memory_dialogues')!
  const supervisor = supervisorTools.find(d => d.name === 'memory_dialogues')!
  const mark = { action: 'mark_reviewed', sourceKey: key }
  const exec = (args: Record<string, unknown>) => memory.execute(args, {} as never) as Promise<{ text: string }>
  await assert.rejects(supervisor.execute(mark, {} as never), /已阅/)
  assert.match((await exec({ action: 'read', sourceKey: key })).text, /throughTurns: 2/)
  await assert.rejects(exec({ ...mark, throughTurns: 3 }), /throughTurns/)
  await assert.rejects(exec({ ...mark, pickUsers: [1, 2] }), /throughTurns/)
  await assert.rejects(exec({ ...mark, sourceKeys: [key, 'dsh:other'] }), /本轮/)
  assert.equal(get().reviewedTurns, 0)
  assert.deepEqual(store.pendingPicks(), [])
  await exec({ ...mark, throughTurns: 1, pickUsers: [1] })
  assert.equal(get().reviewedTurns, 1)
  const next = (await exec({ action: 'read', sourceKey: key })).text
  assert.doesNotMatch(next, /【用户 · 1】/)
  assert.match(next, /【助手 · 1】/)
  assert.match((await exec({ action: 'read', sourceKey: key, offset: 0 })).text, /【用户 · 1】/)
  await exec(mark)
  assert.equal(get().reviewedTurns, 2)
  assert.equal(get().reviewedAt, null)
  assert.equal(store.pendingPicks()[0]?.offset, 0)
  assert.equal(store.pendingPicksCount(), 1)
  // Once the wake finishes, face-to-face turns in the same persistent session can review remaining turns freely.
  activeLimits = undefined
  await exec({ ...mark, throughTurns: 4 })
  assert.equal(get().reviewedTurns, 4)
})

test('CLI pagination stops before an incomplete turn; bad --through-turns never means mark all', async t => {
  const { rootDir, settings, sync, get } = fixture(t)
  sync([turns[0]!, { role: 'assistant', text: 'x'.repeat(600) }, turns[2]!])
  const config = join(rootDir, 'config.json')
  writeFileSync(config, JSON.stringify(settings))
  const old = process.env.VIBE_MEMORY_CONFIG
  process.env.VIBE_MEMORY_CONFIG = config
  t.after(() => { if (old === undefined) delete process.env.VIBE_MEMORY_CONFIG; else process.env.VIBE_MEMORY_CONFIG = old })
  let output = ''
  t.mock.method(process.stdout, 'write', (s: string) => { output += s; return true })
  const cli = async (...args: string[]) => { output = ''; await runCli(['dialogues', ...args]); return output }
  assert.match(await cli('read', key, '--max-chars', '500'), /throughTurns: 1[\s\S]*offset=1 to continue/)
  for (const invalid of ['', 'bad']) await assert.rejects(cli('mark-reviewed', key, '--through-turns', invalid), /through-turns/)
  assert.equal(get().reviewedTurns, 0)
  await cli('mark-reviewed', key, '--through-turns', '1', '--pick-users', '1')
  assert.match(await cli('list', '--unreviewed'), /reviewedTurns=1, new offset=1/)
  assert.equal(JSON.parse(await cli('list', '--json')).items[0].reviewedTurns, 1)
  assert.match(await cli('read', key, '--offset', '1', '--max-chars', '500'), /throughTurns: 1[\s\S]*retry offset=1/)
  assert.match(await cli('read', key, '--offset', '1'), /reviewedTurns: 1[\s\S]*throughTurns: 3[\s\S]*【用户 · 2】/)
})

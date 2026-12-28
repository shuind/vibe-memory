import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import {
  formatDialogueModel,
  formatDialogueRead,
  formatLocalStamp,
  formatRecentDialoguesWindow,
  MemorySqliteStore,
  normalizeDialogueModel,
  SUPERVISOR_HARNESS,
} from '../src/storage/sqlite-store.ts'

function makeStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-model-store-'))
  const dbPath = join(dir, 'state.sqlite')
  const store = new MemorySqliteStore(dbPath)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, dbPath, store }
}

test('legacy read-only database without models_json or source_skips works safely and migrates cleanly on write', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-legacy-models-'))
  const dbPath = join(dir, 'legacy.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE dialogues (
      source_key TEXT PRIMARY KEY,
      harness TEXT NOT NULL,
      session_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '',
      raw_path TEXT NOT NULL DEFAULT '',
      started_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      turn_count INTEGER NOT NULL DEFAULT 0,
      raw_chars INTEGER NOT NULL DEFAULT 0,
      compressed_bytes INTEGER NOT NULL DEFAULT 0,
      watermark TEXT NOT NULL DEFAULT '',
      ingested_at INTEGER NOT NULL,
      reviewed_at INTEGER,
      turns_zstd BLOB NOT NULL
    );
  `)
  const turns = [{ role: 'user', text: '旧库提问' }, { role: 'assistant', text: '旧库回答' }]
  const blob = Buffer.from(zstdCompressSync(Buffer.from(JSON.stringify(turns), 'utf8')))
  raw.prepare(`
    INSERT INTO dialogues VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('dsh:legacy-1', 'dsh', 'legacy-1', '旧库提问', '/work/app', '', 1000, 2000, 2, 9, blob.byteLength, 'dsh2:1', 2000, 2500, blob)
  raw.close()

  const ro = new MemorySqliteStore(dbPath, { readOnly: true })
  try {
    assert.equal(ro.listDialogues().length, 1)
    assert.equal(ro.listDialogues({ model: 'gpt' }).length, 0)
    assert.equal(ro.searchDialogues('旧库', { deepRecallCwd: '/work/app' }).length, 1)
    assert.equal(ro.searchDialogues('', { model: 'gpt', latest: true }).length, 0)
    assert.equal(ro.listRecentWindow({ cwdFilter: '/work/app' }).length, 1)
    assert.deepEqual(ro.sourceWatermarks('dsh'), { 'dsh:legacy-1': 'dsh2:1' })
  } finally {
    ro.close()
  }

  const rw = new MemorySqliteStore(dbPath)
  try {
    const before = rw.getDialogue('dsh:legacy-1')!
    assert.equal(before.reviewedAt, 2500)
    assert.equal(before.reviewedTurns, 2)
    assert.equal(before.lastModel, undefined)
  } finally {
    rw.close()
  }
})

test('model metadata deduplicates, matches model+provider on the same route, and preserves reviews and updatedAt on backfill', t => {
  const { store } = makeStore(t)
  const key = 'dsh:multi-route'
  const t0 = new Date(2026, 11, 20, 9, 30).getTime()
  const baseTurns = [
    { role: 'user' as const, text: '先聊聊架构' },
    { role: 'assistant' as const, text: '第一段答复' },
    { role: 'user' as const, text: '再切个模型复核' },
    { role: 'assistant' as const, text: '第二段答复' },
  ]
  const first = store.upsertDialogue({
    watermark: 'dsh2:1',
    doc: { sourceKey: key, harness: 'dsh', sessionId: 'multi-route', title: '架构讨论', cwd: '/work/a', startedAt: t0, updatedAt: t0, turns: baseTurns },
  })
  assert.equal(first.changed, true)
  store.markReviewed([key], t0 + 5000, [1])
  assert.equal(store.pendingPicksCount(), 1)

  // Same watermark fast-skips even if models are provided.
  assert.equal(store.upsertDialogue({
    watermark: 'dsh2:1',
    doc: {
      sourceKey: key, harness: 'dsh', sessionId: 'multi-route', title: '架构讨论', cwd: '/work/a',
      startedAt: t0, updatedAt: t0 + 99_000,
      lastModel: { model: 'gpt-6.3-astra', provider: 'openai-codex' },
      turns: baseTurns,
    },
  }).changed, false)

  // New watermark with same pure dialogue text + new model routes backfills metadata without shifting updatedAt or losing reviews/picks.
  const backfilled = store.upsertDialogue({
    watermark: 'dsh3:1',
    doc: {
      sourceKey: key, harness: 'dsh', sessionId: 'multi-route', title: '架构讨论', cwd: '/work/a',
      startedAt: t0, updatedAt: t0 + 999_000,
      models: [{ model: 'GPT-6.3-Astra', provider: 'openai-codex' }, { model: 'gpt-6.3-astra', provider: 'openai-codex' }],
      lastModel: { model: 'claude-opus-5', provider: 'anthropic' },
      turns: [
        baseTurns[0]!,
        { ...baseTurns[1]!, model: { model: 'gpt-6.3-astra', provider: 'openai-codex' } },
        baseTurns[2]!,
        { ...baseTurns[3]!, model: { model: 'claude-opus-5', provider: 'anthropic' } },
      ],
    },
  })
  assert.equal(backfilled.changed, true)

  const dlg = store.getDialogue(key)!
  assert.equal(dlg.updatedAt, t0)
  assert.equal(dlg.reviewedAt, t0 + 5000)
  assert.equal(dlg.reviewedTurns, 4)
  assert.equal(store.pendingPicksCount(), 1)
  assert.deepEqual(dlg.lastModel, { model: 'claude-opus-5', provider: 'anthropic' })
  assert.equal(dlg.models?.length, 2)

  // Time-only drift with identical metadata and text updates watermark with changed:false.
  const drift = store.upsertDialogue({
    watermark: 'dsh3:2',
    doc: {
      sourceKey: key, harness: 'dsh', sessionId: 'multi-route', title: '架构讨论', cwd: '/work/a',
      startedAt: t0, updatedAt: t0 + 1_234_000,
      models: dlg.models!,
      lastModel: dlg.lastModel!,
      turns: dlg.turns,
    },
  })
  assert.equal(drift.changed, false)
  assert.equal(store.getWatermark(key), 'dsh3:2')

  // Combined model+provider filter must match on the SAME route, not across two different routes.
  assert.deepEqual(store.listDialogues({ model: 'gpt', provider: 'codex' }).map(d => d.sourceKey), [key])
  assert.deepEqual(store.listDialogues({ model: 'claude', provider: 'ANTHROPIC' }).map(d => d.sourceKey), [key])
  assert.deepEqual(store.listDialogues({ model: 'gpt', provider: 'anthropic' }), [])
  assert.deepEqual(store.listDialogues({ model: 'claude', provider: 'openai' }), [])

  // Metadata keyword search matches route values, never internal JSON field names.
  assert.deepEqual(store.searchDialogues('openai-codex').map(h => h.sourceKey), [key])
  assert.deepEqual(store.searchDialogues('claude-opus-5', { deepRecallCwd: '/other' }).map(h => h.sourceKey), [key])
  assert.deepEqual(store.searchDialogues('lastModel'), [])
  assert.deepEqual(store.searchDialogues('provider'), [])

  // Rendering includes model and local stamp.
  const rendered = formatDialogueRead(dlg, { maxChars: 4000 })
  assert.match(rendered, /lastModel: anthropic\/claude-opus-5/)
  assert.match(rendered, /models: openai-codex\/GPT-6\.3-Astra, anthropic\/claude-opus-5/)
  assert.match(rendered, /【助手 · 1】 openai-codex\/gpt-6\.3-astra/)
  assert.match(rendered, /【助手 · 2】 anthropic\/claude-opus-5/)
  const windowText = formatRecentDialoguesWindow(store.listRecentWindow({ cwdFilter: '/work/a' }))
  assert.ok(windowText.includes(formatDialogueModel(dlg.lastModel)))
  assert.ok(windowText.includes(formatLocalStamp(t0)))
  assert.deepEqual(normalizeDialogueModel({ model: '  gpt-5  ', provider: ' openai ' }), { model: 'gpt-5', provider: 'openai' })
  assert.equal(normalizeDialogueModel({ model: '   ' }), undefined)
})

test('filters, exclusions, latest ordering, and supervisor isolation work across list/search/recent', t => {
  const { store } = makeStore(t)
  const base = new Date(2026, 11, 28, 10, 0).getTime()
  const add = (harness: string, sessionId: string, updatedAt: number, cwd: string, model: string, text: string) =>
    store.upsertDialogue({
      watermark: 'w1',
      doc: {
        sourceKey: `${harness}:${sessionId}`, harness, sessionId, cwd, updatedAt,
        turns: [{ role: 'user', text }, { role: 'assistant', text: `reply: ${text}`, model: { model, provider: 'openai-codex' } }],
      },
    })

  add('dsh', 'alpha-1111', base, '/ws/local', 'gpt-6.3-astra', '本地旧会话')
  add('codex', 'alpha-2222', base + 10_000, '/ws/other', 'gpt-6.3-astra', '跨目录新会话')
  add('antigravity', 'beta-3333', base + 20_000, '/ws/local', 'gemini-4-neon', '最新 Gemini 会话')
  store.saveSupervisorState('alpha-1111', { enabled: true, auto: false, web: false, note: '' }, { kind: 'user', text: '私聊纠偏', at: base + 30_000 }, '/ws/local')

  // Empty-query search with latest:true ignores cwd preference and excludes dsh-supervisor.
  const latestAll = store.searchDialogues('', { latest: true, deepRecallCwd: '/ws/local', limit: 5 })
  assert.deepEqual(latestAll.map(h => h.sourceKey), ['antigravity:beta-3333', 'codex:alpha-2222', 'dsh:alpha-1111'])
  assert.ok(latestAll.every(h => h.harness !== SUPERVISOR_HARNESS))

  // Without latest:true, ordinary listDialogues keeps dsh-supervisor visible and empty search prefers cwd.
  assert.ok(store.listDialogues().some(d => d.harness === SUPERVISOR_HARNESS))
  const cwdPreferred = store.searchDialogues('', { deepRecallCwd: '/ws/local', limit: 4 })
  assert.equal(cwdPreferred[0]!.cwd, '/ws/local')

  // since (inclusive) and until (exclusive) boundaries.
  assert.deepEqual(
    store.listDialogues({ since: base, until: base + 10_000 }).map(d => d.sourceKey),
    ['dsh:alpha-1111'],
  )

  // Exclusions: exact sourceKey, exact sessionId (excludes both main + supervisor), unique prefix, and ignores ambiguous prefix.
  assert.deepEqual(
    store.listDialogues({ excludeSourceKeys: ['alpha-1111'] }).map(d => d.sourceKey),
    ['antigravity:beta-3333', 'codex:alpha-2222'],
  )
  assert.deepEqual(
    store.searchDialogues('', { latest: true, model: 'gpt', excludeSourceKeys: ['codex:alpha-2'] }).map(h => h.sourceKey),
    ['dsh:alpha-1111'],
  )
  // Ambiguous prefix 'alpha-' matches both alpha-1111 and alpha-2222, so neither is silently excluded.
  assert.equal(store.searchDialogues('', { latest: true, model: 'gpt', excludeSourceKeys: ['alpha-'] }).length, 2)
})

test('sourceWatermarks and saveSourceSkips handle >500 records, scoping, and dialogue precedence', t => {
  const { store } = makeStore(t)
  const batch = Array.from({ length: 520 }, (_, i) => ({
    watermark: `w:${i}`,
    doc: {
      sourceKey: `antigravity:s-${i}`, harness: 'antigravity', sessionId: `s-${i}`,
      updatedAt: 1000 + i, turns: [{ role: 'user' as const, text: `msg ${i}` }],
    },
  }))
  assert.equal(store.upsertDialogues(batch), 520)
  store.saveSourceSkips('antigravity', [
    { sourceKey: 'antigravity:sub-1', watermark: 'skip:1' },
    // Must never overwrite an existing dialogue row.
    { sourceKey: 'antigravity:s-0', watermark: 'bad-skip' },
  ])
  store.saveSourceSkips('codex', [{ sourceKey: 'codex:sub-2', watermark: 'skip:2' }])

  const agMarks = store.sourceWatermarks('antigravity')
  assert.equal(Object.keys(agMarks).length, 521)
  assert.equal(agMarks['antigravity:s-0'], 'w:0')
  assert.equal(agMarks['antigravity:sub-1'], 'skip:1')
  assert.equal(agMarks['codex:sub-2'], undefined)

  // Later ingesting a previously skipped key clears its skip entry.
  store.upsertDialogue({
    watermark: 'real:1',
    doc: { sourceKey: 'antigravity:sub-1', harness: 'antigravity', sessionId: 'sub-1', updatedAt: 9999, turns: [{ role: 'user', text: 'now real' }] },
  })
  assert.equal(store.sourceWatermarks('antigravity')['antigravity:sub-1'], 'real:1')
})

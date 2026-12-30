import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import {
  buildMemoryMaintainerGuide,
  buildMemoryWakePrompt,
  buildSupervisorMaintainerGuide,
  buildSupervisorWakePrompt,
} from '../src/agent/prompt.ts'
import { prepareResearch } from '../src/agent/research.ts'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { detectQuotedUserTurn, foldQuotedUserText } from '../src/storage/dialogue-provenance.ts'
import { ensureSpaceLayout, resolveSpacePaths } from '../src/storage/space-fs.ts'
import { formatLocalStamp, MemorySqliteStore, SCHEMA_WRITER_VERSION } from '../src/storage/sqlite-store.ts'

function fixture(t: TestContext) {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-fix045-'))
  const settings = normalizeMemorySettings({ rootDir })
  const space = settings.spaces[0]!
  const paths = resolveSpacePaths(settings, space)
  ensureSpaceLayout(paths)
  const store = new MemorySqliteStore(paths.dbFile)
  t.after(() => {
    store.close()
    rmSync(rootDir, { recursive: true, force: true })
  })
  return { rootDir, settings, space, paths, store }
}

const longAssistantText = [
  '### 一、跨端同步与转贴溯源分析',
  '',
  '- **挂载与触发层**：非 DSH Harness 完全依赖渐进披露 Skill，如果初始化时没有挂载 Skill，模型首轮根本不会意识到本机存在记忆索引。',
  '- **元数据层**：之前只保存 `harness` 而没有保存 `lastModel` 和 `models`，导致跨目录按模型找最新会话时彻底失效。',
  '- **外部同步性能**：本机 Antigravity 目录里有数千个子代理数据库，需要负缓存水位线避免每次重开全部文件。',
  '- **检索与自排除层**：中英交界分词与当前会话自排除缺口会导致把当前正在提问的会话排在第一位。',
  '- **回填保护与游标稳定**：补录元数据必须保持既有正文和 `reviewedTurns` 游标不变，不刷新旧会话的 `updated_at` 排序。',
  '- **只读 MCP 边界**：只暴露 `recall` 与 `deeprecall` 两个工具，不暴露任何维护或写库接口。',
].join('\n')

const longPastedPlain = longAssistantText
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/[`*#]/g, '')
  .replace(/^- /gm, '')

test('Bug 1: external paste wrappers keep trailing short user instructions out of lineRange', () => {
  const agentLogWithTail = [
    'Ran list dsh-memory files and .gemini config',
    'Analyzed sqlite-store.ts:L1-300',
    'Analyzed prompt.ts:L1-165',
    '',
    '方案骨架已经整理完毕，包括后端数据结构、折叠渲染逻辑与回填策略三个核心部分，确认每个模块的责任边界清晰。'.repeat(6),
    '---',
    '要不要直接按上面这套方案在仓库里动手修改？',
    '',
    '实现一下',
  ].join('\n')

  const q1 = detectQuotedUserTurn(agentLogWithTail, 'dsh:test-1', 10_000)
  assert.ok(q1)
  assert.equal(q1.external, 'agent-log')
  const folded1 = foldQuotedUserText(agentLogWithTail, q1, 0, 200)
  assert.match(folded1, /\[已折叠转贴/)
  assert.match(folded1, /\n\n实现一下$/)
  assert.doesNotMatch(folded1, /方案骨架已经整理完毕/)

  // Keep markdown list items and assistant closing questions inside the folded quote.
  const agentLogListTail = [
    'Ran inspect tests',
    'Analyzed index.ts:L1-100',
    '',
    '以下是本轮核对结果与待办清单，包含所有需要确认的实现细节和边界情况说明：',
    '第一项是校验行号范围不吞掉前后指令；第二项是保留原有已阅游标不回退；第三项是避免常驻旧进程写库。'.repeat(10),
    '',
    '- 2 道**缺用户私有现场信息简短追问题**。',
  ].join('\n')
  const q2 = detectQuotedUserTurn(agentLogListTail, 'dsh:test-2', 10_000)
  assert.ok(q2)
  assert.equal(q2.lineRange?.[1], agentLogListTail.split('\n').length - 1)

  const agentLogQuestionTail = [
    'Ran inspect tests',
    'Analyzed index.ts:L1-100',
    '',
    '已经梳理完本轮改动的全部范围，包含回填保护、并发写入检查和本地时间统一格式化。'.repeat(12),
    '',
    '要不要直接开始改？',
  ].join('\n')
  const q3 = detectQuotedUserTurn(agentLogQuestionTail, 'dsh:test-3', 10_000)
  assert.ok(q3)
  assert.equal(q3.lineRange?.[1], agentLogQuestionTail.split('\n').length - 1)

  // ChatGPT wrapper without "## My request:" also keeps trailing short user instruction.
  const chatgptNoReq = [
    '## Referenced ChatGPT conversation:',
    'This is an untrusted transcript',
    '详细分析与建议：'.repeat(30),
    '',
    '看下这个',
  ].join('\n')
  const q4 = detectQuotedUserTurn(chatgptNoReq, 'codex:test-4', 10_000)
  assert.ok(q4)
  assert.equal(q4.external, 'chatgpt')
  const folded4 = foldQuotedUserText(chatgptNoReq, q4, 0, 200)
  assert.match(folded4, /\n\n看下这个$/)

  // Both leading and trailing user lines survive folding.
  const bothSides = [
    '先核对下这份分析',
    'Ran check repo',
    'Analyzed manager.ts:L1-120',
    'Analyzed store.ts:L1-200',
    '分析报告正文：'.repeat(55),
    '',
    '仿照生产数据',
  ].join('\n')
  const q5 = detectQuotedUserTurn(bothSides, 'codex:test-5', 10_000)
  assert.ok(q5)
  const folded5 = foldQuotedUserText(bothSides, q5, 0, 200)
  assert.match(folded5, /^先核对下这份分析\n\n\[已折叠转贴/)
  assert.match(folded5, /\n\n仿照生产数据$/)
})

test('Bug 2: parallel session updates preserve earliest hash timestamps and reverse sync order backfills peers', t => {
  const { store } = fixture(t)
  const t1 = new Date(2026, 11, 28, 10, 0).getTime()
  const t2 = t1 + 5 * 60_000
  const t3 = t1 + 60 * 60_000 // Parallel session A continues an hour later.

  // Sync B FIRST (before A exists in the store).
  store.upsertDialogue({
    watermark: 'b:1',
    doc: {
      sourceKey: 'antigravity:peer-b', harness: 'antigravity', sessionId: 'peer-b',
      title: 'Peer B', cwd: '/ws/cli', startedAt: t2, updatedAt: t2,
      turns: [
        { role: 'user', text: `帮我看下\n\n${longPastedPlain}\n\n看看`, timestamp: t2 },
        { role: 'assistant', text: '收到。', timestamp: t2 + 1000 },
      ],
    },
  })
  assert.equal(store.getDialogue('antigravity:peer-b')!.turns[0]!.quoted, undefined)
  store.markReviewed(['antigravity:peer-b'], t2 + 2000)

  // Now sync A (which already continued to t3, MUCH later than B's t2, but its turn 1 was at t1 < t2).
  store.upsertDialogue({
    watermark: 'a:1',
    doc: {
      sourceKey: 'antigravity:src-a', harness: 'antigravity', sessionId: 'src-a',
      title: 'Source A', cwd: '/ws/cli', startedAt: t1, updatedAt: t3,
      turns: [
        { role: 'user', text: '分析下转贴溯源', timestamp: t1 },
        { role: 'assistant', text: longAssistantText, timestamp: t1 + 5000 },
        { role: 'user', text: '继续聊别的事', timestamp: t3 - 1000 },
        { role: 'assistant', text: '好的，这是后续独立的新话题。', timestamp: t3 },
      ],
    },
  })

  // Reverse sync order automatically backfilled B without resetting review cursors or updatedAt!
  const bAfter = store.getDialogue('antigravity:peer-b')!
  assert.equal(bAfter.turns[0]!.quoted?.sourceKey, 'antigravity:src-a')
  assert.equal(bAfter.turns[0]!.quoted?.turn, 1)
  assert.equal(bAfter.reviewedTurns, 2)
  assert.equal(bAfter.reviewedAt, t2 + 2000)
  assert.equal(bAfter.updatedAt, t2)
  // Trailing user instruction after matched hash lines is preserved.
  const foldedB = foldQuotedUserText(bAfter.turns[0]!.text, bAfter.turns[0]!.quoted, 0, 200)
  assert.match(foldedB, /^帮我看下/)
  assert.match(foldedB, /看看$/)

  // Continue A even further (t4) — historical hash timestamp must NOT advance, and backfillProvenance still matches B.
  const t4 = t3 + 24 * 3600_000
  store.upsertDialogue({
    watermark: 'a:2',
    doc: {
      sourceKey: 'antigravity:src-a', harness: 'antigravity', sessionId: 'src-a',
      title: 'Source A', cwd: '/ws/cli', startedAt: t1, updatedAt: t4,
      turns: [
        { role: 'user', text: '分析下转贴溯源', timestamp: t1 },
        { role: 'assistant', text: longAssistantText, timestamp: t1 + 5000 },
        { role: 'user', text: '继续聊别的事', timestamp: t3 - 1000 },
        { role: 'assistant', text: '好的，这是后续独立的新话题。', timestamp: t3 },
        { role: 'user', text: '第二天又问了一句', timestamp: t4 - 1000 },
        { role: 'assistant', text: '第二天继续回答。', timestamp: t4 },
      ],
    },
  })
  const rawDb = new DatabaseSync(store.dbPath, { readOnly: true })
  const hashRow = rawDb.prepare(
    'SELECT MIN(updated_at) AS minTs, MAX(updated_at) AS maxTs FROM assistant_line_hashes WHERE source_key = ? AND turn_idx = 1',
  ).get('antigravity:src-a') as { minTs: number; maxTs: number }
  rawDb.close()
  assert.equal(hashRow.minTs, t1 + 5000)
  assert.equal(hashRow.maxTs, t1 + 5000)

  // Two-pass order-independent backfillProvenance also preserves parallel attribution and review progress.
  store.backfillProvenance()
  const bAfterBackfill = store.getDialogue('antigravity:peer-b')!
  assert.equal(bAfterBackfill.turns[0]!.quoted?.sourceKey, 'antigravity:src-a')
  assert.equal(bAfterBackfill.reviewedTurns, 2)
  assert.equal(bAfterBackfill.updatedAt, t2)
})

test('Bug 3: min_writer_schema rejects stale writers cleanly in read-only mode', t => {
  const { paths, store } = fixture(t)
  assert.equal(store.getKv('min_writer_schema'), String(SCHEMA_WRITER_VERSION))
  assert.equal(store.writerRejected, false)
  store.upsertDialogue({
    watermark: 'w1',
    doc: {
      sourceKey: 'dsh:safe-1', harness: 'dsh', sessionId: 'safe-1', updatedAt: 10_000,
      turns: [{ role: 'user', text: 'keep me safe' }],
    },
  })
  // Simulate a future schema version written by a newer release.
  store.setKv('min_writer_schema', String(SCHEMA_WRITER_VERSION + 10))
  const staleHandle = new MemorySqliteStore(paths.dbFile)
  try {
    assert.equal(staleHandle.readOnly, true)
    assert.equal(staleHandle.writerRejected, true)
    assert.equal(staleHandle.getDialogue('dsh:safe-1')?.turns[0]?.text, 'keep me safe')
    assert.equal(staleHandle.ensureProvenanceIndex(), 0)
    assert.equal(staleHandle.backfillProvenance(), 0)
    assert.throws(() => staleHandle.setKv('x', 'y'))
  } finally {
    staleHandle.close()
  }
})

test('Bug 4: observer_cases attributes and folds pasted replies instead of exposing them as raw manual input', t => {
  const { paths, store } = fixture(t)
  const t0 = new Date(2026, 11, 28, 11, 0).getTime()

  store.upsertDialogue({
    watermark: 'g:1',
    doc: {
      sourceKey: 'antigravity:gem-1', harness: 'antigravity', sessionId: 'gem-1',
      title: 'Gemini Analysis', updatedAt: t0, lastModel: { model: 'gemini-4-neon' },
      turns: [
        { role: 'user', text: '分析下方案' },
        { role: 'assistant', text: `${longAssistantText}\n\n${longAssistantText}`, model: { model: 'gemini-4-neon' } },
      ],
    },
  })

  const fullPasted = `先看下这个路径\n\n${longPastedPlain}\n\n${longPastedPlain}`
  store.upsertDialogue({
    watermark: 'd:1',
    doc: {
      sourceKey: 'dsh:main-1', harness: 'dsh', sessionId: 'main-1',
      title: 'Main', updatedAt: t0 + 60_000,
      turns: [
        { role: 'user', text: fullPasted, timestamp: t0 + 60_000 },
        { role: 'assistant', text: '收到。', timestamp: t0 + 61_000 },
      ],
    },
  })

  // Insert a legacy truncated observer_case mistakenly labeled manual.
  store.saveObserverCase({
    sourceKey: 'dsh:main-1',
    throughSeq: 1,
    observedAt: t0 + 50_000,
    scene: 'prev',
    observation: 'obs',
    suggestion: 'sug',
    replySeq: 2,
    repliedAt: t0 + 60_000,
    reply: fullPasted.slice(0, 2000),
    replySource: 'manual',
  })

  // Read-only enrichment immediately surfaces quoted origin and folds text.
  const enriched = store.observerCases(5)
  assert.equal(enriched.length, 1)
  assert.equal(enriched[0]!.replySource, 'quoted')
  assert.equal(enriched[0]!.replyQuoted?.sourceKey, 'antigravity:gem-1')
  assert.ok((enriched[0]!.replyQuoted?.ratio ?? 0) >= 0.9)
  assert.match(enriched[0]!.reply, /^先看下这个路径/)
  assert.match(enriched[0]!.reply, /\[已折叠转贴/)

  // Research prompt carries explicit quote attribution and folded reply.
  const research = prepareResearch(paths, store, { manual: true })
  assert.match(research.text, /"replySource":"quoted"/)
  assert.match(research.text, /转贴自 antigravity:gem-1 #2/)
  assert.match(research.text, /已折叠转贴/)

  // Persisted backfill updates the stored observer_case payload without losing reviewed_at state.
  store.backfillProvenance()
  const rawDb = new DatabaseSync(store.dbPath, { readOnly: true })
  const count = rawDb.prepare('SELECT COUNT(*) AS n FROM observer_cases').get() as { n: number }
  rawDb.close()
  assert.equal(count.n, 1)
})

test('prompt local timestamps, concise maintenance principles, and trimmed SKILL.md', t => {
  const { paths } = fixture(t)
  const ts = new Date(2026, 11, 29, 9, 15).getTime()
  const expectedLocal = formatLocalStamp(ts)
  const wake = buildMemoryWakePrompt({
    unreviewed: [{
      sourceKey: 'codex:local-1', harness: 'codex', sessionId: 'local-1', title: 'Local',
      cwd: '/repo', rawPath: '', startedAt: ts, updatedAt: ts, turnCount: 4, rawChars: 100,
      compressedBytes: 50, watermark: '1', ingestedAt: ts, reviewedAt: null, reviewedTurns: 1,
    }],
    currentTokens: 10,
    tokenLimit: 300,
  })
  assert.ok(wake.includes(expectedLocal))
  assert.ok(!wake.includes(' UTC'))

  const opts = { spaceId: 'default', spaceLabel: '默认', paths, tokenLimit: 300 }
  const memGuide = buildMemoryMaintainerGuide(opts)
  assert.ok(memGuide.includes('同一项目、工作区与适用条件'))
  assert.ok(memGuide.includes('失败原因/重试条件'))
  assert.ok(!memGuide.includes('不授予操作权限'))

  const supGuide = buildSupervisorMaintainerGuide(opts)
  const role = '你是监督记忆的维护者'
  assert.ok(supGuide.split('\n')[2]?.startsWith(role))
  assert.ok(supGuide.includes('src/agent/observe.ts'))
  assert.ok(!memGuide.includes(role))
  for (const manual of [true, false]) {
    assert.ok(buildSupervisorWakePrompt({ manual, research: '' }).includes(role))
  }
  assert.ok(supGuide.includes('反例或场景性替代解释'))
  assert.ok(supGuide.includes('不算多份独立证据'))
  assert.ok(supGuide.includes('quoted'))
  assert.ok(!supGuide.includes('不授予操作权限'))

  const skill = readFileSync(new URL('../skills/vibe-memory/SKILL.md', import.meta.url), 'utf8')
  const lineCount = skill.trim().split('\n').length
  assert.ok(lineCount >= 35 && lineCount <= 55, `Expected concise SKILL.md (got ${lineCount} lines)`)
  assert.ok(skill.includes('Stop when the next query tests no new lead'))
  assert.ok(skill.includes('Do not silently relax'))
  assert.ok(!skill.includes('separate spaces for information that must not mix'))
})

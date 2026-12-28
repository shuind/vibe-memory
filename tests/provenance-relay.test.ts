import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { buildSessionHeader, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { observe } from '../src/agent/observe.ts'
import { buildMaintainerGuides } from '../src/agent/prompt.ts'
import { serveMcp } from '../src/cli/mcp.ts'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { executeLocalDeepRecall, formatLocalDeepRecall } from '../src/storage/deep-recall.ts'
import { cleanDialogueTitle } from '../src/storage/dialogue-provenance.ts'
import { ensureSpaceLayout, resolveSpacePaths } from '../src/storage/space-fs.ts'
import { MemorySqliteStore } from '../src/storage/sqlite-store.ts'
import { runRegisteredSourceScript } from '../src/sync/script-runner.ts'

function fixture(t: TestContext) {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-prov-'))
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

const longAssistantMarkdown = [
  '### 一、刚才我的实际查询路径与跨端检索根因分析',
  '',
  '- **挂载与触发层**：非 DSH Harness 完全依赖渐进披露 Skill，如果 `vibe-memory init` 没有把 Skill 挂载到全局目录，模型首轮根本不会意识到本机存在跨端记忆索引。',
  '- **元数据层**：[sqlite-store.ts](file:///c:/repo/sqlite-store.ts) 之前只保存 `harness` 而没有保存 `lastModel` 和 `models`，导致用户在跨目录场景里按模型找最新会话时彻底失效。',
  '- **外部同步性能悬崖**：本机 Antigravity 目录里有六千多个委托子代理数据库，由于没有负缓存水位线，每次同步都要重新打开全部数据库，导致耗时直接逼近三秒超时强杀线。',
  '- **检索与自排除层**：中英连写分词断层会把「gpt最新对话」当作一个整体词元，且 CLI 缺少当前会话自排除机制，结果经常把当前正在提问的这条会话自己排在第一位。',
  '- **统一时间与跨目录可见性**：`recall` 显示本地时间而 `deeprecall` 显示 UTC 时间，且同工作区滑窗看不到八分钟前在相邻目录刚结束的主对话，应当支持跨目录直读最新结果。',
  '- **增量流式批提交与超时恢复**：外部脚本输出应当按 NDJSON 逐行解析并分批落盘，遇到超时或中止信号只提交已完整接收的行，不丢弃前面的有效同步进度，也不接收残缺尾行。',
  '- **只读 MCP 接入方案**：为支持 MCP 的外部客户端提供本地 stdio 只读服务，仅暴露 `recall` 与 `deeprecall` 两个工具，不暴露任何维护、删除或重建命令，保证边界清晰可控。',
  '- **回填保护与游标稳定**：补录模型和标题元数据时必须保持既有正文和 `reviewedTurns` 游标完全不变，不刷新旧会话的 `updated_at` 排序，避免已经读过的历史对话重新浮到列表顶部。',
].join('\n')

const longPastedPlainText = longAssistantMarkdown
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/[`*#]/g, '')
  .replace(/^- /gm, '')

test('cross-harness markdown-stripped quote attribution, folding, offset expand, and pick guard', t => {
  const { space, paths, store } = fixture(t)
  const t0 = new Date(2026, 11, 28, 11, 0).getTime()

  // Older Antigravity assistant response
  store.upsertDialogue({
    watermark: 'ag:1',
    doc: {
      sourceKey: 'antigravity:ov-1111', harness: 'antigravity', sessionId: 'ov-1111',
      title: 'GPT Latest Conversation Overview', cwd: '/ws/cli', updatedAt: t0,
      lastModel: { model: 'gemini-4-carbon' },
      turns: [
        { role: 'user', text: '分析下跨端检索怎么改' },
        { role: 'assistant', text: longAssistantMarkdown, model: { model: 'gemini-4-carbon' } },
      ],
    },
  })

  // Newer DSH session where user writes a short prompt + pasted trace + stripped plain-text output (1200+ chars)
  const repeatedPlain = `${longPastedPlainText}\n\n${longPastedPlainText}`
  const pastedUserTurn = [
    '先按下面这份分析核对下方案',
    'Ran check vibe-memory CLI and paths',
    'Analyzed sqlite-store.ts:L1-160',
    '',
    repeatedPlain,
  ].join('\n')
  const purePasteTurn = repeatedPlain

  store.upsertDialogue({
    watermark: 'dsh:1',
    doc: {
      sourceKey: 'dsh:gpt-2222', harness: 'dsh', sessionId: 'gpt-2222',
      title: 'Analyzed sqlite-store.ts:L1-160', cwd: '/ws/astra', updatedAt: t0 + 60_000,
      lastModel: { provider: 'openai-codex', model: 'gpt-6.3-astra' },
      turns: [
        { role: 'user', text: pastedUserTurn },
        { role: 'assistant', text: '已核对并准备落地。', model: { provider: 'openai-codex', model: 'gpt-6.3-astra' } },
        { role: 'user', text: purePasteTurn },
        { role: 'assistant', text: '收到。', model: { provider: 'openai-codex', model: 'gpt-6.3-astra' } },
        { role: 'user', text: '这是一段很长但完全是真人自己写的中文需求描述，没有任何外部模型包裹头，也不和库里任何助手回复重合。'.repeat(6) },
        { role: 'assistant', text: '明白。', model: { provider: 'openai-codex', model: 'gpt-6.3-astra' } },
      ],
    },
  })

  const dlg = store.getDialogue('dsh:gpt-2222')!
  // Polluted DSH title is cleaned to the user's real lead line.
  assert.equal(dlg.title, '先按下面这份分析核对下方案')
  assert.equal(dlg.turns[0]!.quoted?.sourceKey, 'antigravity:ov-1111')
  assert.equal(dlg.turns[0]!.quoted?.turn, 1)
  assert.ok((dlg.turns[0]!.quoted?.chars ?? 0) >= 1200)
  // Turn 0 user prompt line is NOT swallowed into lineRange.
  assert.equal(dlg.turns[0]!.quoted?.lineRange?.[0], 1)
  // Pure paste turn has ratio >= 0.75 -> blocked from --pick-users.
  assert.ok((dlg.turns[2]!.quoted?.ratio ?? 0) >= 0.9)
  // Genuine long Chinese prompt is NOT falsely marked quoted.
  assert.equal(dlg.turns[4]!.quoted, undefined)

  // markReviewed --pick-users rejects pure-quoted user #2, allows genuine user #3.
  assert.throws(() => store.markReviewed(['dsh:gpt-2222'], t0 + 90_000, [2]), /主体为转贴内容/)
  assert.equal(store.markReviewed(['dsh:gpt-2222'], t0 + 90_000, [3]), 1)

  // DeepRecall tail view folds the long pasted block while keeping user's own prompt line visible.
  const tailRead = executeLocalDeepRecall({
    spaceId: space.id, spaceLabel: space.label, paths, store, sourceKey: 'dsh:gpt-2222', tail: 6,
  })
  const tailText = formatLocalDeepRecall(tailRead, { surface: 'tool' })
  assert.match(tailText, /先按下面这份分析核对下方案/)
  assert.match(tailText, /已折叠转贴.*来源 antigravity:ov-1111 #2；传 offset=0 展开全文/)
  assert.doesNotMatch(tailText, /只读 MCP 接入方案/)

  // Explicit offset expands full verbatim text without shifting offsets.
  const expanded = executeLocalDeepRecall({
    spaceId: space.id, spaceLabel: space.label, paths, store, sourceKey: 'dsh:gpt-2222', offset: 0,
  })
  const expandedText = formatLocalDeepRecall(expanded, { surface: 'tool' })
  assert.match(expandedText, /只读 MCP 接入方案/)
  assert.doesNotMatch(expandedText, /已折叠转贴/)
})

test('2-hop relay links via extractor references and chronological backfill preserve reviews', async t => {
  const { rootDir, space, paths, store } = fixture(t)
  const t0 = new Date(2026, 11, 28, 11, 0).getTime()

  // Seed overview and GPT sessions first, then ingest Antigravity continuation via script-runner with explicit reference.
  store.upsertDialogue({
    watermark: 'ag:1',
    doc: {
      sourceKey: 'antigravity:ov-1111', harness: 'antigravity', sessionId: 'ov-1111',
      title: 'GPT Latest Conversation Overview', cwd: '/ws/cli', updatedAt: t0,
      lastModel: { model: 'gemini-4-carbon' },
      turns: [
        { role: 'user', text: '看下gpt最新对话' },
        { role: 'assistant', text: longAssistantMarkdown, model: { model: 'gemini-4-carbon' } },
      ],
    },
  })
  store.upsertDialogue({
    watermark: 'dsh:1',
    doc: {
      sourceKey: 'dsh:gpt-2222', harness: 'dsh', sessionId: 'gpt-2222',
      title: 'Analyzed prompt.ts:L1-160', cwd: '/ws/astra', updatedAt: t0 + 60_000,
      lastModel: { provider: 'openai-codex', model: 'gpt-6.3-astra' },
      turns: [
        { role: 'user', text: `按这份改\n\n${longPastedPlainText}` },
        { role: 'assistant', text: '额度用完了，停在隔离回填前。', model: { provider: 'openai-codex', model: 'gpt-6.3-astra' } },
      ],
    },
  })
  store.markReviewed(['dsh:gpt-2222'], t0 + 70_000)

  const scriptPath = join(rootDir, 'ag-ref.mjs')
  writeFileSync(scriptPath, [
    `console.log(JSON.stringify({`,
    `  sessionId: 'cont-3333', watermark: '4:1:1', title: 'Continuing GPT Code Modifications',`,
    `  cwd: '/ws/cli', updatedAt: ${t0 + 180_000}, lastModel: { model: 'gemini-4-neon' },`,
    `  references: [{ sourceKey: 'antigravity:ov-1111', title: 'GPT Latest Conversation Overview', turn: 0 }],`,
    `  turns: [{ role: 'user', text: '@[conversation:"GPT Latest Conversation Overview"] 接续gpt改完' }, { role: 'assistant', text: '已接续改完。', model: { model: 'gemini-4-neon' } }]`,
    `}))`,
  ].join('\n'))
  const source = store.registerSource({ name: 'antigravity', scriptPath })
  const runRes = await runRegisteredSourceScript(source, rootDir, store)
  assert.equal(runRes.ingested, 1)

  // Reading GPT session surfaces BOTH direct quote link AND 2-hop newer Gemini continuation!
  const readGpt = executeLocalDeepRecall({
    spaceId: space.id, spaceLabel: space.label, paths, store, sourceKey: 'dsh:gpt-2222', tail: 4,
  })
  const textGpt = formatLocalDeepRecall(readGpt, { surface: 'tool' })
  assert.match(textGpt, /related:/)
  assert.match(textGpt, /后续（经 antigravity:ov-1111）: antigravity:cont-3333.*gemini-4-neon.*Continuing GPT Code Modifications/)
  assert.match(textGpt, /转贴自（第 #1 轮）: antigravity:ov-1111.*GPT Latest Conversation Overview/)

  // Running backfillProvenance preserves reviewedAt/reviewedTurns AND extractor reference links!
  store.backfillProvenance()
  const afterGpt = store.getDialogue('dsh:gpt-2222')!
  assert.equal(afterGpt.reviewedAt, t0 + 70_000)
  assert.equal(afterGpt.reviewedTurns, 2)
  assert.equal(afterGpt.updatedAt, t0 + 60_000)
  assert.ok(store.relatedDialogues('dsh:gpt-2222').some(l => l.sourceKey === 'antigravity:cont-3333'))
})

test('stale memory hit warns about unread newer workspace sessions and model filter hides library index', t => {
  const { rootDir, space, paths, store } = fixture(t)
  const projDir = join(rootDir, 'proj-vm')
  mkdirSync(projDir, { recursive: true })
  const noteFile = join(paths.memoryDir, '项目', 'vibe-memory.md')
  mkdirSync(join(paths.memoryDir, '项目'), { recursive: true })
  writeFileSync(noteFile, [
    '---',
    `workspaces: ["${projDir.replace(/\\/g, '/')}"]`,
    '---',
    '# Vibe Memory',
    '',
    '## MCP',
    '当前版本 v0.3.6，无需独立 MCP 进程。',
  ].join('\n'))
  const twoDaysAgo = new Date(2026, 11, 26, 10, 0)
  utimesSync(noteFile, twoDaysAgo, twoDaysAgo)

  const newer = new Date(2026, 11, 28, 12, 0).getTime()
  store.upsertDialogue({
    watermark: 'w1',
    doc: {
      sourceKey: 'dsh:s1', harness: 'dsh', sessionId: 's1', cwd: projDir, updatedAt: newer,
      lastModel: { provider: 'openai-codex', model: 'gpt-6.3-astra' },
      turns: [{ role: 'user', text: '今天加了独立只读 MCP' }, { role: 'assistant', text: '已加上 vibe-memory mcp。', model: { provider: 'openai-codex', model: 'gpt-6.3-astra' } }],
    },
  })
  store.upsertDialogue({
    watermark: 'w2',
    doc: {
      sourceKey: 'antigravity:s2', harness: 'antigravity', sessionId: 's2', cwd: projDir, updatedAt: newer + 1000,
      lastModel: { model: 'gemini-4-neon' },
      turns: [{ role: 'user', text: '核实 MCP 配置' }, { role: 'assistant', text: '已验证。', model: { model: 'gemini-4-neon' } }],
    },
  })
  // Already reviewed session in same workspace should NOT inflate unread warning.
  store.upsertDialogue({
    watermark: 'w3',
    doc: {
      sourceKey: 'dsh:s3', harness: 'dsh', sessionId: 's3', cwd: projDir, updatedAt: newer + 2000,
      turns: [{ role: 'user', text: '已阅会话' }],
    },
  })
  store.markReviewed(['dsh:s3'], newer + 3000)

  // Unfiltered search shows stale memory hit with exact 2 unread newer workspace sessions warning.
  const searchAll = executeLocalDeepRecall({
    spaceId: space.id, spaceLabel: space.label, paths, store, cwd: projDir, query: 'MCP',
  })
  assert.equal(searchAll.libraryHits[0]?.staleUnreadCount, 2)
  const searchAllText = formatLocalDeepRecall(searchAll, { cwd: projDir, surface: 'tool' })
  assert.match(searchAllText, /updated 2026-12-26 · 2 unread newer workspace sessions — verify against dialogues/)

  // Model-filtered browse and search suppress model-agnostic library/ output completely.
  const modelBrowse = formatLocalDeepRecall(executeLocalDeepRecall({
    spaceId: space.id, spaceLabel: space.label, paths, store, cwd: projDir, model: 'gpt',
  }), { cwd: projDir, surface: 'tool' })
  assert.doesNotMatch(modelBrowse, /Memory Index|Current Project in memory\/|memory\/:/)
  assert.match(modelBrowse, /dsh:s1/)

  const modelSearch = formatLocalDeepRecall(executeLocalDeepRecall({
    spaceId: space.id, spaceLabel: space.label, paths, store, cwd: projDir, query: 'MCP', model: 'gpt',
  }), { cwd: projDir, surface: 'tool' })
  assert.doesNotMatch(modelSearch, /Memory & Archive Matches|memory\/:/)
  assert.match(modelSearch, /dsh:s1/)
})

test('title cleanup, external paste wrappers, MCP shared-process warning, and observer turnOrigins', async t => {
  const { paths, store } = fixture(t)

  // Clean titles strip mentions, paths, trace logs, and ChatGPT wrappers, while preserving clean native titles.
  assert.equal(cleanDialogueTitle('GPT Latest Conversation Overview', [{ role: 'user', text: '看下gpt' }]), 'GPT Latest Conversation Overview')
  assert.equal(
    cleanDialogueTitle(undefined, [{ role: 'user', text: '@[conversation:"Codex App"] "C:\\Users\\dev\\Desktop\\a.md" 第一章节奏太满' }]),
    '第一章节奏太满',
  )
  assert.equal(
    cleanDialogueTitle('## Referenced ChatGPT conversation: This is an untrusted', [{
      role: 'user',
      text: '## Referenced ChatGPT conversation:\nThis is an untrusted transcript\n\n请按这个思路改下架构',
    }]),
    '请按这个思路改下架构',
  )

  // External ChatGPT wrapper is attributed without in-DB match.
  store.upsertDialogue({
    watermark: 'c1',
    doc: {
      sourceKey: 'codex:ext-1', harness: 'codex', sessionId: 'ext-1', updatedAt: Date.now(),
      turns: [{
        role: 'user',
        text: `帮我看下\n\n## Referenced ChatGPT conversation:\nThis is an untrusted transcript\n${'模型分析内容。'.repeat(40)}`,
      }],
    },
  })
  assert.equal(store.getDialogue('codex:ext-1')!.turns[0]!.quoted?.external, 'chatgpt')

  // MCP tool schema warns callers to pass excludeSession on shared processes.
  const payloads = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n',
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n',
  ]
  const out = new PassThrough()
  let raw = ''
  out.on('data', chunk => { raw += chunk.toString() })
  await serveMcp('0.4.3', async () => 'ok', Readable.from(payloads), out)
  const listResp = JSON.parse(raw.trim().split('\n')[1]!)
  const deepTool = listResp.result.tools.find((x: any) => x.name === 'deeprecall')
  assert.match(deepTool.inputSchema.properties.excludeSession.description, /shared across conversations/i)

  // Supervisor observe() surfaces quoted turn origins in private suffix.
  let seenPrompt = ''
  const header = buildSessionHeader(SessionId('obs-test'))
  const events: SessionEvent[] = [
    {
      seq: 1, time: 1000, type: 'user/message',
      data: { role: 'user', content: `帮看\n\n## Referenced ChatGPT conversation:\n${'外部模型观点。'.repeat(40)}` },
    } as unknown as SessionEvent,
    { seq: 2, time: 2000, type: 'assistant/message', data: { message: { content: '好的' } } } as unknown as SessionEvent,
  ]
  await observe({
    paths, header, events, adoptions: new Map(),
    annotateQuotes: (turns, key, at) => store.annotateTurnQuotes(turns, key, at),
    state: { auto: false, sent: 0, quotaPause: false, history: [], replying: false },
    pendingChat: [], situation: {}, note: '', feedback: '', web: false,
    generate: async prompt => {
      seenPrompt = prompt
      return JSON.stringify({ observation: 'ok', note: '', suggestion: null, action: { kind: 'none' } })
    },
  })
  assert.match(seenPrompt, /turnOrigins/)
  assert.match(seenPrompt, /转贴 ChatGPT 对话/)
  assert.match(seenPrompt, /对外交付件/)
  const guides = buildMaintainerGuides({ spaceId: 'default', spaceLabel: '默认', paths, tokenLimit: 300 })
  assert.match(guides.memory, /对外交付件/)
  assert.match(guides.supervisor, /对外交付件/)
})

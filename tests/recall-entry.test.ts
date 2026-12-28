import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { resolveSpacePaths } from '../src/storage/space-fs.ts'
import { MemorySqliteStore, formatLocalStamp } from '../src/storage/sqlite-store.ts'
import { timeBoundary, tokenizeQuery } from '../src/storage/recall-query.ts'
import { runCli } from '../src/cli/index.ts'
import { serveMcp } from '../src/cli/mcp.ts'
import { buildForegroundMemoryTools } from '../src/runtime/foreground-tools.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'

const today = new Date(2026, 11, 28, 11, 5).getTime()
function fixture(t: TestContext) {
  const rootDir = mkdtempSync(join(tmpdir(), 'vibe-entry-'))
  const settings = normalizeMemorySettings({ rootDir })
  const paths = resolveSpacePaths(settings, settings.spaces[0]!)
  const config = join(rootDir, 'config.json')
  writeFileSync(config, JSON.stringify(settings))
  const env = { VIBE_MEMORY_CONFIG: config, CODEX_THREAD_ID: 'self', DSH_SESSION_ID: 'parent', DSH_HOME: rootDir }
  for (const [k, v] of Object.entries(env)) {
    const old = process.env[k]
    process.env[k] = v
    t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old })
  }
  const store = new MemorySqliteStore(paths.dbFile)
  t.after(() => { store.close(); rmSync(rootDir, { recursive: true, force: true }) })
  const add = (harness: string, sessionId: string, model: string, provider: string, seconds: number, text: string) =>
    store.upsertDialogue({ watermark: 'ok', doc: { harness, sessionId, sourceKey: `${harness}:${sessionId}`,
      cwd: join(rootDir, harness === 'dsh' ? 'astra' : 'cli'), updatedAt: today + 1000 * seconds,
      turns: [{ role: 'user', text: '检查入口' }, { role: 'assistant', text, model: { provider, model } }] } })
  add('codex', 'older', 'gpt-5', 'openai', -86400, '旧的内容')
  add('dsh', 'target', 'gpt-6.3-astra', 'openai-codex', 0, '跨端原件')
  add('codex', 'self', 'gpt-6.3-astra', 'openai-codex', 20, '当前问题')
  add('dsh', 'parent', 'gpt-6.3-astra', 'openai-codex', 30, '代发回声')
  add('antigravity', 'other', 'gemini-4', 'google', 40, '讨论 gpt最新对话')
  let output = ''
  t.mock.method(process.stdout, 'write', (s: string) => { output += s; return true })
  const cli = async (...args: string[]) => { output = ''; await runCli([...args, '--cwd', join(rootDir, 'cli')]); return output }
  return { settings, store, rootDir, cli }
}

test('CLI discovers the latest GPT session across directories; no content or current-session false positives', async t => {
  const { cli } = fixture(t)
  for (const args of [['--latest', '--model', 'GPT'], ['看下gpt最新对话'], ['--harness', 'dsh', '--latest', '--provider', 'openai']]) {
    const text = await cli('deeprecall', ...args, '--no-sync', '--tail', '1')
    assert.match(text, /sourceKey: dsh:target/)
    assert.match(text, /openai-codex[/]gpt-6[.]3-astra/)
    assert.match(text, /跨端原件/)
    assert.doesNotMatch(text, /当前问题|讨论 gpt|【用户/)
    assert.ok(text.includes(formatLocalStamp(today)))
  }
  const list = JSON.parse(await cli('dialogues', 'list', '--model', 'gpt', '--since', '2026-12-28', '--until', '2026-12-29', '--json'))
  assert.deepEqual(list.items.map((x: any) => x.sourceKey), ['dsh:target'])
  const hits = JSON.parse(await cli('dialogues', 'search', '检查入口', '--provider', 'codex', '--json'))
  assert.deepEqual(hits.hits.map((x: any) => x.sourceKey), ['dsh:target'])
  assert.match(await cli('deeprecall', '--no-sync', '--latest', '--model', 'gpt', '--exclude-session', 'dsh:target'), /codex:older/)
  assert.match(await cli('deeprecall', '--no-sync', '--source-key', 'codex:self'), /当前问题/)
  assert.match(await cli('deeprecall', '--model', 'nonexistent', '--latest', '--no-sync'), /No matching/)
  assert.match(await cli('deeprecall', '--no-sync', '--model', 'gpt'), /dsh · gpt-6[.]3-astra/)
  const recent = JSON.parse(await cli('recall', '--json', '--all-recent', '--no-sync', '--model', 'gpt'))
  assert.deepEqual(recent.recentDialogues.map((x: any) => x.sourceKey), ['dsh:target','codex:older'])
})

test('unknown flags and invalid filters fail visibly; Chinese boundaries preserve versioned model IDs', async t => {
  const { cli } = fixture(t)
  await assert.rejects(cli('deeprecall', '--modle', 'gpt'), /Unknown option/)
  await assert.rejects(cli('deeprecall', '--model'), /Missing value/)
  await assert.rejects(cli('deeprecall', '--no-sync', '--since', 'wrong'), /Invalid time/)
  await assert.rejects(cli('deeprecall', '--no-sync', '--latest', '--source-key', 'codex:self'), /latest/)
  assert.throws(() => timeBoundary('2026-02-30'))
  assert.equal(timeBoundary('2026-12-28'), new Date(2026, 11, 28).getTime())
  assert.deepEqual(tokenizeQuery('检查GPT-6.3-astra最新对话').terms, ['检查','gpt-6.3-astra','最新对话'])
  assert.equal(tokenizeQuery('最新对话').pairs.length, 3)
})

test('foreground tool excludes observer parent without losing explicit audit access', async t => {
  const { settings, rootDir } = fixture(t)
  const runtime = new MemoryRuntime({ getSettings: () => settings })
  try {
    const [recall, deep] = buildForegroundMemoryTools(runtime) as any[]
    const exec = { agent: { id: 'vibe-observer-child', session: { header: { cwd: join(rootDir, 'astra'), parentSession: 'parent' } } } }
    const recent = await recall.execute({}, exec)
    assert.deepEqual(recent.recentDialogues.map((x: any) => x.sourceKey), ['dsh:target'])
    const res = await deep.execute({ latest: true, model: 'GPT', harness: 'dsh', since: '2026-12-28' }, exec)
    assert.match(res.text, /sourceKey: dsh:target/)
    assert.match((await deep.execute({ sourceKey: 'dsh:parent' }, exec)).text, /代发回声/)
  } finally { await runtime.dispose() }
})

test('MCP negotiates versions and exposes only validated read-only calls', async () => {
  const payloads = [
    ['initialize', { protocolVersion: '2025-06-18' }], ['notifications/initialized', {}], ['tools/list', {}],
    ['tools/call', { name: 'deeprecall', arguments: { latest: true, model: 'gpt', tail: 4, excludeSession: 'x' } }],
    ['tools/call', { name: 'recall', arguments: { allRecent: true } }],
    ['tools/call', { name: 'rebuild' }], ['tools/call', { name: 'recall', arguments: { file: 'x' } }],
    ['tools/call', { name: 'deeprecall', arguments: { latest: 'yes' } }],
  ].map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', method, params, ...(id === 1 ? {} : { id }) }) + '\n')
  const stream = new PassThrough(); let output = ''
  stream.on('data', buf => { output += buf.toString() })
  const calls: unknown[] = []
  await serveMcp('test', async (name, flags) => { calls.push([name, Object.fromEntries(flags)]); return 'ok' }, Readable.from(payloads), stream)
  const replies = output.trim().split('\n').map(x => JSON.parse(x))
  assert.equal(replies.length, 7)
  assert.equal(replies[0].result.protocolVersion, '2025-06-18')
  assert.deepEqual(replies[1].result.tools.map((x: any) => x.name), ['recall', 'deeprecall'])
  assert.deepEqual(calls, [['deeprecall', { latest: true, model: 'gpt', tail: '4', 'exclude-session': 'x' }], ['recall', { 'all-recent': true }]])
  assert.equal(replies[4].error.code, -32602)
  assert.ok(replies[5].result.isError && replies[6].result.isError)
})

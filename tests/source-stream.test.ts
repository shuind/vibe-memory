import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { formatDialogueSlice, MemorySqliteStore, type UpsertDialogueInput } from '../src/storage/sqlite-store.ts'
import { runRegisteredSourceScript } from '../src/sync/script-runner.ts'
import { syncSpaceDialogues } from '../src/sync/sync-service.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-source-stream-'))
  const store = new MemorySqliteStore(join(dir, 'test.sqlite'))
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const scriptPath = join(dir, 'source.mjs')
  const source = store.registerSource({ name: 'alpha', scriptPath })
  function script(lines: string[]) {
    writeFileSync(scriptPath, [
      `import { readFileSync, writeFileSync } from 'node:fs'`,
      `const wmFile = process.env.DSH_MEMORY_WATERMARKS_FILE`,
      `const wm = JSON.parse(readFileSync(wmFile, 'utf8'))`,
      `const doc = (id, text = 'hello') => ({sessionId: String(id), watermark: 'w' + id, updatedAt: 42, turns: [{role:'user', text}]})`,
      `const emit = value => console.log(JSON.stringify(value))`,
      ...lines,
    ].join('\n'))
  }
  const run = (options?: Parameters<typeof runRegisteredSourceScript>[3]) => runRegisteredSourceScript(source, dir, store, options)
  return { dir, store, source, script, run }
}

test('external provenance survives normalization, search and review without upgrading unknown input to human evidence', async t => {
  const { store, script, run } = fixture(t)
  const turns = [
    { role: 'supervisor', text: '代替用户发送' },
    { role: 'assistant', text: '原样输出', origin: 'manual', adoption: 'tab' },
    { role: 'user', text: '从建议采纳', adoption: 'tab-edited' },
    { role: 'user', text: '机器输入', origin: 'automated' },
    { role: 'user', text: '未标来源' },
    { role: 'user', text: '不认识的来源', origin: 'pretend' },
    { role: 'user', text: '外部粘贴', quoted: { external: 'example', chars: 4, ratio: 1 } },
    { role: 'user', text: '人写的', origin: 'manual' },
  ]
  script([`emit({...doc(1),turns:${JSON.stringify(turns)}})`])
  assert.equal((await run()).ingested, 1)
  const rows = store.getDialogue('alpha:1')!.turns
  assert.equal(rows[1]!.adoption, undefined)
  assert.equal(rows[6]!.quoted?.external, 'example')
  assert.match(formatDialogueSlice(rows).text, /【监督者代发】[\s\S]+Tab 修改后发送[\s\S]+自动化输入[\s\S]+来源未核实/)
  assert.match(store.searchDialogues('机器输入')[0]!.snippet, /自动化输入/)
  for (let n = 1; n <= 5; n++) assert.throws(() => store.markReviewed(['alpha:1'], 30, [n]))
  store.markReviewed(['alpha:1'], 31, [6])
  assert.equal(store.pendingPicks()[0]?.offset, 7)
})

test('watermarks cover more than 500 documents plus explicit skips and stay scoped to one source', async t => {
  const { store, run, script } = fixture(t)
  store.saveSourceSkips('beta', [{ sourceKey: 'beta:other', watermark: 'other' }])
  script([
    `if (Object.keys(wm).length) throw new Error('foreign watermark')`,
    `for (let i = 0; i < 505; i++) emit(doc(i))`,
    `emit({sessionId: 'empty', watermark: 'v1', skip: true})`,
  ])
  assert.deepEqual(await run(), { source: 'alpha', ingested: 505, skipped: 1 })
  assert.equal(store.getDialogue('alpha:empty'), undefined)
  script([
    `if (Object.keys(wm).length !== 506 || wm['alpha:empty'] !== 'v1') throw new Error('missing skips')`,
    `for (let i = 0; i < 505; i++) if (wm['alpha:' + i] !== 'w' + i) throw new Error('missing document')`,
    `emit(doc('empty'))`,
    `emit(doc(0))`,
    `emit({sessionId: 'empty', watermark: 'stale', skip: true})`,
  ])
  assert.deepEqual(await run(), { source: 'alpha', ingested: 1, skipped: 2 })
  assert.equal(store.sourceWatermarks('alpha')['alpha:empty'], 'wempty')
})

test('JSON arrays retain aliases without allowing cross-source writes or implicit skip checkpoints', async t => {
  const { store, run, script } = fixture(t)
  store.upsertDialogue({ watermark: 'keep', doc: { harness: 'beta', sessionId: 'old', sourceKey: 'taken',
    updatedAt: 1, turns: [{ role: 'user', text: 'unchanged' }] } })
  script([
    String.raw`process.stdout.write('\uFEFF \n' + JSON.stringify([`,
    `  {...doc(1), sourceKey: 'alpha:alias', lastModel: 'm1'}, {...doc(2), sourceKey: 'bare'},`,
    `  {...doc(3), sourceKey: 'taken'}, {...doc(4), sourceKey: 'dsh:fake'}, {...doc(5), sourceKey: 'beta:fake'},`,
    `  {sessionId:'fake', sourceKey:'beta:fake', skip:true, watermark:'bad'},`,
    `  {sessionId:'fake', sourceKey:'alpha:alias', skip:true, watermark:'bad'},`,
    `  {sessionId:'missing', skip:true}, {sessionId:'blank', watermark:'bad', turns: []}, null,`,
    `  {sessionId:'ok', skip:true, watermark:'yes'},`,
    `], null, 2))`,
  ])
  assert.deepEqual(await run(), { source: 'alpha', ingested: 2, skipped: 9 })
  assert.deepEqual(store.getDialogue('alpha:alias')?.lastModel, { model: 'm1' })
  assert.deepEqual({ ...store.sourceWatermarks('alpha') }, { 'alpha:alias': 'w1', bare: 'w2', 'alpha:ok': 'yes' })
  assert.deepEqual({ ...store.sourceWatermarks('beta') }, { taken: 'keep' })
  assert.equal(store.getDialogue('dsh:fake'), undefined)
})

test('malformed NDJSON does not hide later records or leak text; UTF-8, CRLF and clean EOF survive', async t => {
  const { store, run, script } = fixture(t)
  script([
    String.raw`process.stdout.write(JSON.stringify(doc('large', '甲'.repeat(80000))) + '\r\n')`,
    `console.log('{private-payload')`,
    `process.stdout.write(JSON.stringify({...doc(2), models: [' A ', {model:'B',provider:'p'}, null],`,
    `  lastModel: {model:' C ', provider:' q ', ignored:true}, turns: [`,
    `    {role:'assistant', text:'one', model:'A'}, {role:'tool', text:'omit'},`,
    `    {role:'assistant', text:'two', model:{model:'B',provider:'p',ignored:true}}]}))`,
  ])
  const result = await run()
  assert.equal(result.ingested, 2)
  assert.equal(result.skipped, 1)
  assert.match(result.error!, /line 2/)
  assert.doesNotMatch(result.error!, /private-payload/)
  assert.equal(store.listSources()[0]?.lastError, result.error)
  assert.ok((store.listSources()[0]?.lastDurationMs ?? -1) >= 0)
  assert.equal(store.getDialogue('alpha:large')?.turns[0]?.text, '甲'.repeat(80000))
  const doc = store.getDialogue('alpha:2')!
  assert.deepEqual(doc.lastModel, { model: 'C', provider: 'q' })
  assert.deepEqual(doc.models, [{ model: 'A' }, { model: 'B', provider: 'p' }, doc.lastModel])
  assert.deepEqual(doc.turns.map(turn => turn.model), doc.models!.slice(0, 2))
})

test('timeout checkpoints a short batch but not even a parseable final fragment', async t => {
  const { dir, store, run, script } = fixture(t)
  script([
    `writeFileSync('wm-path', wmFile)`,
    `emit(doc('done'))`,
    `emit({sessionId:'empty', watermark:'skip', skip:true})`,
    `process.stdout.write(JSON.stringify(doc('partial')))`,
    `setInterval(() => {}, 10000)`,
  ])
  const result = await run({ timeoutMs: 1200 })
  assert.match(result.error!, /timed out/)
  assert.equal(result.ingested, 1)
  assert.equal(result.skipped, 1)
  assert.deepEqual({ ...store.sourceWatermarks('alpha') }, { 'alpha:done': 'wdone', 'alpha:empty': 'skip' })
  assert.equal(existsSync(readFileSync(join(dir, 'wm-path'), 'utf8')), false)
})

test('stream commits in batches before exit; abort stops the producer and pre-abort does not launch it', async t => {
  const { store, run, script } = fixture(t)
  script([`for (let i = 0; i < 200; i++) emit(doc(i))`, `setInterval(() => {}, 10000)`])
  const controller = new AbortController()
  const upsert = store.upsertDialogues.bind(store)
  const batches: number[] = []
  t.mock.method(store, 'upsertDialogues', (batch: readonly UpsertDialogueInput[]) => {
    batches.push(batch.length)
    const changed = upsert(batch)
    queueMicrotask(() => controller.abort())
    return changed
  })
  const result = await run({ signal: controller.signal, timeoutMs: 4000 })
  assert.match(result.error!, /aborted/)
  assert.ok(batches[0]! > 1 && batches[0]! < 200)
  assert.equal(result.ingested, Object.keys(store.sourceWatermarks('alpha')).length)
  assert.match((await run({ signal: controller.signal, timeoutMs: 100 })).error!, /aborted/)
})

test('abnormal exits never finalize a tail or JSON array and do not echo stderr', async t => {
  const { store, run, script } = fixture(t)
  script([`emit(doc('ok'))`, `process.stdout.write(JSON.stringify(doc('tail')))`, `console.error('private-stderr')`, `process.exitCode = 7`])
  const result = await run()
  assert.match(result.error!, /code 7/)
  assert.doesNotMatch(result.error!, /private-stderr/)
  assert.equal(result.ingested, 1)
  script([`emit([doc('array')])`, `process.exitCode = 1`])
  assert.equal((await run()).ingested, 0)
  assert.deepEqual({ ...store.sourceWatermarks('alpha') }, { 'alpha:ok': 'wok' })
})

test('NDJSON streams past the legacy aggregate limit but bounds any single line', async t => {
  const { run, script } = fixture(t)
  script([
    `import { once } from 'node:events'`,
    `const part = ' '.repeat(512 * 1024)`,
    String.raw`for (let i = 0; i < 65; i++) if (!process.stdout.write(part + '\n')) await once(process.stdout, 'drain')`,
    `emit(doc('ok'))`,
    `for (let i = 0; i < 65; i++) if (!process.stdout.write(part)) await once(process.stdout, 'drain')`,
  ])
  const result = await run()
  assert.match(result.error!, /line .*exceeded/)
  assert.equal(result.ingested, 1)
})

test('harness selection runs only the named enabled extractor or native DSH; omission refreshes all', async t => {
  const { store, dir, source, script } = fixture(t)
  const home = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(() => { if (home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = home })
  const settings = normalizeMemorySettings({ rootDir: dir })
  store.registerSource({ name: 'beta', scriptPath: source.scriptPath })
  store.registerSource({ name: 'disabled', scriptPath: source.scriptPath, enabled: false })
  script([`emit(doc('test'))`])
  let native = 0
  const sessionQuery = {
    async listSessions() { native++; return [] },
    async readSession() { throw new Error('unexpected session read') },
  }
  const sync = (harness?: string) => syncSpaceDialogues({ settings, space: settings.spaces[0]!, spaceDir: dir, store,
    sessionQuery, ...(harness === undefined ? {} : { harness }) })
  assert.deepEqual((await sync('beta')).externalResults.map(r => r.source), ['beta'])
  assert.equal(store.getDialogue('alpha:test'), undefined)
  assert.equal(store.getDialogue('beta:test')?.sessionId, 'test')
  assert.deepEqual((await sync('unknown')).externalResults, [])
  assert.deepEqual((await sync('disabled')).externalResults, [])
  assert.equal(native, 0)
  assert.deepEqual((await sync('dsh')).externalResults, [])
  assert.equal(native, 1)
  const all = await sync()
  assert.deepEqual(all.errors, [])
  assert.deepEqual(all.externalResults.map(r => r.source).sort(), ['alpha', 'beta'])
  assert.equal(native, 2)
})

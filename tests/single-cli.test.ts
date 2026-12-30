import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { runCli } from '../src/cli/index.ts'
import { serveMcp } from '../src/cli/mcp.ts'

function fixture(t: TestContext) {
  const home = fs.mkdtempSync(join(tmpdir(), 'vibe-cli-'))
  const config = join(home, 'config.json')
  const env = { VIBE_MEMORY_HOME: home, VIBE_MEMORY_CONFIG: config, VIBE_MEMORY_ROOT: '', DSH_HOME: join(home, 'dsh') }
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  }
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  let output = ''
  t.mock.method(process.stdout, 'write', (text: string) => { output += text; return true })
  const cli = async (...args: string[]) => { output = ''; assert.equal(await runCli(args), 0); return output }
  return { home, config, cli }
}

test('removed CLI options fail before opening or initializing a library', async t => {
  const { home, config, cli } = fixture(t)
  assert.doesNotMatch(await cli('--help'), /--space\b|vibe-memory spaces\b/)
  await assert.rejects(cli('spaces'), /Unknown command/)
  for (const args of [['init', '--space', 'x'], ['rebuild', '--space=x'], ['mcp', '--space', 'x'], ['--space=x']]) {
    await assert.rejects(cli(...args), /Unknown option.*--space/)
  }
  assert.deepEqual(fs.readdirSync(home), [])
  fs.writeFileSync(config, JSON.stringify({ unknownField: 'x' }))
  await assert.rejects(cli('init'), /unknownField/)
  assert.deepEqual(fs.readdirSync(home), ['config.json'])
})

test('no-sync and init agree on the default library without implicit writes', async t => {
  const { home, cli } = fixture(t)
  const before = JSON.parse(await cli('recall', '--no-sync', '--json'))
  assert.equal(before.rootDir, join(home, 'memory'))
  assert.deepEqual(fs.readdirSync(home), [])
  const init = JSON.parse(await cli('init', '--json'))
  assert.equal(init.createdConfig, true)
  assert.equal(init.rootDir, before.rootDir)
  const after = JSON.parse(await cli('recall', '--no-sync', '--json'))
  assert.equal(after.memoryFile, join(init.rootDir, 'memory', 'MEMORY.md'))
})

test('CLI uses one configured directory across projects and restores its rebuild snapshot', async t => {
  const { home, config, cli } = fixture(t)
  const dir = join(home, 'notes'), alpha = join(home, 'alpha'), beta = join(home, 'beta')
  fs.writeFileSync(config, JSON.stringify({ dir, memoryTokenLimit: 475 }))
  const json = async (...args: string[]) => JSON.parse(await cli(...args, '--json'))
  const init = await json('init', '--cwd', alpha)
  assert.deepEqual(init.guides.map((g: { file: string }) => g.file),
    ['memory', 'supervisor'].map(role => join(dir, 'maintainer', role, 'AGENTS.md')))
  const projectFile = join(dir, 'memory', 'plan.md')
  const plan = `---\nworkspaces: ["${alpha}"]\n---\n# Task\nquartz decision\n`
  fs.writeFileSync(projectFile, plan)
  const here = await json('recall', '--no-sync', '--cwd', alpha)
  const there = await json('recall', '--no-sync', '--cwd', beta)
  assert.equal(here.limit, 475)
  assert.equal(here.libraryEntries[0].matchedWorkspace, true)
  assert.equal(there.libraryEntries[0].matchedWorkspace, false)
  const search = await json('deeprecall', 'quartz', '--no-sync', '--cwd', alpha)
  assert.equal(search.libraryHits[0].matchedWorkspace, true)
  assert.doesNotMatch(search.nextStepHint, /--space/)
  const rebuilt = await json('rebuild', '--cwd', beta)
  for (const result of [init, here, there, search, rebuilt]) {
    assert.equal(result.rootDir, dir)
    assert.ok(!('space' in result || 'label' in result || 'spaces' in result))
  }
  assert.equal(fs.existsSync(projectFile), false)
  await cli('snapshots', 'rollback', String(rebuilt.snapshotId))
  assert.equal(fs.readFileSync(projectFile, 'utf8'), plan)
})

test('MCP rejects obsolete selectors before querying', async () => {
  const requests = [
    ['initialize', { protocolVersion: '2025-06-18' }],
    ['tools/call', { name: 'recall', arguments: { space: 'x' } }],
    ['tools/call', { name: 'deeprecall', arguments: { spaceId: 'x' } }],
  ].map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n')
  const stream = new PassThrough()
  let output = ''
  stream.on('data', chunk => { output += chunk.toString() })
  await serveMcp('test', async () => 'unexpected', Readable.from(requests), stream)
  const replies = output.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(replies.length, 3)
  for (const reply of replies.slice(1)) assert.ok(reply.result.isError)
})

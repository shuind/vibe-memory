import assert from 'node:assert/strict'
import fs from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { MEMORY_SETTINGS_DEFAULTS, MEMORY_SETTINGS_SCHEMA, normalizeMemorySettings } from '../src/contracts/settings.ts'
import {
  loadStandaloneSettings, mergeWithSharedConfig, readSharedConfigRaw, resolveSharedConfigPath,
  writeSharedConfigIfMissing, writeSharedConfigPatch,
} from '../src/storage/shared-config.ts'
import { ensureMemoryLayout, rebuildMemoryFiles, resolveMemoryPaths } from '../src/storage/space-fs.ts'

function temporary(t: TestContext) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'vibe-single-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const put = (relative: string, content: string) => {
    const file = join(dir, relative)
    fs.mkdirSync(dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    return file
  }
  return { dir, put }
}

test('host schema and normalization keep both model routes, maintainer settings and the token budget flat', () => {
  assert.deepEqual(normalizeMemorySettings(MEMORY_SETTINGS_SCHEMA({})), MEMORY_SETTINGS_DEFAULTS)
  const fields = {
    dir: '~/notes', memoryTokenLimit: 800, memoryWakeModel: 'session',
    supervisorWakeModel: { provider: 'offline', model: 'critic', reasoningEffort: 'high' },
    maintainerSessionId: 'session-a', maintainerPreset: 'writer', maintainerProvider: 'offline',
    maintainerModel: 'model-a', maintainerEffort: 'low',
  } as const
  const settings = normalizeMemorySettings(MEMORY_SETTINGS_SCHEMA({ ...fields, dir: '  ~/notes  ' }))
  assert.deepEqual(settings, { ...MEMORY_SETTINGS_DEFAULTS, ...fields })
  assert.equal(resolveMemoryPaths(settings).rootDir, join(homedir(), 'notes'))
  assert.equal(normalizeMemorySettings({ memoryTokenLimit: 5 }).memoryTokenLimit, 100)
  assert.equal(normalizeMemorySettings({ memoryTokenLimit: 1e5 }).memoryTokenLimit, 16000)
  assert.throws(() => normalizeMemorySettings({ memoryWakeModel: { model: 'no-provider' } }))
})

test('dir selects the library itself; environment overrides are not pinned by init', t => {
  const { dir, put } = temporary(t)
  for (const key of ['DSH_HOME', 'VIBE_MEMORY_HOME', 'VIBE_MEMORY_ROOT', 'VIBE_MEMORY_CONFIG']) {
    const before = process.env[key]
    delete process.env[key]
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before })
  }
  process.env.DSH_HOME = join(dir, 'dsh')
  process.env.VIBE_MEMORY_HOME = join(dir, 'home')
  put('dsh/memories/default/memory/MEMORY.md', 'other')
  const paths = () => resolveMemoryPaths(loadStandaloneSettings())
  assert.equal(paths().rootDir, join(dir, 'home', 'memory'))
  assert.equal(resolveSharedConfigPath(), join(dir, 'home', 'config.json'))
  const fromEnv = join(dir, 'env')
  process.env.VIBE_MEMORY_ROOT = fromEnv
  put('env/default/memory/MEMORY.md', 'unrelated')
  assert.equal(paths().rootDir, fromEnv)
  assert.equal(paths().dbFile, join(fromEnv, '.meta', 'state.sqlite'))
  assert.equal(writeSharedConfigIfMissing(loadStandaloneSettings()), true)
  assert.deepEqual(readSharedConfigRaw(), { memoryTokenLimit: MEMORY_SETTINGS_DEFAULTS.memoryTokenLimit })
  assert.equal(writeSharedConfigIfMissing(), false)
  delete process.env.VIBE_MEMORY_ROOT
  assert.equal(paths().rootDir, join(dir, 'home', 'memory'))
  process.env.VIBE_MEMORY_ROOT = fromEnv
  const shared = join(dir, 'shared')
  process.env.VIBE_MEMORY_CONFIG = put('custom.json', JSON.stringify({ dir: shared }))
  assert.equal(paths().memoryFile, join(shared, 'memory', 'MEMORY.md'))
  const host = join(dir, 'host')
  assert.equal(resolveMemoryPaths(mergeWithSharedConfig({ dir: host }, { explicitHost: true })).rootDir, host)
  assert.equal(fs.existsSync(host), false)
  assert.equal(fs.existsSync(shared), false)
})

test('schema defaults yield to shared settings, explicit user values win, patches do not persist host overrides', t => {
  const { dir } = temporary(t)
  const configPath = join(dir, 'config.json')
  const shared = normalizeMemorySettings({
    dir: join(dir, 'shared'), autoMaintain: false, memoryTokenLimit: 450, maintainerSessionId: 'sid',
    memoryWakeModel: { provider: 'local', model: 'writer' }, supervisorWakeModel: 'default',
    maintainSchedule: 'times', maintainTimes: ['21:00'], syncIntervalMinutes: 25,
  })
  assert.equal(writeSharedConfigIfMissing(shared, configPath), true)
  assert.deepEqual(loadStandaloneSettings(configPath), shared)
  assert.deepEqual(mergeWithSharedConfig(MEMORY_SETTINGS_SCHEMA({}), { configPath }), shared)
  const overrides = {
    dir: join(dir, 'host'), memoryTokenLimit: 300, autoMaintain: true, maintainTimes: ['03:00'], memoryWakeModel: 'session',
  } as const
  const host = mergeWithSharedConfig({ ...overrides, maintainTimes: [...overrides.maintainTimes] }, { configPath, explicitHost: true })
  assert.deepEqual(host, { ...shared, ...overrides })
  const patch = { memoryTokenLimit: 601, supervisorWakeModel: { provider: 'local', model: 'critic' }, enabled: false }
  writeSharedConfigPatch({ ...patch, maintainTimes: ['21:00', '07:00', '07:00'] }, host, configPath)
  assert.deepEqual(loadStandaloneSettings(configPath), { ...shared, ...patch, maintainTimes: ['07:00', '21:00'] })
  assert.equal(readSharedConfigRaw(configPath)?.memoryTokenLimit, patch.memoryTokenLimit)
})

test('bad configuration is rejected on read, init and update without changing the file', t => {
  const { put } = temporary(t)
  for (const input of ['{', 'null', '[]', '{"unknown":true}', '{"dir":null}', '{"dir":123}', '{"dir":"  "}']) {
    const configPath = put('config.json', input)
    assert.throws(() => loadStandaloneSettings(configPath), /config\.json/)
    assert.throws(() => mergeWithSharedConfig(undefined, { configPath }), /config\.json/)
    assert.throws(() => writeSharedConfigIfMissing(undefined, configPath), /config\.json/)
    assert.throws(() => writeSharedConfigPatch({ enabled: true }, MEMORY_SETTINGS_DEFAULTS, configPath), /config\.json/)
    assert.equal(fs.readFileSync(configPath, 'utf8'), input)
  }
  assert.throws(() => normalizeMemorySettings({ dir: '' }), /dir/)
  assert.throws(() => normalizeMemorySettings({ unknown: true }), /unknown/)
})

test('initialization and rebuild leave unrelated root files intact and refuse an existing unrelated archive', t => {
  const { dir, put } = temporary(t)
  const unrelated = ['AGENTS.md', 'MEMORY.md', 'SUPERVISOR.md', 'QUESTIONS.md', 'MAINTAINER.md', 'library/note.md']
    .map(name => put(name, 'unrelated'))
  const paths = resolveMemoryPaths(normalizeMemorySettings({ dir }))
  ensureMemoryLayout(paths)
  assert.equal(fs.readFileSync(paths.memoryFile, 'utf8'), '')
  fs.writeFileSync(paths.memoryFile, 'test')
  rebuildMemoryFiles(paths)
  assert.equal(fs.readFileSync(paths.memoryFile, 'utf8'), '')
  for (const file of unrelated) assert.equal(fs.readFileSync(file, 'utf8'), 'unrelated')
  const archive = put('project/archive/report.md', 'important')
  const project = resolveMemoryPaths(normalizeMemorySettings({ dir: join(dir, 'project') }))
  assert.throws(() => ensureMemoryLayout(project), /记忆库目录/)
  assert.throws(() => rebuildMemoryFiles(project), /记忆库目录/)
  assert.equal(fs.existsSync(project.metaDir), false)
  assert.equal(fs.readFileSync(archive, 'utf8'), 'important')
})

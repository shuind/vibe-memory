import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { manageSkills } from '../src/cli/install.ts'

const first = '---\nname: vibe-memory\n---\nOriginal\n'
const second = `${first}Updated\n`
const skill = (root: string) => path.join(root, 'skills', 'vibe-memory', 'SKILL.md')

function fixture(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-installer-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const at = (...names: string[]) => path.join(home, ...names)
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: at('bin') }
  t.mock.property(process, 'env', env)
  t.mock.method(os, 'homedir', () => home)
  const skillPath = at('package', 'SKILL.md')
  function write(file: string, content: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, { mode: 0o755 })
    return file
  }
  write(skillPath, first)
  let output = ''
  t.mock.method(process.stdout, 'write', (s: string) => { output += s; return true })
  async function run(command: Parameters<typeof manageSkills>[0], options: Partial<Parameters<typeof manageSkills>[1]> = {}, code = 0) {
    output = ''
    const status = await manageSkills(command, { skillPath, json: true, dryRun: false, force: false, ...options })
    assert.equal(status, code, output)
    return options.json === false ? output : JSON.parse(output)
  }
  return { at, env, run, write, skillPath, shared: skill(at('.agents')) }
}

test('doctor and dry-run detect local clients without executing binaries or writing any skills', async t => {
  const { at, run, write, shared, skillPath } = fixture(t)
  assert.deepEqual((await run('install')).targets, [])
  assert.match((await run('install', { harness: '../escape' }, 1)).error, /Unknown harness/)
  for (const dir of ['.codex', '.gemini/antigravity-cli', '.pi/agent']) fs.mkdirSync(at(dir), { recursive: true })
  write(at('.gemini', 'settings.json'), '{"preserve":true}')
  const bin = (name: string) => write(at('bin', process.platform === 'win32' ? `${name}.cmd` : name), 'not a program')
  const claude = bin('claude')
  const cli = bin('vibe-memory')
  const report = await run('doctor')
  assert.equal(report.cli.onPath, cli)
  assert.match(report.cli.path, /vibe-memory\.mjs$/)
  assert.match(report.cli.version, /^\d+\.\d+\./)
  assert.equal(report.skillPath, skillPath)
  assert.equal(report.harnesses.length, 5)
  assert.ok(report.harnesses.every((h: { detected: boolean }) => h.detected))
  assert.equal(report.harnesses.find((h: { harness: string }) => h.harness === 'claude-code').cliPath, claude)
  const plan = await run('install', { dryRun: true })
  assert.equal(plan.targets.length, 2)
  assert.equal(plan.targets[0].path, shared)
  assert.deepEqual(plan.targets[0].harnesses, ['codex', 'antigravity', 'gemini-cli', 'pi'])
  assert.equal(plan.targets[1].path, skill(at('.claude')))
  for (const result of plan.targets) {
    assert.equal(result.status, 'missing')
    assert.equal(result.action, 'install')
    assert.equal(result.changed, false)
  }
  const text = await run('install', { dryRun: true, json: false })
  assert.ok(text.includes(report.cli.version) && text.includes(shared) && text.includes('dry run'))
  assert.ok(!fs.existsSync(at('.agents')) && !fs.existsSync(at('.claude')))
  const applied = await run('install')
  for (const result of applied.targets) assert.equal(fs.readFileSync(result.path, 'utf8'), first)
  assert.equal(fs.readFileSync(at('.gemini', 'settings.json'), 'utf8'), '{"preserve":true}')
  assert.deepEqual(fs.readdirSync(at('.claude')), ['skills'])
  assert.deepEqual(fs.readdirSync(at('.codex')), [])
  assert.ok(!fs.existsSync(at('.vibe-memory')))
  assert.equal((await run('uninstall', { harness: 'pi', force: true })).targets[0].action, 'skip')
  assert.ok(fs.existsSync(shared))
  await run('uninstall')
  for (const result of plan.targets) assert.ok(!fs.existsSync(result.path))
})

test('explicit installs honor each native location and never introduce a second shared copy', async t => {
  const { at, env, run, shared } = fixture(t)
  env.CODEX_HOME = at('codex-alt')
  env.CLAUDE_CONFIG_DIR = at('claude-alt')
  env.GEMINI_CLI_HOME = at('gemini-alt')
  env.PI_CODING_AGENT_DIR = at('pi-alt')
  for (const [harness, dir] of [
    ['codex', 'codex-alt'], ['claude', 'claude-alt'], ['agy', '.gemini/config'],
    ['gemini', 'gemini-alt/.gemini'], ['pi', 'pi-alt'],
  ] as const) {
    const { targets } = await run('install', { harness })
    assert.equal(targets.length, 1)
    assert.equal(targets[0].path, skill(at(dir)))
    assert.equal(targets[0].action, 'install')
  }
  const repeat = await run('install')
  assert.equal(repeat.targets.length, 5)
  for (const item of repeat.targets) assert.equal(item.changed, false)
  assert.ok(!fs.existsSync(shared))
})

test('update only exact managed bytes; dry-run, repeat and scoped uninstall preserve siblings', async t => {
  const { at, skillPath, run, write } = fixture(t)
  const file = skill(at('.claude'))
  const host = { harness: 'claude-code' }
  await run('install', host)
  assert.equal((await run('install', host)).targets[0].changed, false)
  assert.equal((await run('install', { ...host, force: true })).targets[0].action, 'reinstall')
  write(skillPath, second)
  assert.equal((await run('doctor', host)).targets[0].status, 'outdated')
  assert.equal((await run('install', { ...host, dryRun: true })).targets[0].action, 'update')
  assert.equal(fs.readFileSync(file, 'utf8'), first)
  await run('install', host)
  assert.equal(fs.readFileSync(file, 'utf8'), second)
  assert.equal((await run('doctor', host)).targets[0].status, 'current')
  const sibling = write(path.join(path.dirname(file), 'notes.txt'), 'private notes')
  await run('uninstall', { ...host, dryRun: true })
  assert.ok(fs.existsSync(file))
  fs.unlinkSync(skillPath)
  assert.equal((await run('uninstall', host)).targets[0].changed, true)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['notes.txt'])
  assert.equal(fs.readFileSync(sibling, 'utf8'), 'private notes')
})

test('force never takes ownership of external, locally modified or duplicate legacy copies', async t => {
  const { at, run, write, shared, skillPath } = fixture(t)
  await run('install', { harness: 'claude' })
  const modified = write(skill(at('.claude')), 'personal version')
  const legacy = write(skill(at('.gemini', 'antigravity')), first)
  write(shared, first)
  write(skillPath, second)
  for (const command of ['install', 'uninstall'] as const) {
    const report = await run(command, { force: true })
    assert.equal(report.targets.length, 3)
    for (const result of report.targets) {
      assert.equal(result.status, result.path === modified ? 'modified' : 'unmanaged')
      assert.equal(result.changed, false)
    }
  }
  assert.equal(fs.readFileSync(modified, 'utf8'), 'personal version')
  assert.equal(fs.readFileSync(legacy, 'utf8'), first)
  assert.equal(fs.readFileSync(shared, 'utf8'), first)
  assert.ok(!fs.existsSync(at('.gemini', 'config')))
})

test('linked skill parents, hardlinks and changed receipts are protected during install and removal', async t => {
  const { at, run, write, skillPath } = fixture(t)
  fs.mkdirSync(at('.claude'))
  fs.mkdirSync(at('other'))
  fs.symlinkSync(at('other'), at('.claude', 'skills'), 'junction')
  await run('install', { harness: 'pi' })
  fs.linkSync(skill(at('.pi/agent')), at('other', 'linked.md'))
  await run('install', { harness: 'codex' })
  const marker = write(path.join(path.dirname(skill(at('.codex'))), '.vibe-memory.sha256'), 'personal file')
  write(skillPath, second)
  for (const command of ['install', 'uninstall'] as const) {
    const { targets } = await run(command, { force: true })
    assert.equal(targets.length, 3)
    for (const r of targets) assert.equal(r.changed, false)
  }
  assert.deepEqual(fs.readdirSync(at('other')), ['linked.md'])
  assert.equal(fs.readFileSync(marker, 'utf8'), 'personal file')
  assert.equal(fs.readFileSync(skill(at('.pi/agent')), 'utf8'), first)
})

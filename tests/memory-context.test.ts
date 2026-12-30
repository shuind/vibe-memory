import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt, { renderContextSections } from '@deepseek-ai/dsh-system-prompt'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { mergeWithSharedConfig, writeSharedConfigPatch } from '../src/storage/shared-config.ts'
import { ensureMemoryLayout, resolveMemoryPaths } from '../src/storage/space-fs.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'
import { MEMORY_CONTEXT_NAME, registerMemoryContextInjection } from '../src/runtime/memory-context.ts'

async function mountPromptHost(t: import('node:test').TestContext) {
  const ctx = new Context()
  const plugins = [
    ctx.plugin(SessionDataService, []),
    ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(SystemPrompt),
  ]
  for (const plugin of plugins) await plugin
  t.after(async () => {
    for (const plugin of plugins.reverse()) await plugin.dispose()
  })
  return ctx
}

function fakeSession(ctx: Context, id: string, cwd?: string, parentSession?: string) {
  const header = buildSessionHeader(SessionId(id), {
    ...(cwd ? { cwd } : {}),
    ...(parentSession ? { origin: 'subagent' as const, parentSession: SessionId(parentSession) } : {}),
  })
  return new ArraySessionData({ header, events: [], inheritedEventCount: SessionLogOffset(0) }, ctx.get('sessionData')!)
}

test('optional brief injection respects off/index, literal braces, exclusions and fork cache parity', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-inject-'))
  const prevCfg = process.env.VIBE_MEMORY_CONFIG
  process.env.VIBE_MEMORY_CONFIG = path.join(dir, 'config.json')
  const projectDir = path.join(dir, 'alpha-repo')
  fs.mkdirSync(projectDir, { recursive: true })

  const base = normalizeMemorySettings({ dir: path.join(dir, 'memories') })
  const paths = resolveMemoryPaths(base)
  ensureMemoryLayout(paths)
  fs.writeFileSync(paths.memoryFile, '索引（相对 `memory/`）：\n- `项目/alpha.md`：模板 {{literal}} 保留\n', 'utf8')
  fs.writeFileSync(paths.supervisorFile, '秘密监督准则\n', 'utf8')

  const ctx = await mountPromptHost(t)
  const runtime = new MemoryRuntime({ getSettings: () => base })
  const dispose = registerMemoryContextInjection(ctx, runtime)
  t.after(async () => {
    dispose()
    await runtime.dispose()
    if (prevCfg === undefined) delete process.env.VIBE_MEMORY_CONFIG
    else process.env.VIBE_MEMORY_CONFIG = prevCfg
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const renderFor = async (id: string, cwd?: string, parentSession?: string) => {
    const assembly = await ctx.systemPrompt.assemble({ session: fakeSession(ctx, id, cwd, parentSession) })
    const section = renderContextSections(assembly).find(s => s.name === MEMORY_CONTEXT_NAME)
    return section?.text ?? ''
  }

  // 1. Default 'off' -> zero injection
  assert.equal(await renderFor('session-normal', projectDir), '')

  // 2. 'index' -> MEMORY.md only, preserves literal {{braces}}, never includes supervisor/
  await runtime.updateSettings({ injectMode: 'index' })
  const indexText = await renderFor('session-normal', projectDir)
  assert.match(indexText, /\[Memory Index \| memory\/:/)
  assert.match(indexText, /\{\{literal\}\}/)
  assert.doesNotMatch(indexText, /秘密监督准则/)

  // 3. Observer fork inherits parent's exact rendered text even if MEMORY.md changes on disk right before fork
  fs.writeFileSync(paths.memoryFile, '修改后的总纲\n', 'utf8')
  const forkText = await renderFor('vibe-observer-1', projectDir, 'session-normal')
  assert.equal(forkText, indexText)

  // 4. Blind exam and maintainer directories never receive injection
  assert.equal(await renderFor('vibe-exam-1', projectDir), '')
  assert.equal(await renderFor('session-maint', paths.memoryMaintainerDir), '')
  assert.equal(await renderFor('session-sup-maint', paths.supervisorMaintainerDir), '')

  // 5. Turning enabled=false disables injection cleanly
  await runtime.updateSettings({ enabled: false })
  assert.equal(await renderFor('session-normal', projectDir), '')
})

test('shared config persists injectMode without being overridden by host defaults', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-inject-cfg-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cfgPath = path.join(dir, 'config.json')
  writeSharedConfigPatch({ injectMode: 'index' }, normalizeMemorySettings({}), cfgPath)
  const merged = mergeWithSharedConfig(normalizeMemorySettings({}), { explicitHost: false, configPath: cfgPath })
  assert.equal(merged.injectMode, 'index')
})

test('invalid config never crashes scheduler startup or ordinary prompt assembly', async t => {
  const ctx = await mountPromptHost(t)
  const runtime = new MemoryRuntime({
    getSettings: () => { throw new Error('Vibe Memory 配置中存在未知字段：spaces') },
  })
  const dispose = registerMemoryContextInjection(ctx, runtime)
  t.after(async () => {
    dispose()
    await runtime.dispose()
  })
  assert.doesNotThrow(() => runtime.startScheduler())
  const assembly = await ctx.systemPrompt.assemble({ session: fakeSession(ctx, 'session-bad-cfg') })
  assert.equal(renderContextSections(assembly).find(s => s.name === MEMORY_CONTEXT_NAME), undefined)
})

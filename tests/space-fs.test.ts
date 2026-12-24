import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import {
  AGENTS_MANAGED_END,
  AGENTS_MANAGED_START,
  captureSpaceSnapshotFiles,
  ensureSpaceLayout,
  MemoryBudgetError,
  readMemoryText,
  resolveSafeSpacePath,
  resolveSpaceForCwd,
  resolveSpacePaths,
  restoreSpaceSnapshotFiles,
  syncAgentsGuideFile,
  writeExportCacheFile,
  writeMemoryTextEnforced,
} from '../src/storage/space-fs.ts'
import { MemorySqliteStore } from '../src/storage/sqlite-store.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-fs-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('space-fs (multi-space, hard budget, snapshots, LRU export cache)', () => {
  it('resolves spaces by longest workspace prefix and falls back to defaultSpace', () => {
    const settings = normalizeMemorySettings({
      defaultSpace: 'personal',
      spaces: [
        { id: 'personal', label: '个人', workspacePrefixes: [], memoryTokenLimit: 1000 },
        { id: 'company', label: '公司', workspacePrefixes: ['C:/work'], memoryTokenLimit: 1000 },
        { id: 'company-pay', label: '支付组', workspacePrefixes: ['C:/work/payments'], memoryTokenLimit: 1200 },
      ],
    })

    expect(resolveSpaceForCwd(settings, 'C:/work/order-service').id).toBe('company')
    expect(resolveSpaceForCwd(settings, 'C:/work/payments/core').id).toBe('company-pay')
    expect(resolveSpaceForCwd(settings, 'C:/Users/qdz/Desktop/cli').id).toBe('personal')
    expect(resolveSpaceForCwd(settings, undefined).id).toBe('personal')
  })

  it('enforces MEMORY.md hard token budget and supports snapshot capture/restore', () => {
    const root = makeTempDir()
    const settings = normalizeMemorySettings({ rootDir: root })
    const paths = resolveSpacePaths(settings, settings.spaces[0]!)
    ensureSpaceLayout(paths)

    const ok = writeMemoryTextEnforced(paths, '用户偏好极简工具与完整上下文。', 1000)
    expect(ok.tokens).toBeGreaterThan(0)
    expect(ok.tokens).toBeLessThanOrEqual(1000)

    // Exceeding 200-token cap throws MemoryBudgetError without clobbering disk.
    const huge = '很长的一段测试记忆内容。'.repeat(200)
    expect(() => writeMemoryTextEnforced(paths, huge, 200)).toThrow(MemoryBudgetError)
    expect(readMemoryText(paths)).toBe('用户偏好极简工具与完整上下文。')

    fs.writeFileSync(path.join(paths.libraryDir, 'env.md'), 'initial env', 'utf8')
    const snap = captureSpaceSnapshotFiles(paths)

    writeMemoryTextEnforced(paths, '修改后的内容', 1000)
    fs.writeFileSync(path.join(paths.libraryDir, 'extra.md'), 'temp', 'utf8')
    restoreSpaceSnapshotFiles(paths, snap)

    expect(readMemoryText(paths)).toBe('用户偏好极简工具与完整上下文。')
    expect(fs.existsSync(path.join(paths.libraryDir, 'extra.md'))).toBe(false)
    expect(fs.readFileSync(path.join(paths.libraryDir, 'env.md'), 'utf8')).toBe('initial env')
  })

  it('rejects path traversal and prunes export-cache by LRU budget', () => {
    const root = makeTempDir()
    expect(() => resolveSafeSpacePath(root, '../../etc/passwd')).toThrow()

    const settings = normalizeMemorySettings({ rootDir: root })
    const paths = resolveSpacePaths(settings, settings.spaces[0]!)
    ensureSpaceLayout(paths)

    const f1 = writeExportCacheFile(paths, 'first', 'a'.repeat(600), 1000)
    const oldTime = new Date(Date.now() - 10_000)
    fs.utimesSync(f1, oldTime, oldTime)
    const f2 = writeExportCacheFile(paths, 'second', 'b'.repeat(700), 1000)

    expect(fs.existsSync(f1)).toBe(false)
    expect(fs.existsSync(f2)).toBe(true)
  })

  it('merges plugin AGENTS.md upgrades with custom rules and stages upstream on inline edits', () => {
    const root = makeTempDir()
    const settings = normalizeMemorySettings({ rootDir: root })
    const paths = resolveSpacePaths(settings, settings.spaces[0]!)
    ensureSpaceLayout(paths)
    const store = new MemorySqliteStore(paths.dbFile)
    try {
      // 1. Fresh create wraps managed block + custom section.
      expect(syncAgentsGuideFile(paths, store, '# Guide v1\nCore rule A')).toBe('created')
      const initial = fs.readFileSync(paths.agentsFile, 'utf8')
      expect(initial).toContain(AGENTS_MANAGED_START)
      expect(initial).toContain(AGENTS_MANAGED_END)

      // 2. User adds custom rules below the managed end marker -> plugin upgrade merges deterministically!
      fs.writeFileSync(paths.agentsFile, `${initial}\n- 我的专属规则：公司项目按泳道分。\n`, 'utf8')
      expect(syncAgentsGuideFile(paths, store, '# Guide v2\nCore rule A + 溯源原理')).toBe('merged')
      const merged = fs.readFileSync(paths.agentsFile, 'utf8')
      expect(merged).toContain('Core rule A + 溯源原理')
      expect(merged).toContain('我的专属规则：公司项目按泳道分。')
      expect(fs.existsSync(paths.agentsUpstreamFile)).toBe(false)

      // 3. User edits directly INSIDE the managed block -> plugin never clobbers; stages .meta/AGENTS.upstream.md!
      fs.writeFileSync(paths.agentsFile, merged.replace('Core rule A + 溯源原理', 'Core rule A (user inline vibe)'), 'utf8')
      expect(syncAgentsGuideFile(paths, store, '# Guide v3\nCore rule B')).toBe('staged-upstream')
      expect(fs.readFileSync(paths.agentsFile, 'utf8')).toContain('Core rule A (user inline vibe)')
      expect(fs.existsSync(paths.agentsUpstreamFile)).toBe(true)
      expect(fs.readFileSync(paths.agentsUpstreamFile, 'utf8')).toContain('Core rule B')

      // 4. Legacy markerless plugin template auto-migrates with rollback snapshot.
      const legacyDir = makeTempDir()
      const legacyPaths = resolveSpacePaths(normalizeMemorySettings({ rootDir: legacyDir }), settings.spaces[0]!)
      ensureSpaceLayout(legacyPaths)
      fs.writeFileSync(legacyPaths.agentsFile, '# Vibe Memory · 默认 (default)\n\n## 工具与命令\nold v0.2.0 guide\n', 'utf8')
      const legacyStore = new MemorySqliteStore(legacyPaths.dbFile)
      try {
        expect(syncAgentsGuideFile(legacyPaths, legacyStore, '# Vibe Memory · 默认 (default)\nnew v0.2.2 guide', {
          packageVersion: '0.2.4',
        })).toBe('migrated')
        expect(fs.readFileSync(legacyPaths.agentsFile, 'utf8')).toContain('new v0.2.2 guide')
        expect(fs.readFileSync(legacyPaths.agentsFile, 'utf8')).toContain(AGENTS_MANAGED_START)
        expect(legacyStore.listSnapshots().length).toBeGreaterThan(0)

        // 5. An older plugin/CLI binary (e.g. 0.2.3 in another harness) never downgrades a newer 0.2.4 AGENTS.md.
        expect(syncAgentsGuideFile(legacyPaths, legacyStore, '# Vibe Memory · 默认 (default)\nolder 0.2.3 guide', {
          packageVersion: '0.2.3',
        })).toBe('skipped-older')
        expect(fs.readFileSync(legacyPaths.agentsFile, 'utf8')).toContain('new v0.2.2 guide')
        expect(fs.existsSync(legacyPaths.agentsUpstreamFile)).toBe(false)

        // 5b. Even an already-shipped 0.2.2 binary (which only checks raw `currentSha === kv['agents_managed_sha256']`)
        // sees a `v2:` prefixed record and therefore cannot blindly overwrite a newer 0.2.4 AGENTS.md.
        const rawAgents = fs.readFileSync(legacyPaths.agentsFile, 'utf8')
        const managedSlice = rawAgents.slice(
          rawAgents.indexOf(AGENTS_MANAGED_START) + AGENTS_MANAGED_START.length,
          rawAgents.indexOf(AGENTS_MANAGED_END),
        ).trim()
        const rawCurrentSha = createHash('sha256').update(managedSlice, 'utf8').digest('hex')
        const savedKvRaw = legacyStore.getKv('agents_managed_sha256')
        expect(savedKvRaw).toBe(`v2:0.2.4:${rawCurrentSha}`)
        expect(rawCurrentSha === savedKvRaw).toBe(false)

        // Legacy bare-hex sha from an existing 0.2.2 space still merges cleanly when upgrading to 0.2.4+.
        legacyStore.setKv('agents_managed_sha256', rawCurrentSha)
        expect(syncAgentsGuideFile(legacyPaths, legacyStore, '# Vibe Memory · 默认 (default)\nnewer 0.2.5 guide', {
          packageVersion: '0.2.5',
        })).toBe('merged')
        expect(fs.readFileSync(legacyPaths.agentsFile, 'utf8')).toContain('newer 0.2.5 guide')
        expect(legacyStore.getKv('agents_managed_sha256')?.startsWith('v2:0.2.5:')).toBe(true)

        // Explicit forceRefresh can still override when requested.
        expect(syncAgentsGuideFile(legacyPaths, legacyStore, '# Vibe Memory · 默认 (default)\nforced 0.2.3 guide', {
          packageVersion: '0.2.3',
          forceRefresh: true,
        })).toBe('refreshed')
        expect(fs.readFileSync(legacyPaths.agentsFile, 'utf8')).toContain('forced 0.2.3 guide')
      } finally {
        legacyStore.close()
      }
    } finally {
      store.close()
    }
  })
})

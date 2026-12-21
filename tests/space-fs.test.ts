import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import {
  captureSpaceSnapshotFiles,
  ensureSpaceLayout,
  MemoryBudgetError,
  readMemoryText,
  resolveSafeSpacePath,
  resolveSpaceForCwd,
  resolveSpacePaths,
  restoreSpaceSnapshotFiles,
  writeExportCacheFile,
  writeMemoryTextEnforced,
} from '../src/storage/space-fs.ts'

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
})

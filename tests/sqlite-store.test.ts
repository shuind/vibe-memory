import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatPureDialogueText, MemorySqliteStore } from '../src/storage/sqlite-store.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-sqlite-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('MemorySqliteStore (Node 24 node:sqlite + zstd)', () => {
  it('compresses pure dialogues per-row with zstd and round-trips cleanly', () => {
    const dir = makeTempDir()
    const store = new MemorySqliteStore(path.join(dir, 'state.sqlite'))
    try {
      const longTurn = '公司在测试环境部署订单服务时，需要先通过 devctl 切换到个人泳道，再运行部署命令。'.repeat(40)
      const res = store.upsertDialogue({
        watermark: 'v1:2',
        doc: {
          sourceKey: 'dsh:sess-1',
          harness: 'dsh',
          sessionId: 'sess-1',
          title: '订单服务联调记录',
          cwd: 'C:/work/order-service',
          updatedAt: 1_700_000_000_000,
          turns: [
            { role: 'user', text: '怎么在公司测试环境部署订单服务？' },
            { role: 'assistant', text: longTurn },
          ],
        },
      })

      expect(res.changed).toBe(true)
      expect(res.compressedBytes).toBeGreaterThan(0)
      // Highly repetitive text should compress dramatically with zstd.
      expect(res.compressedBytes).toBeLessThan(res.rawChars / 5)

      // Identical watermark is a no-op.
      const again = store.upsertDialogue({
        watermark: 'v1:2',
        doc: {
          sourceKey: 'dsh:sess-1',
          harness: 'dsh',
          sessionId: 'sess-1',
          updatedAt: 1_700_000_000_000,
          turns: [{ role: 'user', text: 'ignored' }],
        },
      })
      expect(again.changed).toBe(false)

      const loaded = store.getDialogue('dsh:sess-1')
      expect(loaded).toBeDefined()
      expect(loaded!.turns).toHaveLength(2)
      expect(loaded!.turns[1]!.text).toBe(longTurn)

      const formatted = formatPureDialogueText(loaded!)
      expect(formatted).toContain('【用户 · 1】')
      expect(formatted).toContain('【助手 · 1】')
    } finally {
      store.close()
    }
  })

  it('supports Chinese and English FTS5 search, review tracking, sources, and compressed snapshots', () => {
    const dir = makeTempDir()
    const store = new MemorySqliteStore(path.join(dir, 'state.sqlite'))
    try {
      store.upsertDialogue({
        watermark: 'w1',
        doc: {
          sourceKey: 'codex:t1',
          harness: 'codex',
          sessionId: 't1',
          title: '公司内网联调',
          cwd: '/work/order',
          updatedAt: 1_700_000_001_000,
          turns: [
            { role: 'user', text: '本地联调需要绑定个人泳道吗？' },
            { role: 'assistant', text: '是的，使用 devctl bind-lane 绑定后再启动服务。' },
          ],
        },
      })

      expect(store.searchDialogues('个人泳道')).toHaveLength(1)
      expect(store.searchDialogues('devctl')).toHaveLength(1)
      expect(store.listDialogues({ onlyUnreviewed: true })).toHaveLength(1)

      expect(store.markReviewed(['codex:t1'])).toBe(1)
      expect(store.listDialogues({ onlyUnreviewed: true })).toHaveLength(0)

      const src = store.registerSource({
        name: 'codex',
        scriptPath: '.meta/sources/codex.mjs',
        description: 'Agent-written extractor for Codex rollouts',
      })
      expect(src.name).toBe('codex')
      expect(src.sessionCount).toBe(1)
      expect(store.setSourceEnabled('codex', false)).toBe(true)
      expect(store.listSources()[0]!.enabled).toBe(false)

      const snap = store.saveSnapshot('before edit', {
        'MEMORY.md': 'v1 brief',
        'library/env.md': 'JDK 17',
      })
      const loadedSnap = store.loadSnapshot(snap.id)
      expect(loadedSnap?.files['MEMORY.md']).toBe('v1 brief')
      expect(loadedSnap?.files['library/env.md']).toBe('JDK 17')

      store.addExcludedSession('memory-default-1', 'maintainer')
      expect(store.isSessionExcluded('memory-default-1')).toBe(true)
      expect(store.isSessionExcluded('ordinary-session')).toBe(false)
    } finally {
      store.close()
    }
  })
})

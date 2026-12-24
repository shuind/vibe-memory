import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatDialogueSlice, formatPureDialogueText, MemorySqliteStore } from '../src/storage/sqlite-store.ts'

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
  it('prefers older local matches before limiting and only expands Chinese questions during deep recall', () => {
    const store = new MemorySqliteStore(path.join(makeTempDir(), 'state.sqlite'))
    try {
      const cwd = 'C:/work/alpha'
      for (const [id, dir, updatedAt, text] of [
        ['local', cwd, 10, '最近几条对话只保留同目录的。'],
        ['other', 'D:/work/beta', 20, '最近几条对话来自不同的项目。'],
      ] as const) {
        store.upsertDialogue({
          watermark: '1',
          doc: { sourceKey: `demo:${id}`, sessionId: id, harness: 'demo', cwd: dir, updatedAt, title: id,
            turns: [{ role: 'user', text }] },
        })
      }
      const options = { limit: 1, deepRecallCwd: cwd }
      expect(store.searchDialogues('最近几条', { limit: 1 })[0]!.sourceKey).toBe('demo:other')
      expect(store.searchDialogues('', options)[0]!.sourceKey).toBe('demo:local')
      expect(store.searchDialogues('最近几条', options)[0]!.sourceKey).toBe('demo:local')
      const question = '为什么最近几条对话只看同目录？'
      expect(store.searchDialogues(question)).toEqual([])
      expect(store.searchDialogues(question, options)[0]).toMatchObject({ sourceKey: 'demo:local', snippet: expect.stringContaining('同目录') })
    } finally {
      store.close()
    }
  })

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

  it('supports Chinese/English zstd stream search, longest sort, legacy FTS migration, sources, and compressed snapshots', () => {
    const dir = makeTempDir()
    const dbPath = path.join(dir, 'state.sqlite')
    const store = new MemorySqliteStore(dbPath)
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
      store.upsertDialogue({
        watermark: 'w2',
        doc: {
          sourceKey: 'codex:t2',
          harness: 'codex',
          sessionId: 't2',
          title: '深聊设计哲学',
          cwd: '/work/arch',
          updatedAt: 1_700_000_000_000,
          turns: [
            { role: 'user', text: '为什么要极简抽象？' },
            { role: 'assistant', text: '减少偶然复杂度。' },
            { role: 'user', text: '那本质复杂度怎么处理？' },
            { role: 'assistant', text: '把边界放对地方。' },
          ],
        },
      })

      expect(store.searchDialogues('个人泳道')).toHaveLength(1)
      expect(store.searchDialogues('devctl')).toHaveLength(1)
      expect(store.searchDialogues('devctl 个人泳道')).toHaveLength(1)
      expect(store.listDialogues({ sort: 'longest' })[0]!.sourceKey).toBe('codex:t2')
      expect(store.listDialogues({ onlyUnreviewed: true })).toHaveLength(2)

      expect(store.markReviewed(['codex:t1', 'codex:t2'])).toBe(2)
      expect(store.listDialogues({ onlyUnreviewed: true })).toHaveLength(0)

      const src = store.registerSource({
        name: 'codex',
        scriptPath: '.meta/sources/codex.mjs',
        description: 'Agent-written extractor for Codex rollouts',
      })
      expect(src.name).toBe('codex')
      expect(src.sessionCount).toBe(2)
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

  it('resolves exact/prefix/substring session IDs, ranks partial multi-term queries, and slices tail turns', () => {
    const store = new MemorySqliteStore(path.join(makeTempDir(), 'state.sqlite'))
    try {
      store.upsertDialogue({
        watermark: '1',
        doc: {
          sourceKey: 'antigravity:f8220f1a-538f-4e8a-9744-42b9551e4302',
          harness: 'antigravity',
          sessionId: 'f8220f1a-538f-4e8a-9744-42b9551e4302',
          title: 'sysmonitor eBPF 构建',
          cwd: 'C:/work/sysmonitor',
          updatedAt: 100,
          turns: [
            { role: 'user', text: '怎么生成 vmlinux.h？' },
            { role: 'assistant', text: '用 bpftool btf dump file /sys/kernel/btf/vmlinux format c。' },
            { role: 'user', text: '再看下 CO-RE 重定位问题' },
            { role: 'assistant', text: '检查 clang -target bpf 和 libbpf 版本。' },
          ],
        },
      })
      store.upsertDialogue({
        watermark: '2',
        doc: {
          sourceKey: 'dsh:session-a9c29357-66c1-44fe-a2aa-0c99d211f1cb',
          harness: 'dsh',
          sessionId: 'session-a9c29357-66c1-44fe-a2aa-0c99d211f1cb',
          title: 'sysmonitor 文档讨论',
          cwd: 'C:/work/sysmonitor',
          updatedAt: 200,
          turns: [
            { role: 'user', text: 'sysmonitor 的 README 怎么写？' },
            { role: 'assistant', text: '简明列出采集指标和运行方式。' },
          ],
        },
      })
      store.upsertDialogue({
        watermark: '3',
        doc: {
          sourceKey: 'dsh:session-a9c29999-0000-0000-0000-000000000000',
          harness: 'dsh',
          sessionId: 'session-a9c29999-0000-0000-0000-000000000000',
          title: '另一个会话',
          cwd: 'C:/work/other',
          updatedAt: 300,
          turns: [{ role: 'user', text: '完全无关的话题' }],
        },
      })

      // resolveDialogue: exact, sessionId, prefix, substring, ambiguous, not_found
      expect(store.resolveDialogue('f8220f1a')).toMatchObject({
        status: 'found',
        dialogue: { sourceKey: 'antigravity:f8220f1a-538f-4e8a-9744-42b9551e4302' },
      })
      expect(store.resolveDialogue('antigravity:f8220f1a')).toMatchObject({
        status: 'found',
        dialogue: { sourceKey: 'antigravity:f8220f1a-538f-4e8a-9744-42b9551e4302' },
      })
      expect(store.resolveDialogue('a9c29357')).toMatchObject({
        status: 'found',
        dialogue: { sourceKey: 'dsh:session-a9c29357-66c1-44fe-a2aa-0c99d211f1cb' },
      })
      expect(store.resolveDialogue('session-a9c2')).toMatchObject({
        status: 'ambiguous',
        matches: expect.arrayContaining([
          expect.objectContaining({ sourceKey: 'dsh:session-a9c29357-66c1-44fe-a2aa-0c99d211f1cb' }),
          expect.objectContaining({ sourceKey: 'dsh:session-a9c29999-0000-0000-0000-000000000000' }),
        ]),
      })
      expect(store.resolveDialogue('does-not-exist')).toEqual({ status: 'not_found' })

      // searchDialogues matches sourceKey / sessionId in both literal and deepRecall modes
      expect(store.searchDialogues('f8220f1a')).toHaveLength(1)
      expect(store.searchDialogues('f8220f1a', { deepRecallCwd: '' })[0]!.sourceKey).toBe('antigravity:f8220f1a-538f-4e8a-9744-42b9551e4302')

      // Ranked multi-term search does not drop to 0 when one extra word is absent; ID + multi-term hit ranks #1
      const ranked = store.searchDialogues('sysmonitor f8220f1a vmlinux.h 不存在的词', {
        deepRecallCwd: 'C:/work/sysmonitor',
      })
      expect(ranked.length).toBeGreaterThanOrEqual(1)
      expect(ranked[0]!.sourceKey).toBe('antigravity:f8220f1a-538f-4e8a-9744-42b9551e4302')
      expect(ranked[0]!.matchedTurn).toBe(0)

      // formatDialogueSlice tail mode preserves authentic turn numbering & keeps latest turns
      const loaded = store.getDialogue('antigravity:f8220f1a-538f-4e8a-9744-42b9551e4302')!
      const tailSlice = formatDialogueSlice(loaded.turns, { tail: 2 })
      expect(tailSlice.startTurn).toBe(2)
      expect(tailSlice.endTurn).toBe(4)
      expect(tailSlice.text).toContain('【用户 · 2】')
      expect(tailSlice.text).toContain('CO-RE')
      expect(tailSlice.text).toContain('【助手 · 2】')
      expect(tailSlice.text).not.toContain('【用户 · 1】')
    } finally {
      store.close()
    }
  })

  it('preserves reviewed_at on watermark-only updates and migrates legacy maintainer exclusions once', () => {
    const dbPath = path.join(makeTempDir(), 'state.sqlite')
    const store1 = new MemorySqliteStore(dbPath)
    try {
      store1.upsertDialogue({
        watermark: 'dsh2:1:2',
        doc: {
          sourceKey: 'dsh:sess-mem-1',
          harness: 'dsh',
          sessionId: 'sess-mem-1',
          title: '和记忆对话',
          cwd: '/memories/default',
          updatedAt: 1_700_000_010_000,
          turns: [
            { role: 'user', text: '我觉得记忆应该保留真实对话' },
            { role: 'assistant', text: '同意。' },
          ],
        },
      })
      store1.markReviewed(['dsh:sess-mem-1'], 1_700_000_099_000)

      // New watermark (e.g. after a synthetic wake turn was appended and stripped), identical turns -> no churn!
      const unchanged = store1.upsertDialogue({
        watermark: 'dsh2:3:4',
        doc: {
          sourceKey: 'dsh:sess-mem-1',
          harness: 'dsh',
          sessionId: 'sess-mem-1',
          title: '和记忆对话',
          cwd: '/memories/default',
          updatedAt: 1_700_000_010_000,
          turns: [
            { role: 'user', text: '我觉得记忆应该保留真实对话' },
            { role: 'assistant', text: '同意。' },
          ],
        },
      })
      expect(unchanged.changed).toBe(false)
      expect(store1.getWatermark('dsh:sess-mem-1')).toBe('dsh2:3:4')
      expect(store1.getDialogue('dsh:sess-mem-1')?.reviewedAt).toBe(1_700_000_099_000)

      // Simulate legacy DB before migration: maintainer rows + manual exclusion row.
      store1.addExcludedSession('legacy-maint-1', 'maintainer')
      store1.addExcludedSession('legacy-maint-2', 'maintainer-retired')
      store1.addExcludedSession('explicit-manual-1', 'manual')
      store1.setKv('migrated_maintainer_exclusions_v1', '')
    } finally {
      store1.close()
    }

    const store2 = new MemorySqliteStore(dbPath)
    try {
      expect(store2.isSessionExcluded('legacy-maint-1')).toBe(false)
      expect(store2.isSessionExcluded('legacy-maint-2')).toBe(false)
      expect(store2.isSessionExcluded('explicit-manual-1')).toBe(true)
    } finally {
      store2.close()
    }
  })
})

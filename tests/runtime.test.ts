import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildMaintainerTools } from '../src/agent/maintainer-tools.ts'
import type { MaintainerDriver, MaintainerTurnRequest, MaintainerTurnResponse } from '../src/agent/session-maintainer.ts'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { buildForegroundMemoryTools } from '../src/runtime/foreground-tools.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'
import { MemoryBudgetError } from '../src/storage/space-fs.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-runtime-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('MemoryRuntime end-to-end (recall, pure-local deeprecall, maintainer tools, rollback, export)', () => {
  it('runs zero-arg recall, pure-local first-hand deeprecall (zero LLM / zero snapshot), maintainer curation, budget enforcement, and rollback', async () => {
    const root = makeTempDir()
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = path.join(root, 'empty-dsh')
    const seenPrompts: string[] = []
    let sessionCounter = 1
    let currentSessionId: string | undefined = 'memory-default-1'

    const settings = normalizeMemorySettings({
      rootDir: root,
      spaces: [{ id: 'default', label: '默认', workspacePrefixes: [], memoryTokenLimit: 300 }],
    })

    const runtime = new MemoryRuntime({
      getSettings: () => settings,
      createMaintainer: ({ paths, store }) => {
        const driver: MaintainerDriver = {
          spaceId: paths.id,
          getSessionId: () => currentSessionId,
          isRunning: () => false,
          async runTurn(req: MaintainerTurnRequest): Promise<MaintainerTurnResponse> {
            seenPrompts.push(req.prompt)
            const tools = buildMaintainerTools({
              paths,
              store,
              getTokenLimit: () => 300,
            })
            const writeBrief = tools.find(t => t.name === 'memory_write_brief')!
            await writeBrief.execute(
              { content: 'Windows 开发环境，公司联调用 devctl。详见 library/company.md。', reason: 'update brief' },
              {} as never,
            )
            fs.writeFileSync(path.join(paths.libraryDir, 'company.md'), '使用 devctl bind-lane 绑定泳道。', 'utf8')
            store.upsertDialogue({
              watermark: 'v1',
              doc: {
                sourceKey: 'antigravity:f8220f1a-538f-4e8a-9744-42b9551e4302',
                harness: 'antigravity',
                sessionId: 'f8220f1a-538f-4e8a-9744-42b9551e4302',
                title: 'sysmonitor eBPF vmlinux 排查',
                cwd: 'C:/work/order',
                updatedAt: 1_700_000_010_000,
                turns: [
                  { role: 'user', text: '帮我检查一下订单泳道 devctl 的配置' },
                  { role: 'assistant', text: '可以先看 library/company.md 里的 devctl bind-lane。' },
                  { role: 'user', text: '顺便看下 vmlinux.h 是不是需要重新生成' },
                  { role: 'assistant', text: '是的，用 bpftool btf dump 生成 vmlinux.h。' },
                ],
              },
            })
            currentSessionId ??= `memory-default-${++sessionCounter}`
            return { sessionId: currentSessionId, reply: '已维护记忆并入库。' }
          },
          async resetSession() {
            currentSessionId = undefined
          },
          async dispose() {},
        }
        return driver
      },
    })

    try {
      // 1. Initial recall() returns empty memory + space paths without calling any model.
      const r0 = runtime.recall()
      expect(r0.memory).toBe('')
      expect(r0.libraryDir).toContain('library')
      expect(seenPrompts).toHaveLength(0)

      // 2. Explicit maintenance invokes the maintainer session and updates MEMORY.md + library/.
      const maint = await runtime.maintainSpace('default', { manual: true })
      expect(maint.ran).toBe(true)
      expect(seenPrompts).toHaveLength(1)

      // 3. Subsequent recall() sees updated MEMORY.md, auto-listed libraryFiles, and L0/L1 libraryEntries.
      const r1 = runtime.recall()
      expect(r1.memory).toContain('devctl')
      expect(r1.libraryFiles).toEqual(['company.md'])
      expect(r1.libraryFileCount).toBe(1)
      expect(r1.libraryEntries).toHaveLength(1)
      expect(r1.libraryEntries[0]!.summary).toContain('devctl bind-lane')

      // 3b. Foreground recall() renders L0 catalog cleanly & deeprecall is 100% pure-local (ZERO maintainer calls, ZERO new snapshots).
      const snapshotsBeforeDeep = runtime.getSpaceStatus('default').snapshots.length
      const fgTools = buildForegroundMemoryTools(runtime)
      const recallTool = fgTools.find(t => t.name === 'recall')!
      const renderedRecall = recallTool.output.render!({} as never, r1 as never)
      expect(renderedRecall[0]!.type === 'text' ? renderedRecall[0]!.text : '').toContain('[Library Index (L0')

      const deepTool = fgTools.find(t => t.name === 'deeprecall')!

      // Search mode: finds both library/company.md section and dialogue hit without invoking maintainer!
      const searchRes = await deepTool.execute({ query: 'devctl' }, {
        agent: { session: { header: { cwd: 'C:/work/order' } } },
      } as never) as { mode: string; text: string }
      expect(searchRes.mode).toBe('search')
      expect(searchRes.text).toContain('library/company.md:L1-L1')
      expect(searchRes.text).toContain('antigravity:f8220f1a-538f-4e8a-9744-42b9551e4302')

      // Search mode with Chinese question & ID prefix + missing extra term (no 0-hit cliff).
      const qRes = await deepTool.execute({ query: '订单泳道怎么绑定？' }, {} as never) as { text: string }
      expect(qRes.text).toContain('library/company.md:L1-L1')
      const idRes = await deepTool.execute({ query: 'f8220f1a vmlinux.h 不存在的词' }, {} as never) as { text: string }
      expect(idRes.text).toContain('antigravity:f8220f1a-538f-4e8a-9744-42b9551e4302')
      expect(idRes.text).toContain('bpftool btf dump')

      // Direct read mode: prefix sourceKey + tail returns verbatim turns directly.
      const readRes = await deepTool.execute({ sourceKey: 'f8220f1a', tail: 2 }, {} as never) as { mode: string; text: string }
      expect(readRes.mode).toBe('read')
      expect(readRes.text).toContain('【用户 · 2】')
      expect(readRes.text).toContain('vmlinux.h')
      expect(readRes.text).toContain('bpftool btf dump')
      expect(readRes.text).not.toContain('【用户 · 1】')

      // List/browse mode: omitting query and sourceKey lists library + dialogues with harness filter.
      const listRes = await deepTool.execute({ harness: 'antigravity', sort: 'longest' }, {} as never) as { mode: string; text: string }
      expect(listRes.mode).toBe('list')
      expect(listRes.text).toContain('antigravity:f8220f1a-538f-4e8a-9744-42b9551e4302')

      // Maintainer was NEVER called during deeprecall and NO junk snapshots were created!
      expect(seenPrompts).toHaveLength(1)
      expect(runtime.getSpaceStatus('default').snapshots.length).toBe(snapshotsBeforeDeep)

      // 4. Hard budget enforced on manual save as well.
      expect(() => runtime.saveMemoryManual('default', '超长记忆内容'.repeat(300))).toThrow(MemoryBudgetError)

      // 5. Rollback restores earlier snapshot cleanly.
      const statusBefore = runtime.getSpaceStatus('default')
      expect(statusBefore.snapshots.length).toBeGreaterThan(0)
      const earliestSnap = statusBefore.snapshots[statusBefore.snapshots.length - 1]!
      runtime.rollbackSnapshot('default', earliestSnap.id)
      expect(runtime.recall().memory).toBe('')

      // 6. Resetting maintainer session does NOT wipe memory files.
      runtime.saveMemoryManual('default', '持久保留的核心记忆')
      await runtime.resetMaintainerSession('default')
      expect(runtime.getSpaceStatus('default').maintainerSessionId).toBeUndefined()
      expect(runtime.recall().memory).toBe('持久保留的核心记忆')
    } finally {
      await runtime.dispose()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })

  it('never blocks foreground recallFresh() or deepRecall() on a slow sync and deduplicates background syncs', async () => {
    const root = makeTempDir()
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = path.join(root, 'empty-dsh')
    const settings = normalizeMemorySettings({ rootDir: root, autoMaintain: false })
    let listCalls = 0
    let releaseSync!: () => void
    const syncGate = new Promise<void>(resolve => { releaseSync = resolve })

    const runtime = new MemoryRuntime({
      getSettings: () => settings,
      getSessionQuery: () => ({
        async listSessions() {
          listCalls++
          await syncGate
          return []
        },
        async readSession() {
          throw new Error('unexpected readSession')
        },
      }),
    })

    try {
      const t0 = Date.now()
      const r = await runtime.recallFresh({ cwd: 'C:/work/demo' })
      const d = await runtime.deepRecall({ query: 'anything', cwd: 'C:/work/demo' })
      const elapsed = Date.now() - t0
      expect(r.space).toBe('default')
      expect(d.mode).toBe('search')
      // Must return immediately without waiting for the blocked syncGate!
      expect(elapsed).toBeLessThan(200)
      // Background sync was kicked off once and deduplicated across both calls.
      expect(listCalls).toBe(1)
    } finally {
      releaseSync()
      await runtime.dispose()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })

  it('filters recall() recent dialogues window to the same workspace, skips trivial acks, and excludes caller session', async () => {
    const root = makeTempDir()
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = path.join(root, 'empty-dsh')
    const settings = normalizeMemorySettings({ rootDir: root, autoMaintain: false })
    const sessions = new Map([
      ['sess-other-proj', {
        header: { id: 'sess-other-proj', createdAt: 1_700_000_000_000, cwd: 'C:/work/proj-a', isSeeded: false },
        title: '别的项目讨论',
        events: [
          { seq: 0, type: 'user/message', time: 1_700_000_001_000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '这是别的项目的事' }] } },
        ],
      }],
      ['sess-same-proj', {
        header: { id: 'sess-same-proj', createdAt: 1_700_000_002_000, cwd: 'C:/work/proj-b', isSeeded: false },
        title: '同项目之前的讨论',
        events: [
          { seq: 0, type: 'user/message', time: 1_700_000_003_000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '把接口参数改成按同目录过滤' }] } },
          { seq: 1, type: 'user/message', time: 1_700_000_004_000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
        ],
      }],
      ['sess-caller', {
        header: { id: 'sess-caller', createdAt: 1_700_000_005_000, cwd: 'C:/work/proj-b', isSeeded: false },
        title: '当前会话',
        events: [
          { seq: 0, type: 'user/message', time: 1_700_000_006_000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '这是当前正在聊的会话' }] } },
        ],
      }],
    ])

    const runtime = new MemoryRuntime({
      getSettings: () => settings,
      getSessionQuery: () => ({
        async listSessions() {
          return [...sessions.values()].map(s => ({ header: s.header as never, live: true, persisted: true }))
        },
        async readSession(id) {
          const entry = sessions.get(String(id))!
          return { session: entry.header as never, inheritedEventCount: 0 as never, events: entry.events as never }
        },
        async readTitle(id) {
          return { title: sessions.get(String(id))?.title }
        },
      }),
    })

    try {
      expect(await runtime.syncDshSessionNow('sess-other-proj', 'C:/work/proj-a')).toBe(true)
      expect(await runtime.syncDshSessionNow('sess-same-proj', 'C:/work/proj-b')).toBe(true)
      expect(await runtime.syncDshSessionNow('sess-caller', 'C:/work/proj-b')).toBe(true)

      // Same-workspace recall excludes proj-a noise AND excludes caller's own session, and skips trivial "继续".
      const scoped = runtime.recall('C:/work/proj-b', undefined, { excludeSessionId: 'sess-caller' })
      expect(scoped.recentDialogues.map(d => d.sourceKey)).toEqual(['dsh:sess-same-proj'])
      expect(scoped.recentDialogues[0]!.lastUserText).toBe('把接口参数改成按同目录过滤')

      // Brand-new unrelated directory receives ZERO recent dialogue noise.
      const clean = runtime.recall('C:/work/brand-new-dir')
      expect(clean.recentDialogues).toEqual([])
    } finally {
      await runtime.dispose()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })

  it('keeps AGENTS.md untouched during runtime.recall() and runtime.getSpaceStatus(), syncing only on explicit workspace registration', async () => {
    const root = makeTempDir()
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = path.join(root, 'empty-dsh')
    const settings = normalizeMemorySettings({ rootDir: root, autoMaintain: false })
    const spaceDir = path.join(root, 'default')
    fs.mkdirSync(spaceDir, { recursive: true })
    const agentsPath = path.join(spaceDir, 'AGENTS.md')
    const legacyGuide = '# Vibe Memory · 默认 (default)\n\n## 工具与命令\nold runtime guide\n'
    fs.writeFileSync(agentsPath, legacyGuide, 'utf8')

    const runtime = new MemoryRuntime({ getSettings: () => settings })
    try {
      runtime.recall()
      runtime.getSpaceStatus('default')
      expect(fs.readFileSync(agentsPath, 'utf8')).toBe(legacyGuide)
      expect(fs.existsSync(path.join(spaceDir, '.meta', 'AGENTS.upstream.md'))).toBe(false)

      await runtime.ensureWorkspacesRegistered()
      expect(fs.readFileSync(agentsPath, 'utf8')).toContain('<!-- vibe-memory:managed:start -->')
    } finally {
      await runtime.dispose()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })

  it('ingests human turns from the maintainer session for deeprecall without triggering a self-wakeup loop', async () => {
    const root = makeTempDir()
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = path.join(root, 'empty-dsh')
    const settings = normalizeMemorySettings({
      rootDir: root,
      autoMaintain: true,
      idleThresholdMinutes: 0,
    })

    const maintSessionId = 'session-live-maintainer'
    const spaceDir = path.join(root, 'default')
    const wakePrompts: string[] = []
    let currentMaintId: string | undefined = maintSessionId

    const runtime = new MemoryRuntime({
      getSettings: () => settings,
      getSessionQuery: () => ({
        async listSessions() {
          return [{
            header: { id: maintSessionId as never, createdAt: 1_700_000_000_000, cwd: spaceDir, isSeeded: false } as never,
            live: true,
            persisted: true,
          }]
        },
        async readSession() {
          return {
            session: { id: maintSessionId as never, createdAt: 1_700_000_000_000, cwd: spaceDir, isSeeded: false } as never,
            inheritedEventCount: 0 as never,
            events: [
              { seq: 0, type: 'user/message', time: 1_700_000_001_000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我会直接跟记忆会话对话，这些不能丢' }] } },
              { seq: 1, type: 'assistant/message', time: 1_700_000_002_000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '收到，只过滤自动唤醒轮。' }] } } },
              { seq: 2, type: 'user/message', time: 1_700_000_003_000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '后台例行维护唤醒。\n当前 MEMORY.md 用量：100 / 1000 tokens。' }] } },
              { seq: 3, type: 'assistant/message', time: 1_700_000_004_000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '无需更新。' }] } } },
            ] as never,
          }
        },
      }),
      createMaintainer: ({ paths, store }) => ({
        spaceId: paths.id,
        getSessionId: () => currentMaintId,
        isRunning: () => false,
        adoptAgent(agent) {
          currentMaintId = String(agent.id)
          store.setKv('maintainer_session_id', currentMaintId)
        },
        async runTurn(req) {
          wakePrompts.push(req.prompt)
          return { sessionId: currentMaintId ?? 'session-new-maintainer', reply: 'ok' }
        },
        async resetSession() {
          currentMaintId = undefined
          store.setKv('maintainer_session_id', '')
        },
        async dispose() {},
      }),
    })

    try {
      // Adopt the live memory session opened inside the space directory (same as real DSH lifecycle).
      expect(runtime.adoptIfMaintainerAgent({
        id: maintSessionId,
        session: { header: { cwd: spaceDir } },
      } as never)).toBe(true)

      // 1. Sync ingests the human turns from the maintainer session (stripping the synthetic wake turn).
      const synced = await runtime.syncSpace('default')
      expect(synced.dshIngested).toBe(1)

      // 2. deeprecall from any coding workspace finds and reads those human turns!
      const dr = await runtime.deepRecall({ query: '直接跟记忆会话对话', cwd: 'C:/work/other-project', noSync: true })
      expect(dr.dialogueHits.map(h => h.sourceKey)).toContain(`dsh:${maintSessionId}`)
      const read = await runtime.deepRecall({ sourceKey: maintSessionId, noSync: true })
      expect(read.text).toContain('我会直接跟记忆会话对话，这些不能丢')
      expect(read.text).not.toContain('后台例行维护唤醒')

      // 3. Auto-maintenance does NOT self-wake on the active maintainer session's own turns!
      const autoRes = await runtime.maintainSpace('default', { manual: false })
      expect(autoRes.ran).toBe(false)
      expect(wakePrompts).toHaveLength(0)

      // 4. After resetting the maintainer session, the retired memory chat stays searchable AND becomes visible to a new maintainer!
      await runtime.resetMaintainerSession('default')
      const afterReset = await runtime.maintainSpace('default', { manual: false })
      expect(afterReset.ran).toBe(true)
      expect(wakePrompts[0]).toContain(`dsh:${maintSessionId}`)
    } finally {
      await runtime.dispose()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })
})

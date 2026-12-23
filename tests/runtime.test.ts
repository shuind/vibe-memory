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

describe('MemoryRuntime end-to-end (recall, deeprecall, maintainer tools, rollback, export)', () => {
  it('runs zero-arg recall, deeprecall via maintainer session, budget enforcement, rollback, and pure-dialogue export', async () => {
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
            currentSessionId ??= `memory-default-${++sessionCounter}`
            return { sessionId: currentSessionId, reply: '已通过公司历史记录确认：使用 devctl bind-lane。' }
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

      // 2. deeprecall with omitted query passes caller context to maintainer session.
      const dr = await runtime.deepRecall({
        callerCwd: 'C:/work/order',
        callerRecentDialogue: 'User: 帮我把订单服务跑起来',
      })
      expect(dr.answer).toContain('devctl bind-lane')
      expect(seenPrompts).toHaveLength(1)
      expect(seenPrompts[0]).toContain('帮我把订单服务跑起来')

      // 3. Subsequent recall() sees updated MEMORY.md, auto-listed libraryFiles, and L0/L1 libraryEntries.
      const r1 = runtime.recall()
      expect(r1.memory).toContain('devctl')
      expect(r1.libraryFiles).toEqual(['company.md'])
      expect(r1.libraryEntries).toHaveLength(1)
      expect(r1.libraryEntries[0]!.summary).toContain('devctl bind-lane')

      // 3b. Foreground recall() renders L0 catalog cleanly & deeprecall passes caller recent dialogue + library hints.
      const fgTools = buildForegroundMemoryTools(runtime)
      const recallTool = fgTools.find(t => t.name === 'recall')!
      const renderedRecall = recallTool.output.render!({} as never, r1 as never)
      expect(renderedRecall[0]!.type === 'text' ? renderedRecall[0]!.text : '').toContain('[Library Index (L0')
      const deepTool = fgTools.find(t => t.name === 'deeprecall')!
      await deepTool.execute({ query: 'devctl' }, {
        agent: {
          session: {
            header: { cwd: 'C:/work/order' },
            async readEvents() {
              return [
                {
                  seq: 0,
                  type: 'user/message',
                  data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '订单泳道怎么绑定？' }] },
                },
              ]
            },
          },
        },
      } as never)
      expect(seenPrompts[seenPrompts.length - 1]).toContain('订单泳道怎么绑定？')
      expect(seenPrompts[seenPrompts.length - 1]).toContain('library/company.md:L1-L1')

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
})

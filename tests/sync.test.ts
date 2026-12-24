import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { MemorySqliteStore } from '../src/storage/sqlite-store.ts'
import { projectDshEventsToDialogue, syncDshSessions, type SessionQueryLike } from '../src/sync/dsh-dialogue.ts'
import { runRegisteredSourceScript } from '../src/sync/script-runner.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-sync-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('pure-dialogue sync (DSH native + agent-written external extractor scripts)', () => {
  it('projects clean DSH user/assistant dialogue and skips subagents and excluded maintainer sessions', async () => {
    const dir = makeTempDir()
    const store = new MemorySqliteStore(path.join(dir, 'state.sqlite'))
    store.addExcludedSession('maintainer-1', 'maintainer')

    const header = (id: string, origin?: 'subagent'): SessionHeader => ({
      id: id as SessionId,
      createdAt: 1_700_000_000_000,
      cwd: 'C:/work/demo',
      isSeeded: false,
      ...(origin !== undefined ? { origin } : {}),
    } as SessionHeader)

    const events = [
      {
        seq: 0,
        type: 'user/message',
        time: 1_700_000_001_000,
        data: { role: 'user', source: { kind: 'tool-registry' }, content: [{ type: 'text', text: 'injected noise' }] },
      },
      {
        seq: 1,
        type: 'user/message',
        time: 1_700_000_002_000,
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我查一下部署脚本' }] },
      },
      {
        seq: 2,
        type: 'assistant/message',
        time: 1_700_000_003_000,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'hidden thinking' },
              { type: 'tool-call', id: 'tc1', name: 'read', arguments: '{}' },
              { type: 'text', text: '部署脚本在 scripts/deploy.sh。' },
            ],
          },
        },
      },
    ] as unknown as SessionEvent[]

    const doc = projectDshEventsToDialogue(header('s-main'), events, '部署排查')
    expect(doc.turns).toEqual([
      { role: 'user', text: '帮我查一下部署脚本', timestamp: 1_700_000_002_000 },
      { role: 'assistant', text: '部署脚本在 scripts/deploy.sh。', timestamp: 1_700_000_003_000 },
    ])

    const query: SessionQueryLike = {
      async listSessions() {
        return [
          { header: header('s-main'), live: false, persisted: true },
          { header: header('s-sub', 'subagent'), live: false, persisted: true },
          { header: header('maintainer-1'), live: false, persisted: true },
        ]
      },
      async readSession(id) {
        return {
          session: header(String(id)),
          inheritedEventCount: 0 as never,
          events,
        }
      },
      async readTitle() {
        return { title: '部署排查' }
      },
    }

    try {
      const r1 = await syncDshSessions(query, store)
      expect(r1.ingested).toBe(1)
      expect(r1.errors).toEqual([])
      expect(store.getDialogue('dsh:s-main')?.turns).toHaveLength(2)
      expect(store.getDialogue('dsh:s-sub')).toBeUndefined()
      expect(store.getDialogue('dsh:maintainer-1')).toBeUndefined()

      // Second sync skips unchanged watermark cleanly.
      const r2 = await syncDshSessions(query, store)
      expect(r2.ingested).toBe(0)
      expect(r2.skipped).toBeGreaterThanOrEqual(3)
    } finally {
      store.close()
    }
  })

  it('executes an agent-registered external extractor script and passes watermarks', async () => {
    const dir = makeTempDir()
    const sourcesDir = path.join(dir, '.meta', 'sources')
    fs.mkdirSync(sourcesDir, { recursive: true })
    const scriptFile = path.join(sourcesDir, 'custom-harness.mjs')
    fs.writeFileSync(scriptFile, `
import fs from 'node:fs'
const wm = JSON.parse(fs.readFileSync(process.env.DSH_MEMORY_WATERMARKS_FILE, 'utf8'))
if (wm['custom:ext-1'] !== 'mtime:100') {
  console.log(JSON.stringify({
    sessionId: 'ext-1',
    title: 'External Harness Session',
    cwd: '/work/app',
    rawPath: '/tmp/ext-1.jsonl',
    updatedAt: 1700000005000,
    watermark: 'mtime:100',
    turns: [
      { role: 'user', text: 'How to start redis?' },
      { role: 'assistant', text: 'Run docker compose up -d redis.' }
    ]
  }))
}
`, 'utf8')

    const store = new MemorySqliteStore(path.join(dir, '.meta', 'state.sqlite'))
    try {
      const src = store.registerSource({
        name: 'custom',
        scriptPath: '.meta/sources/custom-harness.mjs',
      })
      const first = await runRegisteredSourceScript(src, dir, store)
      expect(first.error).toBeUndefined()
      expect(first.ingested).toBe(1)

      const saved = store.getDialogue('custom:ext-1')
      expect(saved?.turns).toHaveLength(2)
      expect(saved?.rawPath).toBe('/tmp/ext-1.jsonl')

      // Second run receives watermark and emits nothing new.
      const second = await runRegisteredSourceScript(src, dir, store)
      expect(second.error).toBeUndefined()
      expect(second.ingested).toBe(0)
    } finally {
      store.close()
    }
  })

  it('skips readSession() for unchanged cold persisted DSH sessions via disk stat watermark and preserves reviewed_at on watermark upgrade', async () => {
    const dir = makeTempDir()
    const dshHome = path.join(dir, '.dsh')
    const coldDir = path.join(dshHome, 'sessions', '--C-work-demo--', 's-cold')
    const emptyDir = path.join(dshHome, 'sessions', '--C-work-demo--', 's-empty')
    const liveDir = path.join(dshHome, 'sessions', '--C-work-demo--', 's-live')
    fs.mkdirSync(coldDir, { recursive: true })
    fs.mkdirSync(emptyDir, { recursive: true })
    fs.mkdirSync(liveDir, { recursive: true })
    fs.writeFileSync(path.join(coldDir, 'session.v4.jsonl.zstd'), 'cold-payload-v1', 'utf8')
    fs.writeFileSync(path.join(emptyDir, 'session.v4.jsonl.zstd'), 'empty-payload-v1', 'utf8')
    fs.writeFileSync(path.join(liveDir, 'session.v4.jsonl.zstd'), 'live-payload-v1', 'utf8')

    const store = new MemorySqliteStore(path.join(dir, 'state.sqlite'))
    const header = (id: string): SessionHeader => ({
      id: id as SessionId,
      createdAt: 1_700_000_000_000,
      cwd: 'C:/work/demo',
      isSeeded: false,
    } as SessionHeader)

    const coldEvents = [
      { seq: 0, type: 'user/message', time: 1_700_000_001_000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '冷会话问题' }] } },
    ] as unknown as SessionEvent[]
    const liveEvents = [
      { seq: 0, type: 'user/message', time: 1_700_000_002_000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '活跃会话问题' }] } },
    ] as unknown as SessionEvent[]

    // Pre-seed s-cold with legacy seq watermark AND reviewed_at to verify upgrade preserves reviewed_at.
    store.upsertDialogue({
      watermark: 'dsh2:0:1',
      doc: {
        sourceKey: 'dsh:s-cold',
        harness: 'dsh',
        sessionId: 's-cold',
        title: '冷会话问题',
        cwd: 'C:/work/demo',
        updatedAt: 1_700_000_001_000,
        turns: [{ role: 'user', text: '冷会话问题' }],
      },
    })
    store.markReviewed(['dsh:s-cold'], 1_700_000_999_000)

    const readCalls: string[] = []
    const query: SessionQueryLike = {
      async listSessions() {
        return [
          { header: header('s-cold'), live: false, persisted: true },
          { header: header('s-empty'), live: false, persisted: true },
          { header: header('s-live'), live: true, persisted: true },
        ]
      },
      async readSession(id) {
        const sid = String(id)
        readCalls.push(sid)
        if (sid === 's-cold') return { session: header(sid), inheritedEventCount: 0 as never, events: coldEvents }
        if (sid === 's-empty') return { session: header(sid), inheritedEventCount: 0 as never, events: [] }
        return { session: header(sid), inheritedEventCount: 0 as never, events: liveEvents }
      },
    }

    try {
      // Pass 1: upgrades s-cold watermark in-place (preserving reviewed_at), records empty_wm for s-empty, ingests s-live.
      const r1 = await syncDshSessions(query, store, { dshHome })
      expect(readCalls.sort()).toEqual(['s-cold', 's-empty', 's-live'])
      expect(r1.ingested).toBe(1) // only s-live ingested
      expect(store.getDialogue('dsh:s-cold')?.reviewedAt).toBe(1_700_000_999_000)
      expect(store.getWatermark('dsh:s-cold')?.startsWith('dsh2-disk:')).toBe(true)

      // Pass 2: unchanged cold persisted sessions (both s-cold and s-empty) NEVER call readSession()!
      readCalls.length = 0
      const r2 = await syncDshSessions(query, store, { dshHome })
      expect(readCalls).toEqual(['s-live'])
      expect(r2.ingested).toBe(0)
    } finally {
      store.close()
    }
  })

  it('strips synthetic plugin wake and legacy deeprecall turns while preserving real human dialogue in memory sessions', () => {
    const header: SessionHeader = {
      id: 'sess-mem-vibe' as SessionId,
      createdAt: 1_700_000_000_000,
      cwd: 'C:/Users/demo/.dsh/memories/default',
      isSeeded: false,
    } as SessionHeader

    const events = [
      {
        seq: 0,
        type: 'user/message',
        time: 1_700_000_001_000,
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '后台例行维护唤醒。\n当前 MEMORY.md 用量：500 / 1000 tokens。' }] },
      },
      {
        seq: 1,
        type: 'assistant/message',
        time: 1_700_000_002_000,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '已静默检查，无需改动。' }] } },
      },
      {
        seq: 2,
        type: 'user/message',
        time: 1_700_000_010_000,
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '有些属于项目的记忆，但也能抽出思想' }] },
      },
      {
        seq: 3,
        type: 'assistant/message',
        time: 1_700_000_012_000,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '明白，原例留在 library/ 项目文件里，思想提进 MEMORY.md。' }] } },
      },
      {
        seq: 4,
        type: 'user/message',
        time: 1_700_000_050_000,
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '[来自当前会话的 deeprecall 请求]\n需要回忆：sysmonitor' }] },
      },
      {
        seq: 5,
        type: 'assistant/message',
        time: 1_700_000_055_000,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '旧版二手转述结果。' }] } },
      },
      {
        seq: 6,
        type: 'user/message',
        time: 1_700_000_090_000,
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '手动触发维护。\n当前 MEMORY.md 用量：600 / 1000 tokens。' }] },
      },
      {
        seq: 7,
        type: 'assistant/message',
        time: 1_700_000_095_000,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '手动维护完毕。' }] } },
      },
    ] as unknown as SessionEvent[]

    const doc = projectDshEventsToDialogue(header, events, '后台例行维护唤醒。')
    expect(doc.title).toBeUndefined()
    expect(doc.turns).toEqual([
      { role: 'user', text: '有些属于项目的记忆，但也能抽出思想', timestamp: 1_700_000_010_000 },
      { role: 'assistant', text: '明白，原例留在 library/ 项目文件里，思想提进 MEMORY.md。', timestamp: 1_700_000_012_000 },
    ])
    // Synthetic wake events at 1_700_000_095_000 must NOT advance updatedAt!
    expect(doc.updatedAt).toBe(1_700_000_012_000)

    // Session with ONLY synthetic wake turns projects to 0 turns (naturally skipped on sync).
    const wakeOnly = projectDshEventsToDialogue(header, events.slice(0, 2))
    expect(wakeOnly.turns).toEqual([])
  })
})

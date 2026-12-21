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
})

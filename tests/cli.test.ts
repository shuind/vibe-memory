import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli/index.ts'
import { decompressConcatenatedZstd, syncDshSessionsFromDisk } from '../src/sync/dsh-disk.ts'
import { MemorySqliteStore } from '../src/storage/sqlite-store.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-mem-cli-'))
  tempDirs.push(dir)
  return dir
}

async function captureCli(argv: string[], envPatch: Record<string, string>): Promise<{ code: number; stdout: string }> {
  const prevEnv: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(envPatch)) {
    prevEnv[k] = process.env[k]
    process.env[k] = v
  }
  const chunks: string[] = []
  const origWrite = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: unknown) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'))
    return true
  }) as typeof process.stdout.write
  try {
    const code = await runCli(argv)
    return { code, stdout: chunks.join('') }
  } finally {
    process.stdout.write = origWrite
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('harness-agnostic vibe-memory CLI & standalone DSH v4 disk sync', () => {
  it('keeps CLI JSON and rendered catalogs consistent when the current project sorts past the display limit', async () => {
    const dir = makeTempDir()
    const env = { VIBE_MEMORY_ROOT: dir, VIBE_MEMORY_CONFIG: path.join(dir, 'config.json'), DSH_HOME: path.join(dir, 'empty') }
    const library = path.join(dir, 'default', 'library')
    fs.mkdirSync(library, { recursive: true })
    for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(library, `${i}.md`), '普通资料')
    fs.writeFileSync(path.join(library, 'zzz.md'), '---\nworkspaces: ["C:/work/alpha"]\n---\n## 窗口\n最近几条对话要限定在同目录。')
    const flags = ['--cwd', 'C:/work/alpha/src', '--no-sync']
    const recall = await captureCli(['recall', ...flags], env)
    expect(recall.stdout).toContain('showing 60 of 61 files')
    expect(recall.stdout).toContain('Outline: L4 窗口')
    const deep = await captureCli(['deeprecall', '为什么最近几条对话只看同目录？', ...flags, '--json'], env)
    const json = JSON.parse(deep.stdout)
    expect(json.libraryFileCount).toBe(61)
    expect(json.libraryFiles).toHaveLength(60)
    expect(json.libraryFiles).toContain('zzz.md')
    expect(json.libraryEntries[0].path).toBe('zzz.md')
    expect(json.libraryHits[0]).toMatchObject({ path: 'zzz.md', startLine: 4, endLine: 5, matchedWorkspace: true })
  })

  it('decodes multi-frame concatenated zstd DSH v4 logs and syncs pure dialogues from disk', () => {
    const dir = makeTempDir()
    const dshHome = path.join(dir, '.dsh')
    const sessDir = path.join(dshHome, 'sessions', '--C-work-demo--', 'session-disk-1')
    fs.mkdirSync(sessDir, { recursive: true })

    // Simulate real DSH v4 concatenated zstd frames (header frame + 2 event frames).
    const f1 = zstdCompressSync(Buffer.from(
      `${JSON.stringify({ type: 'session', version: 4, id: 'session-disk-1', createdAt: 1_700_000_000_000, cwd: 'C:/work/demo', isSeeded: false })}\n`,
      'utf8',
    ))
    const f2 = zstdCompressSync(Buffer.from(
      `${JSON.stringify({ seq: 0, type: 'user/message', time: 1_700_000_001_000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '为什么要去掉系统提示词注入？' }] } })}\n`,
      'utf8',
    ))
    const f3 = zstdCompressSync(Buffer.from(
      `${JSON.stringify({ seq: 1, type: 'assistant/message', time: 1_700_000_002_000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '全走 AGENTS.md，任意 Harness 原生一致。' }] } } })}\n`,
      'utf8',
    ))
    const combined = Buffer.concat([f1, f2, f3])
    expect(decompressConcatenatedZstd(combined).toString('utf8')).toContain('全走 AGENTS.md')

    fs.writeFileSync(path.join(sessDir, 'session.v4.jsonl.zstd'), combined)

    const store = new MemorySqliteStore(path.join(dir, 'state.sqlite'))
    try {
      const r1 = syncDshSessionsFromDisk(store, { dshHome })
      expect(r1.ingested).toBe(1)
      expect(r1.errors).toEqual([])
      const dlg = store.getDialogue('dsh:session-disk-1')
      expect(dlg?.turns).toHaveLength(2)
      expect(dlg?.turns[0]!.role).toBe('user')
      expect(dlg?.turns[1]!.text).toContain('AGENTS.md')

      // Second sync skips unchanged size/mtime watermark cleanly.
      const r2 = syncDshSessionsFromDisk(store, { dshHome })
      expect(r2.ingested).toBe(0)
      expect(r2.skipped).toBeGreaterThanOrEqual(1)
    } finally {
      store.close()
    }
  })

  it('supports init, AGENTS.md preservation, write-brief, recall, deeprecall (Way A), dialogues, and snapshots rollback', async () => {
    const dir = makeTempDir()
    const memRoot = path.join(dir, 'memories')
    const cfgPath = path.join(dir, 'config.json')
    const dshHome = path.join(dir, 'empty-dsh')
    const env = {
      VIBE_MEMORY_ROOT: memRoot,
      VIBE_MEMORY_CONFIG: cfgPath,
      DSH_HOME: dshHome,
    }

    // 1. init creates config + space + AGENTS.md
    const initRes = await captureCli(['init', '--json'], env)
    expect(initRes.code).toBe(0)
    const agentsPath = path.join(memRoot, 'default', 'AGENTS.md')
    expect(fs.existsSync(agentsPath)).toBe(true)

    // User customizes AGENTS.md -> subsequent init without --refresh-guide must NOT overwrite it.
    fs.writeFileSync(agentsPath, '# Custom User Vibe Guide\n', 'utf8')
    await captureCli(['init'], env)
    expect(fs.readFileSync(agentsPath, 'utf8')).toBe('# Custom User Vibe Guide\n')

    // 2. write-brief saves MEMORY.md with snapshot, rejects over-budget writes.
    const briefFile = path.join(dir, 'brief.md')
    fs.writeFileSync(briefFile, '第一性：极简、高可用，推断而非光总结。', 'utf8')
    const wbRes = await captureCli(['write-brief', '--file', briefFile, '--reason', 'initial vibe'], env)
    expect(wbRes.code).toBe(0)
    expect(wbRes.stdout).toContain('Saved MEMORY.md')

    const tooLong = path.join(dir, 'too-long.md')
    fs.writeFileSync(tooLong, '很长的记忆内容'.repeat(600), 'utf8')
    await expect(captureCli(['write-brief', '--file', tooLong], env)).rejects.toThrow(/exceeds budget/)

    // 3. recall lists MEMORY.md + L0 library summaries + L1 outline for matched current project.
    fs.writeFileSync(
      path.join(memRoot, 'default', 'library', '工程建模.md'),
      '# 工程建模｜边界清晰可推演\n\n## 分层原则\n边界清晰。\n',
      'utf8',
    )
    fs.mkdirSync(path.join(memRoot, 'default', 'library', '项目'), { recursive: true })
    fs.writeFileSync(
      path.join(memRoot, 'default', 'library', '项目', 'vibe-memory.md'),
      '---\nsummary: 跨 Harness 极简记忆系统\nworkspaces: ["C:/work/vibe-memory"]\n---\n# Vibe Memory\n\n## AGENTS.md 融合\n保留自定义区块。\n',
      'utf8',
    )
    const recallRes = await captureCli(['recall', '--cwd', 'C:/work/vibe-memory'], env)
    expect(recallRes.stdout).toContain('第一性：极简、高可用')
    expect(recallRes.stdout).toContain('[Current Project in library/]')
    expect(recallRes.stdout).toContain('项目/vibe-memory.md')
    expect(recallRes.stdout).toContain('Outline: L7 AGENTS.md 融合')
    expect(recallRes.stdout).toContain('工程建模.md')
    expect(recallRes.stdout).toContain('边界清晰可推演')

    // 4. Register external source -> recall auto-syncs & surfaces the live Recent Dialogues sliding window!
    const srcScript = path.join(memRoot, 'default', '.meta', 'sources', 'demo.mjs')
    fs.writeFileSync(srcScript, `
      console.log(JSON.stringify({
        sessionId: 's1',
        title: '任意 Harness 架构讨论',
        cwd: 'C:/work/vibe-memory',
        updatedAt: 1700000009000,
        watermark: 'v1',
        turns: [
          { role: 'user', text: '全走 AGENTS.md 不要注入系统提示词' },
          { role: 'assistant', text: '明白，所有 Harness 统一读 AGENTS.md + CLI。' },
          { role: 'user', text: '加个窗口 显示最近几条对话' },
          { role: 'assistant', text: '好的，默认同目录过滤。' },
          { role: 'user', text: 'ok' }
        ]
      }))
    `, 'utf8')
    await captureCli(['sources', 'register', 'demo', '.meta/sources/demo.mjs'], env)
    const runRes = await captureCli(['sources', 'run', 'demo'], env)
    expect(runRes.stdout).toContain('"ingested": 1')

    // Same workspace matches & skips trivial trailing "ok" to show the substantive last user turn.
    const recallSameCwd = await captureCli(['recall', '--cwd', 'C:/work/vibe-memory/sub', '--no-sync'], env)
    expect(recallSameCwd.stdout).toContain('[Recent Dialogues (same workspace, last 1)]')
    expect(recallSameCwd.stdout).toContain('demo:s1')
    expect(recallSameCwd.stdout).toContain('加个窗口 显示最近几条对话')

    // Unrelated workspace gets ZERO unrelated recent dialogues.
    const recallOtherCwd = await captureCli(['recall', '--cwd', 'C:/work/unrelated-project', '--no-sync'], env)
    expect(recallOtherCwd.stdout).not.toContain('[Recent Dialogues')

    // Explicit --all-recent still surfaces cross-directory sessions on demand.
    const recallAllRecent = await captureCli(['recall', '--cwd', 'C:/work/unrelated-project', '--all-recent', '--no-sync'], env)
    expect(recallAllRecent.stdout).toContain('[Recent Dialogues (last 1 across harnesses)]')
    expect(recallAllRecent.stdout).toContain('demo:s1')

    const recallNoRecent = await captureCli(['recall', '--cwd', 'C:/work/vibe-memory', '--recent', '0', '--no-sync'], env)
    expect(recallNoRecent.stdout).not.toContain('[Recent Dialogues')

    const deepRes = await captureCli(['deeprecall', 'AGENTS.md', '--cwd', 'C:/work/vibe-memory'], env)
    expect(deepRes.stdout).toContain('[Library & Archive Matches (1)]')
    expect(deepRes.stdout).toContain('library/项目/vibe-memory.md:L7-L8 [current project] | AGENTS.md 融合')
    expect(deepRes.stdout).toContain('[Pure Dialogue Matches (1)]')
    expect(deepRes.stdout).toContain('demo:s1')
    expect(deepRes.stdout).toContain('[same workspace]')

    // deeprecall direct verbatim read via --source-key (supports sessionId/prefix) + --tail
    const deepReadTail = await captureCli(['deeprecall', '--source-key', 's1', '--tail', '2', '--no-sync'], env)
    expect(deepReadTail.stdout).toContain('[Deep Recall · Dialogue ·')
    expect(deepReadTail.stdout).toContain('demo:s1')
    expect(deepReadTail.stdout).toContain('好的，默认同目录过滤。')
    expect(deepReadTail.stdout).not.toContain('全走 AGENTS.md')

    // deeprecall browse/list mode (no query, no --source-key) with --harness and --sort
    const deepList = await captureCli(['deeprecall', '--harness', 'demo', '--sort', 'longest', '--no-sync'], env)
    expect(deepList.stdout).toContain('[Deep Recall · Browse ·')
    expect(deepList.stdout).toContain('demo:s1')

    const readRes = await captureCli(['dialogues', 'read', 'demo:s1'], env)
    expect(readRes.stdout).toContain('【用户 · 1】')
    expect(readRes.stdout).toContain('全走 AGENTS.md')

    const readTailRes = await captureCli(['dialogues', 'read', 's1', '--tail', '2'], env)
    expect(readTailRes.stdout).toContain('【助手 · 2】')
    expect(readTailRes.stdout).not.toContain('【用户 · 1】')

    // 5. Snapshots list + rollback restores empty MEMORY.md cleanly while keeping custom AGENTS.md.
    const snapList = await captureCli(['snapshots', 'list', '--json'], env)
    const snaps = (JSON.parse(snapList.stdout) as { snapshots: Array<{ id: number }> }).snapshots
    expect(snaps.length).toBeGreaterThan(0)
    await captureCli(['snapshots', 'rollback', String(snaps[snaps.length - 1]!.id)], env)
    expect(fs.readFileSync(path.join(memRoot, 'default', 'MEMORY.md'), 'utf8')).toBe('')
    expect(fs.readFileSync(agentsPath, 'utf8')).toBe('# Custom User Vibe Guide\n')
  })

  it('never modifies AGENTS.md or creates disk state during read-only CLI commands; only init upgrades AGENTS.md', async () => {
    const dir = makeTempDir()
    const memRoot = path.join(dir, 'memories')
    const cfgPath = path.join(dir, 'config.json')
    const dshHome = path.join(dir, 'empty-dsh')
    const env = {
      VIBE_MEMORY_ROOT: memRoot,
      VIBE_MEMORY_CONFIG: cfgPath,
      DSH_HOME: dshHome,
    }

    // 1. Read-only commands on an uninitialized space create ZERO directories or files.
    const coldRecall = await captureCli(['recall', '--no-sync'], env)
    expect(coldRecall.code).toBe(0)
    const coldDeep = await captureCli(['deeprecall', '--no-sync', 'anything'], env)
    expect(coldDeep.code).toBe(0)
    expect(coldDeep.stdout).toContain('Query: anything')
    const coldDeepRead = await captureCli(['deeprecall', '--source-key', 'anything', '--no-sync'], env)
    expect(coldDeepRead.code).toBe(0)
    expect(coldDeepRead.stdout).toContain('Dialogue Not Found')
    const coldSnaps = await captureCli(['snapshots', 'list', '--json'], env)
    expect(JSON.parse(coldSnaps.stdout)).toEqual({ snapshots: [] })
    const coldDlgs = await captureCli(['dialogues', 'list', '--json'], env)
    expect((JSON.parse(coldDlgs.stdout) as { count: number }).count).toBe(0)
    const coldSources = await captureCli(['sources', 'list'], env)
    expect((JSON.parse(coldSources.stdout) as { sources: unknown[] }).sources).toEqual([])
    expect(fs.existsSync(memRoot)).toBe(false)

    // 2. Seed an older legacy AGENTS.md + legacy state.sqlite (with old dialogues_fts table):
    //    read-only commands must NEVER migrate the DB (drop dialogues_fts / VACUUM) or rewrite AGENTS.md.
    const spaceDir = path.join(memRoot, 'default')
    fs.mkdirSync(path.join(spaceDir, '.meta'), { recursive: true })
    const agentsPath = path.join(spaceDir, 'AGENTS.md')
    const upstreamPath = path.join(spaceDir, '.meta', 'AGENTS.upstream.md')
    const dbPath = path.join(spaceDir, '.meta', 'state.sqlite')
    const legacyGuide = '# Vibe Memory · 默认 (default)\n\n## 工具与命令\nold version guide\n'
    fs.writeFileSync(agentsPath, legacyGuide, 'utf8')
    const seedStore = new MemorySqliteStore(dbPath)
    seedStore.close()
    const legacyRawDb = new DatabaseSync(dbPath)
    legacyRawDb.exec("CREATE TABLE dialogues_fts(body TEXT); INSERT INTO dialogues_fts VALUES ('legacy');")
    legacyRawDb.close()
    const dbStatBefore = fs.statSync(dbPath)

    await captureCli(['snapshots', 'list'], env)
    await captureCli(['recall', '--no-sync'], env)
    await captureCli(['deeprecall', 'test', '--no-sync'], env)
    await captureCli(['dialogues', 'list'], env)
    await captureCli(['sources', 'list'], env)

    const dbStatAfterReadOnly = fs.statSync(dbPath)
    expect(dbStatAfterReadOnly.size).toBe(dbStatBefore.size)
    expect(dbStatAfterReadOnly.mtimeMs).toBe(dbStatBefore.mtimeMs)
    const verifyLegacyDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const ftsRow = verifyLegacyDb.prepare("SELECT name FROM sqlite_master WHERE name = 'dialogues_fts'").get()
      expect(ftsRow).toBeDefined()
    } finally {
      verifyLegacyDb.close()
    }

    // Even syncing recall must NOT touch AGENTS.md.
    await captureCli(['recall'], env)
    expect(fs.readFileSync(agentsPath, 'utf8')).toBe(legacyGuide)
    expect(fs.existsSync(upstreamPath)).toBe(false)

    // 3. Explicit `vibe-memory init` upgrades/migrates AGENTS.md cleanly.
    const initRes = await captureCli(['init', '--json'], env)
    expect(initRes.code).toBe(0)
    expect((JSON.parse(initRes.stdout) as { initialized: Array<{ guideStatus: string }> }).initialized[0]!.guideStatus).toBe('migrated')
    expect(fs.readFileSync(agentsPath, 'utf8')).toContain('<!-- vibe-memory:managed:start -->')
  })
})

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import {
  formatLibraryRecallBlocks,
  formatLibrarySearchHits,
  indexLibraryEntries,
  scoreWorkspaceMatch,
  searchSpaceMarkdown,
} from '../src/storage/library-index.ts'
import { ensureSpaceLayout, resolveSpacePaths } from '../src/storage/space-fs.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-mem-libidx-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('library-index (progressive L0/L1 catalog, cwd workspace matching, section search)', () => {
  it('treats an explicit workspace as a one-way binding, not a hint or a name alias', () => {
    const score = (cwd: string) => scoreWorkspaceMatch('项目/alpha.md', ['C:/work/alpha', 'D:/work/second'], cwd)
    expect(score('C:/work/alpha')).toBeGreaterThanOrEqual(100)
    expect(score('D:/work/second/src')).toBeGreaterThanOrEqual(100)
    for (const cwd of ['C:/work', 'C:/work/alpha-copy', 'D:/other/alpha', 'D:/other/alpha-fork']) {
      expect(score(cwd)).toBe(0)
    }
    expect(scoreWorkspaceMatch('alpha.md', ['~'], path.join(os.homedir(), 'alpha'))).toBe(0)
  })

  it('recognizes a declared source path in legacy notes, not examples, arbitrary references or parents', () => {
    const settings = normalizeMemorySettings({ rootDir: makeTempDir() })
    const paths = resolveSpacePaths(settings, settings.spaces[0]!)
    ensureSpaceLayout(paths)
    const repo = 'Desktop/cli/dsh-memory'
    const cwd = path.join(os.homedir(), repo, 'src')
    const source = `源码在 \`${repo}\`。`
    fs.writeFileSync(path.join(paths.libraryDir, 'vibe-memory.md'), `# Vibe Memory\n## 名字改到哪一层\n${source}`)
    fs.writeFileSync(path.join(paths.libraryDir, 'other.md'), `调用 \`${repo}\`\n\n\`\`\`md\n${source}\n\`\`\``)
    fs.writeFileSync(path.join(paths.libraryDir, 'bound.md'), `---\nworkspaces: ["~/another"]\n---\n${source}`)
    fs.writeFileSync(path.join(paths.libraryDir, 'broad.md'), '源码在 `Desktop/cli`。')
    const current = (dir: string) => indexLibraryEntries(paths, { cwd: dir }).filter(e => e.matchedWorkspace).map(e => e.path)
    expect(current(cwd)).toEqual(['vibe-memory.md'])
    expect(current(path.join(os.homedir(), 'Desktop/cli'))).toEqual([])
    expect(current(path.join(os.homedir(), `${repo}-fork`))).toEqual([])
    expect(searchSpaceMarkdown(paths, '名字', { cwd })[0]!.matchedWorkspace).toBe(true)
  })

  it('ranks the answer to a Chinese question over project-name and partial overlaps', () => {
    const settings = normalizeMemorySettings({ rootDir: makeTempDir() })
    const paths = resolveSpacePaths(settings, settings.spaces[0]!)
    ensureSpaceLayout(paths)
    fs.writeFileSync(path.join(paths.libraryDir, 'vibe-memory.md'), [
      '# Vibe Memory',
      '## 名字改到哪一层',
      'vibe-memory 改名记录。此版本已包含同目录过滤。',
      '## 刚聊完，什么该跟过来？',
      '想显示最近几条对话，又觉得可能完全无关，最终选了同目录过滤。',
    ].join('\n'))
    fs.writeFileSync(path.join(paths.libraryDir, 'other.md'), '## 为什么要升级？\n调整了目录。')
    for (const query of ['为什么最近几条对话只看同目录？', 'vibe-memory 为什么最近几条对话只看同目录？', '最近几条']) {
      const hits = searchSpaceMarkdown(paths, query, { limit: 1 })
      expect(hits[0]).toMatchObject({ path: 'vibe-memory.md', startLine: 4, endLine: 5 })
    }
    expect(searchSpaceMarkdown(paths, '为什么要拆分数据库？')).toEqual([])
  })

  it('limits output only after considering late library and archive files', () => {
    const settings = normalizeMemorySettings({ rootDir: makeTempDir() })
    const paths = resolveSpacePaths(settings, settings.spaces[0]!)
    ensureSpaceLayout(paths)
    for (let i = 0; i < 120; i++) {
      fs.writeFileSync(path.join(paths.libraryDir, `${i}.md`), '普通资料')
      if (i < 60) fs.writeFileSync(path.join(paths.archiveDir, `${i}.md`), '旧资料')
    }
    const cwd = 'C:/work/alpha'
    fs.writeFileSync(path.join(paths.libraryDir, 'zzz.md'), '---\nworkspaces: ["C:/work/alpha"]\n---\n## 泳道部署\n### 运行\nlate-marker')
    fs.writeFileSync(path.join(paths.archiveDir, 'zzz.md'), 'late-marker')
    const entries = indexLibraryEntries(paths, { cwd })
    expect(entries).toHaveLength(60)
    expect(entries[0]).toMatchObject({ path: 'zzz.md', matchedWorkspace: true })
    expect(indexLibraryEntries(paths, { cwd, maxItems: 1 })).toEqual(entries.slice(0, 1))
    expect(searchSpaceMarkdown(paths, 'late-marker', { cwd }).map(h => h.scope)).toEqual(['library', 'archive'])
    expect(searchSpaceMarkdown(paths, 'late-marker', { includeArchive: false })).toHaveLength(1)
    expect(searchSpaceMarkdown(paths, '泳道部署')[0]).toMatchObject({ startLine: 4, heading: '泳道部署' })
  })

  it('extracts L0 summaries from frontmatter, H1 subtitles, redundant-H1 lead sentences, and ignores code-fence headings', () => {
    const root = makeTempDir()
    const settings = normalizeMemorySettings({ rootDir: root })
    const paths = resolveSpacePaths(settings, settings.spaces[0]!)
    ensureSpaceLayout(paths)
    fs.mkdirSync(path.join(paths.libraryDir, '项目'), { recursive: true })

    // 1. Explicit frontmatter summary + workspaces (multiline list)
    fs.writeFileSync(
      path.join(paths.libraryDir, '项目', 'vibe-memory.md'),
      [
        '---',
        'summary: 跨 Harness 记忆插件：零注入 AGENTS.md 与 zstd 纯对话库',
        'workspaces:',
        '  - C:/work/cli/dsh-memory',
        '---',
        '# Vibe Memory｜能和维护记忆的人接着聊',
        '',
        '## 架构取舍',
        '```md',
        '## 假标题不要出现在大纲里',
        '```',
        '正文说明。',
        '',
        '## AGENTS.md 融合机制',
        '保留自定义区块。',
      ].join('\n'),
      'utf8',
    )

    // 2. No frontmatter, H1 with `｜` subtitle matching stem -> concise subtitle only
    fs.writeFileSync(
      path.join(paths.libraryDir, '工程建模.md'),
      '# 工程建模｜能讲到自己敢改\n\n## 底层必须讲透\n不能糊弄。\n',
      'utf8',
    )

    // 3. No frontmatter, H1 identical to filename stem -> falls back to lead sentence
    fs.writeFileSync(
      path.join(paths.libraryDir, '判断的来路.md'),
      '# 判断的来路\n\n能简单说清楚的就讲，需要感受的简明复现场景。\n\n## 反问还不是判词\n正文。\n',
      'utf8',
    )

    // 4. No frontmatter, project file matched implicitly via stem prefix `dsh-codex` -> `dsh-codex-harness`
    fs.writeFileSync(
      path.join(paths.libraryDir, '项目', 'DSH-Codex.md'),
      '# DSH 的 Codex 插件｜配置哪一层，用户从哪儿碰到它\n\n## 两个仓库分工\nC-H 与 C-C。\n',
      'utf8',
    )

    // Case A: Inside C:/work/cli/dsh-memory -> matches vibe-memory.md via frontmatter workspaces!
    const entriesA = indexLibraryEntries(paths, { cwd: 'C:/work/cli/dsh-memory/src' })
    const vm = entriesA.find(e => e.path === '项目/vibe-memory.md')!
    expect(vm.matchedWorkspace).toBe(true)
    expect(vm.summary).toBe('跨 Harness 记忆插件：零注入 AGENTS.md 与 zstd 纯对话库')
    expect(vm.headings).toEqual(['L8 架构取舍', 'L14 AGENTS.md 融合机制'])

    const em = entriesA.find(e => e.path === '工程建模.md')!
    expect(em.matchedWorkspace).toBe(false)
    expect(em.summary).toBe('能讲到自己敢改')
    expect(em.headings).toEqual([])

    const origin = entriesA.find(e => e.path === '判断的来路.md')!
    expect(origin.summary).toBe('能简单说清楚的就讲，需要感受的简明复现场景。')

    const renderedA = formatLibraryRecallBlocks(entriesA)
    expect(renderedA).toContain('[Current Project in library/]')
    expect(renderedA).toContain('项目/vibe-memory.md')
    expect(renderedA).toContain('Outline: L8 架构取舍 | L14 AGENTS.md 融合机制')
    expect(renderedA).toContain('[Other Library Files (L0 — open full file on demand)]')
    expect(renderedA).not.toContain('假标题不要出现在大纲里')

    // Case B: Inside C:/work/cli/dsh-codex-harness -> implicitly matches DSH-Codex.md!
    const entriesB = indexLibraryEntries(paths, { cwd: 'C:/work/cli/dsh-codex-harness' })
    expect(entriesB.filter(e => e.matchedWorkspace).map(e => e.path)).toEqual(['项目/DSH-Codex.md'])
    expect(entriesB.find(e => e.path === '项目/DSH-Codex.md')!.headings).toEqual(['L3 两个仓库分工'])

    // Case C: Broad container dir (~ or Desktop) or unrelated dir matches ZERO project files.
    expect(scoreWorkspaceMatch('项目/DSH-Codex.md', [], os.homedir())).toBe(0)
    expect(scoreWorkspaceMatch('项目/DSH-Codex.md', [], path.join(os.homedir(), 'Desktop'))).toBe(0)
    const entriesUnrelated = indexLibraryEntries(paths, { cwd: 'C:/work/completely-unrelated' })
    expect(entriesUnrelated.every(e => !e.matchedWorkspace)).toBe(true)
    expect(formatLibraryRecallBlocks(entriesUnrelated)).toContain('[Library Index (L0 — open full file on demand)]')
  })

  it('searches library/ and archive/ by section, ranking live library and current workspace above archive', () => {
    const root = makeTempDir()
    const settings = normalizeMemorySettings({ rootDir: root })
    const paths = resolveSpacePaths(settings, settings.spaces[0]!)
    ensureSpaceLayout(paths)
    fs.mkdirSync(path.join(paths.libraryDir, '项目'), { recursive: true })

    fs.writeFileSync(
      path.join(paths.libraryDir, '项目', 'alpha.md'),
      [
        '---',
        'workspaces: ["C:/work/alpha"]',
        '---',
        '# alpha｜核心服务',
        '',
        '## 泳道部署',
        '使用 devctl bind-lane 绑定测试泳道，验证回归。',
        '',
        '## 其他说明',
        '普通日志路径。',
      ].join('\n'),
      'utf8',
    )

    fs.writeFileSync(
      path.join(paths.libraryDir, '项目', 'beta.md'),
      '# beta｜旁路服务\n\n## 泳道部署\n使用 devctl bind-lane 绑定测试泳道，验证回归。\n',
      'utf8',
    )

    fs.writeFileSync(
      path.join(paths.archiveDir, '旧方案.md'),
      '# 旧方案\n\n## 泳道部署\n旧版脚本也曾提过 devctl bind-lane，现已废弃。\n',
      'utf8',
    )

    // In C:/work/alpha, alpha.md's matching section ranks #1 ahead of beta.md, and archive ranks last.
    const hits = searchSpaceMarkdown(paths, 'devctl 泳道', { cwd: 'C:/work/alpha' })
    expect(hits.length).toBe(3)
    expect(hits[0]!.scope).toBe('library')
    expect(hits[0]!.path).toBe('项目/alpha.md')
    expect(hits[0]!.matchedWorkspace).toBe(true)
    expect(hits[0]!.heading).toBe('泳道部署')
    expect(hits[0]!.startLine).toBe(6)
    expect(hits[1]!.path).toBe('项目/beta.md')
    expect(hits[2]!.scope).toBe('archive')
    expect(hits[2]!.path).toBe('旧方案.md')

    const rendered = formatLibrarySearchHits(hits)
    expect(rendered).toContain('[Library & Archive Matches (3)]')
    expect(rendered).toContain('library/项目/alpha.md:L6-L7 [current project] | 泳道部署')
    expect(rendered).toContain('archive/旧方案.md:L3-L4 | 泳道部署')
  })
})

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

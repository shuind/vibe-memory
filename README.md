# @shuind/vibe-memory

跨 Harness 的极简长期记忆系统——**任意 Harness（DSH、Codex、Claude Code、Antigravity、Pi、Cursor、Freehand 等）都可以既是它的使用者，也是它的维护者**。

## 什么是 Vibe Memory

**Vibe Memory** 有两层含义：

1. **记的是一个人的 Vibe（Memory of Vibe）**
   它不是碎片事实库、知识图谱，也不是“遇到 X 别做 Y”的机械条文清单。核心记忆 `MEMORY.md` 严格限容（默认 `1,000` Token），持续提炼并**推断**一个人的品味、思想哲学、判断准绳与思考方式；具体项目的脉络、语境与踩坑老实归到 `library/` 的项目文件里，跨项目通用的规律与思想专题与之并存、各归其位，过时或放弃的支线果断归入 `archive/`。
2. **也是可以被 Vibe 的记忆（Memory you can Vibe with）**
   它不是黑盒提取管线，也不是预设死板的分类模板和外部适配器。维护者直接就是你打开记忆空间目录的那条**真实 Agent 会话**——接入新的外部 Harness、调整归属边界、纠正推断偏差，直接像聊天一样对着产出点拨；甚至维护规则本身就明文写在空间根目录的 **`AGENTS.md`** 里，随时可见、可改、可 vibe。

## 极简架构（全链路零系统提示词注入，不需要 MCP）

- **记忆 ≠ Agent ≠ 某个 Harness**：具有连续性的是**记忆空间目录**（跨 Harness 共享配置 `~/.vibe-memory/config.json`，若本机已有 `~/.dsh/memories` 则默认直接复用，零迁移）：
  ```text
  <space>/
  ├── AGENTS.md          # 唯一的维护者指引（DSH / Codex / Claude Code / Antigravity / Pi 原生直读，零注入）
  ├── MEMORY.md          # 有限动态记忆（默认硬上限 1,000 Token）
  ├── library/           # 项目归属文件 + 跨项目通用/思想专题，各归其位
  ├── archive/           # 已停掉或被取代的封存资料
  └── .meta/
      ├── state.sqlite   # 单文件 SQLite（Node 24 原生按行 zstd 压缩纯对话 + 快照 + 来源表）
      └── sources/*.mjs  # 维护者自行探索并编写的外部 Harness 提取脚本
  ```
- **统一 CLI（`vibe-memory`，相当于记忆库的 `git`）**：零常驻进程、零外部依赖，让任意 Harness 自己的普通 Session 用原生 Shell 就能当使用者或维护者：
  - 使用者：`vibe-memory recall [--cwd ...] [--recent 3] [--all-recent]`（吐出 `MEMORY.md`、带一句话摘要的 `library/` L0 活目录、自动命中当前项目的 L1 章节纲要，以及同项目目录最近 3 条跨 Harness 对话滑动窗口，带短冷却增量同步，无同目录会话时零噪音）、`vibe-memory deeprecall [query]`（优先分章节检索 `library/` 与 `archive/`，再下钻 zstd 压缩纯对话库，按当前目录加权）
  - 维护者：`vibe-memory write-brief`、`vibe-memory dialogues sync|list|search|read|mark-reviewed|export`（内置 DSH v4 磁盘只读同步，不开 DSH 也能同步最新 DSH 对话）、`vibe-memory sources ...`、`vibe-memory snapshots ...`
- **任意 Harness 如何成为维护者**：用任意 Harness（DSH、Codex、Claude Code、Antigravity、Pi、Cursor 等）直接打开记忆空间目录即可——它原生读取 `AGENTS.md`，用常规文件工具维护 `library/`/`archive/`，用 `vibe-memory` CLI 操作 zstd 纯对话库与限容写 `MEMORY.md`。
- **任意 Harness 如何成为使用者**：
  - **DSH**：装本插件后自带零注入前台工具 `recall()` / `deeprecall()`、侧栏记忆工作区与设置页；
  - **其他 Harness**：把包内 [skills/vibe-memory/SKILL.md](skills/vibe-memory/SKILL.md) 挂成 Skill，按需调用 `vibe-memory recall` 或 `vibe-memory deeprecall`（直接复用当前 Harness 自己的 Agent / subagent，零额外鉴权）。

## 安装

### 1. 安装统一 CLI（供任意 Harness 使用）

```powershell
# 从 GitHub Release 下载 shuind-vibe-memory-<version>.tgz 后全局安装（需 Node >= 24.9）
npm install -g ./shuind-vibe-memory-0.2.3.tgz

# 初始化共享配置与空间 AGENTS.md
vibe-memory init
```

### 2. 作为 DSH 原生插件安装（可选，获得 DSH 侧栏工作区、设置页与原生 recall/deeprecall 工具）

```powershell
# CLI / 默认 profile
dsh plugin add ./shuind-vibe-memory-0.2.3.tgz

# DSH Desktop（Windows）
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add ./shuind-vibe-memory-0.2.3.tgz
```

## 开发与验证

```powershell
pnpm install
pnpm run check
pnpm run test
pnpm run build
pnpm run pack:check
```

## License

MIT

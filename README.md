# @shuind/vibe-memory

跨 Harness 的极简长期记忆系统——**任意 Harness（DSH、Codex、Claude Code、Antigravity、Pi、Cursor、Freehand 等）都可以既是它的使用者，也是它的维护者**。

## 什么是 Vibe Memory

**Vibe Memory** 有两层含义：

1. **记的是一个人的 Vibe（Memory of Vibe）**
   它不是碎片事实库、知识图谱，也不是“遇到 X 别做 Y”的机械条文清单。核心记忆 `MEMORY.md` 严格限容（默认 `300` Token），持续提炼并**推断**一个人的核心思想哲学、判断准绳与思考方式；具体项目的脉络、架构底账与踩坑老实归到 `library/` 的项目文件里，跨项目领域干货与之并存、各归其位，过时或放弃的支线果断归入 `archive/`。
2. **也是可以被 Vibe 的记忆（Memory you can Vibe with）**
   它不是黑盒提取管线，也不是预设死板的分类模板和外部适配器。维护者直接就是你打开记忆空间目录的那条**真实 Agent 会话**——接入新的外部 Harness、调整归属边界、纠正推断偏差，直接像聊天一样对着产出点拨；甚至维护规则本身就明文写在空间根目录的 **`AGENTS.md`** 里，随时可见、可改、可 vibe。

## 极简架构（全链路零系统提示词注入，不需要 MCP）

- **记忆 ≠ Agent ≠ 某个 Harness**：具有连续性的是**记忆空间目录**（跨 Harness 共享配置 `~/.vibe-memory/config.json`，若本机已有 `~/.dsh/memories` 则默认直接复用，零迁移）：
  ```text
  <space>/
  ├── memory/            # 普通干活记忆目录（主会话 recall() 或外部直读）
  │   ├── MEMORY.md      # 普通记忆索引（默认硬上限 300 Token）
  │   └── 项目/*.md       # 项目与通用事实文件（workspaces: 绑定目录）
  ├── supervisor/        # 监督者记忆目录（监督者分叉 observe() 读取）
  │   ├── SUPERVISOR.md  # 核心思想（需要什么）+ 必仿说话风格（默认硬上限 300 Token）
  │   └── *.md           # 多场景倾向性监督记忆
  ├── maintainer/        # 维护者独立工作目录（任意 Harness 打开即原生加载 AGENTS.md）
  │   ├── AGENTS.md      # 唯一的维护者指引（物理隔离，绝不劫持读 memory/ 的普通会话）
  │   └── QUESTIONS.md   # 可选：研究中的未解问题，不进入 recall
  ├── archive/           # 已停掉或被取代的封存资料
  └── .meta/
      ├── state.sqlite   # 单文件 SQLite（Node 24 原生按行 zstd 压缩纯对话 + 快照 + 来源表）
      └── sources/*.mjs  # 维护者自行探索并编写的外部 Harness 提取脚本
  ```
- **统一 CLI（`vibe-memory`，相当于记忆库的 `git`）**：零常驻进程、零外部依赖，让任意 Harness 自己的普通 Session 用原生 Shell 就能当使用者或维护者：
  - 使用者：`vibe-memory recall [--cwd ...] [--recent 3] [--all-recent]`（毫秒级本地直读 `MEMORY.md`、带一句话摘要的 `library/` L0 活目录、自动命中当前项目的 L1 章节纲要，以及同项目目录最近 3 条跨 Harness 对话滑动窗口，无同目录会话时零噪音）、`vibe-memory deeprecall [query] [--source-key <key|prefix>] [--harness <name>] [--sort recent|longest] [--tail <n>]`（纯本地零 LLM 毫秒级一手检索与原文直读：带 `query` 时先分章节检索 `library/` 与 `archive/`，再加权检索 zstd 压缩纯对话库，支持会话 ID/前缀与多词部分命中；带 `--source-key` 时直接解压返回纯对话原文，支持前缀与 `--tail` 看最新几轮；不传参数则列出资料与跨 Harness 对话供前台模型自选）
  - 维护者：`vibe-memory write-brief`、`vibe-memory dialogues sync|list|search|read|mark-reviewed|export`（内置 DSH v4 磁盘只读同步，不开 DSH 也能同步最新 DSH 对话，未改动冷会话按磁盘 stat 跳过不解压）、`vibe-memory sources ...`、`vibe-memory snapshots ...`
  - `recall` 最多展示 60 条，当前项目优先；`deeprecall` 检索不受目录展示条数限制，且 DSH 前台 `recall()` / `deeprecall()` 永不阻塞等待同步、永不调用后台维护会话替前台转述。扫描范围为 `library/` 和 `archive/` 下非隐藏、单文件不超过 512 KiB 的 `.md`、`.markdown`、`.txt`。中文长问句会按相邻字对的重合程度补充匹配，`dialogues search` 仍按原关键词精确检索（含会话 ID/Harness）。
  - 项目资料可用 YAML frontmatter `workspaces: ["C:/work/alpha"]` 明确绑定目录及其子目录。未绑定时才参考正文中明确标注的源码目录（如“源码在 \`~/work/alpha\`”）和文件名。项目匹配只用于置顶和加权，不隔离同一空间的其他资料。
- **任意 Harness 如何成为维护者**：用任意 Harness（DSH、Codex、Claude Code、Antigravity、Pi、Cursor 等）直接打开 `<space>/maintainer/` 目录即可——它原生读取 `maintainer/AGENTS.md`，用常规文件工具维护 `../memory/`、`../supervisor/`、`../archive/`，用 `vibe-memory` CLI 操作 zstd 纯对话库与限容写 `MEMORY.md` / `SUPERVISOR.md`。
- **任意 Harness 如何成为使用者**：
  - **DSH**：装本插件后自带零注入前台工具 `recall()` / `deeprecall()`、侧栏记忆工作区与设置页；
  - **其他 Harness**：把包内 [skills/vibe-memory/SKILL.md](skills/vibe-memory/SKILL.md) 挂成 Skill，按需调用 `vibe-memory recall` 或 `vibe-memory deeprecall`（直接复用当前 Harness 自己的 Agent / subagent，零额外鉴权）。

## 盲测：在用户开口之前判断

在 DSH 普通会话输入 `/memory exam` 自动抽题，或 `/memory exam <sourceKey> <replyOffset>` 指定一条用户回答（从 0 开始，上一条必须是助手交稿）。考生是全新的内存子 Agent，不继承主会话消息、工作目录或工具。题面只有交稿前的最近快照中的 `MEMORY.md` 与相关领域资料节选、截至交稿的对话。没有合格快照或时间戳就跳过，不能拿今天的记忆冒充旧记忆。只给了文件路径、没有正文的交付，不宜用来判断作品水准。

插件先保存预测，再揭晓原话给维护者。维护者做判断研究时也能自己调用 `memory_blind_test`。有依据修订记忆后，用新写入的原文作为 `revision` 参数，插件从另一场没考过的会话抽题，让两个新考生分别拿原快照、原快照加这段修订作答。换话题不算差评，猜中取舍也不代表猜对原因。不把试题答案写入前台记忆。首考、复试和维护分别消耗模型额度。

## 监督者与记忆研究

在 DSH Web / Desktop 的普通会话标题栏点击 **监督者**，按会话开启。默认不开启，自动代发也要单独打开。浮窗可拖动或收起，收起不停止。窗口切到后台时暂停界面轮询，回到前台立即刷新，不影响正在进行的旁观和代发。「停止」关闭监督者并释放分叉。

- **一轮一换。** 开启、「看一眼」、主回合结束和长任务中每隔 45 秒（上次查看结束后）都从主会话当前完整日志建立内存分叉。沿用模型、工作目录、预设和工具声明，不往主会话注入旁观提示。末尾附上记忆、`library/` 根路径和全库目录摘要、命中项目的资料提纲、上次笔记和真人反馈。模型可看到继承的工具调用和结果；每次最多 8 个模型步骤、120 秒，另计用量。保留相同前缀便于复用模型缓存，实际命中由服务商决定。
- **只读是提示词要求，不是权限隔离。** 监督者保留主会话的工具能力和宿主权限；公开搜索开关也是提示词约束。盲测仍使用无工具、无工作区、无历史的空白会话。
- **私聊与建议。** 主会话空闲时可在刚作出判断的分叉里继续问，私聊不会改写已锁定的判断。下一次查看或主会话新输入会释放分叉，私聊不落盘、不进入纯对话。空白输入框出现灰色建议时，`Tab` 只填入可编辑草稿，**不发送**，可用 `Ctrl+Z` 一步撤销。打字或 `Esc` 隐藏建议，输入法组字、候选菜单打开时不占用 `Tab`。
- **自动代发建议。** 可选连续 1–6 轮（默认 6）。打开时会使用当前已结束回合的建议；主会话运行中则等交卷。每次只发一步，建议为 `null`、达到上限或出错即停。在主输入框打字、关掉代发或点停止可接管，不会取消真人自己发起的回合。
- **模仿用户。** 先判断本人看到当前进度会在意什么、会不会开口，再用本人的话提出下一句。即使能挑出问题，本人不会打断时也不给建议。
- **分开记账。** `vibe-memory dialogues observations --limit 5` 查看已完成的旁观判断和真人回复对照，每空间最多保存 200 组。`replySource` 区分未使用 Tab（`manual`）、Tab 原样采纳（`tab`）、Tab 修改后发送（`tab-edited`）。以实际提交为准，撤销或丢弃不记采纳；不靠文字相同猜来源，不追标历史记录。手动复制粘贴不属于可识别的 Tab 操作。
- **学习边界。** 采纳说明建议合用，不算独立预测命中；修改只研究改动，不把建议学成本人口吻。两类 Tab 消息在纯对话里仍是用户发言，另标来源，不作独立盲测答案。自动代发仍单列为 `[监督者代发]`，不算真人意见或授权；私聊和代发不进入真人反馈对照。
- 在普通 DSH 会话执行 `/memory study [问题]`，维护者会回查包括已阅会话在内的旧经历。可把未解问题放在空间根目录的 `QUESTIONS.md`，每个问题以 `## ` 开头，下方自由写线索。它会随快照保存，但不进入 `recall` 或 `deeprecall`。启用自动维护后，研究问题每天至多选一个；没有新材料时，同一问题不会反复触发研究。手动 `/memory run` 也可继续研究。

## 安装

### 1. 安装统一 CLI（供任意 Harness 使用）

```powershell
# 从 GitHub Release 下载 shuind-vibe-memory-<version>.tgz 后全局安装（需 Node >= 24.9）
npm install -g ./shuind-vibe-memory-0.3.4.tgz

# 初始化共享配置与空间 maintainer/AGENTS.md
vibe-memory init
```

### 2. 作为 DSH 原生插件安装（可选，获得 DSH 侧栏工作区、设置页与原生 recall/deeprecall 工具）

```powershell
# CLI / 默认 profile
dsh plugin add ./shuind-vibe-memory-0.3.4.tgz

# DSH Desktop（Windows）
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add ./shuind-vibe-memory-0.3.4.tgz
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

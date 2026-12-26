# @shuind/vibe-memory

跨 Harness 的极简长期记忆系统——**任意 Harness（DSH、Codex、Claude Code、Antigravity、Pi、Cursor、Freehand 等）都可以既是它的使用者，也是它的维护者**。

## 什么是 Vibe Memory

**Vibe Memory** 有两层含义：

1. **记的是一个人的 Vibe（Memory of Vibe）**
   它不是碎片事实库、知识图谱，也不是“遇到 X 别做 Y”的机械条文清单。干活记忆 `memory/` 给动手的模型补上它看不到的情况和它总做不好的那几类活的做法；监督记忆 `supervisor/` 是模仿、对齐用户所需要的材料和认知。过时或放弃的支线归入 `archive/`。
2. **也是可以被 Vibe 的记忆（Memory you can Vibe with）**
   它不是黑盒提取管线，也不是预设死板的分类模板和外部适配器。维护者直接就是你打开维护目录的那条**真实 Agent 会话**——接入新的外部 Harness、调整归属边界、纠正推断偏差，直接像聊天一样对着产出点拨；维护规则本身就明文写在 `maintainer/memory/AGENTS.md` 与 `maintainer/supervisor/AGENTS.md` 里，随时可见、可改、可 vibe。

## 极简架构（全链路零系统提示词注入，不需要 MCP）

- **记忆 ≠ Agent ≠ 某个 Harness**：具有连续性的是**记忆空间目录**（跨 Harness 共享配置 `~/.vibe-memory/config.json`，若本机已有 `~/.dsh/memories` 则默认直接复用，零迁移）：
  ```text
  <space>/
  ├── memory/            # 干活记忆目录（主会话 recall() 或外部直读）
  │   ├── MEMORY.md      # 干活记忆索引（默认硬上限 300 Token）
  │   └── 项目/*.md       # 情况与做法文件（workspaces: 绑定目录）
  ├── supervisor/        # 监督记忆目录（监督者分叉 observe() 读取）
  │   ├── SUPERVISOR.md  # 跨场景的根 + 必仿说话风格（默认硬上限 300 Token）
  │   └── *.md           # 按长期场景分篇的材料与认知
  ├── maintainer/        # 两个维护者各自的工作目录（根下不放 AGENTS.md，防止父目录指引被两边继承）
  │   ├── memory/AGENTS.md         # 记忆维护者：核准情况、整理做法、独占已阅游标
  │   └── supervisor/
  │       ├── AGENTS.md            # 监督维护者：备齐模仿、对齐用户的材料与认知
  │       └── QUESTIONS.md         # 可选：待当面核对的候选，不进入 recall
  ├── archive/           # 已停掉或被取代的封存资料
  └── .meta/
      ├── state.sqlite   # SQLite（Node 24 原生按行 zstd 压缩纯对话 + 快照 + 来源表）
      ├── maintain.lock  # 维护任务运行时持有的 SQLite 文件锁，进程退出自动释放
      └── sources/*.mjs  # 维护者自行探索并编写的外部 Harness 提取脚本
  ```
- **统一 CLI（`vibe-memory`，相当于记忆库的 `git`）**：零常驻进程、零外部依赖，让任意 Harness 自己的普通 Session 用原生 Shell 就能当使用者或维护者：
  - 使用者：`vibe-memory recall [--cwd ...] [--recent 3] [--all-recent]` 读取 `MEMORY.md`、当前项目章节提纲、未入索引文件摘要及同工作区最近 3 场跨端对话；`vibe-memory deeprecall [query] [--source-key <key|prefix>] [--harness <name>] [--sort recent|longest] [--tail <n>]` 检索 `memory/`、`archive/` 与纯对话；指定 `--source-key` 直接读取原文，不经模型转述。
  - 维护者：`vibe-memory write-brief`、`vibe-memory dialogues sync|list|search|read|mark-reviewed|observations|picks|export`（内置 DSH v4 磁盘只读同步，不开 DSH 也能同步最新 DSH 对话，未改动冷会话按磁盘 stat 跳过不解压）、`vibe-memory sources ...`、`vibe-memory snapshots ...`
  - DSH 新会话首次 `recall()` / `deeprecall()` 先等本地增量同步，同空间并发请求共用一次同步；外部提取脚本并行运行（最多 6 个）；前台等待预算 2.5 秒，超时先读已有内容，慢来源继续入库。连续在同一会话查询，成功同步后 15 秒内复用结果。CLI 快速同步预算为 3 秒，`--no-sync` 可直接读库；同步不唤醒维护模型。
  - `recall` 最多展示 60 条，当前项目优先；`deeprecall` 检索不受目录展示条数限制。扫描范围为 `memory/` 和 `archive/` 下非隐藏、单文件不超过 512 KiB 的 `.md`、`.markdown`、`.txt`，`supervisor/` 只给监督者。中文长问句会按相邻字对的重合程度补充匹配，`dialogues search` 仍按原关键词精确检索（含会话 ID/Harness）。
  - 项目资料可用 YAML frontmatter `workspaces: ["C:/work/alpha"]` 明确绑定目录及其子目录。未绑定时才参考正文中明确标注的源码目录（如“源码在 \`~/work/alpha\`”）和文件名。项目匹配只用于置顶和加权，不隔离同一空间的其他资料。
- **任意 Harness 如何成为维护者**：用任意 Harness（DSH、Codex、Claude Code、Antigravity、Pi、Cursor 等）打开 `<space>/maintainer/memory/` 即成为记忆维护者，打开 `<space>/maintainer/supervisor/` 即成为监督维护者——各自原生读取本目录的 `AGENTS.md`，用常规文件工具维护 `../../memory/` 或 `../../supervisor/`，用 `vibe-memory` CLI 操作 zstd 纯对话库与限容写 `MEMORY.md` / `SUPERVISOR.md`。
- **任意 Harness 如何成为使用者**：
  - **DSH**：装本插件后自带零注入前台工具 `recall()` / `deeprecall()`、侧栏记忆工作区与设置页；
  - **其他 Harness**：把包内 [skills/vibe-memory/SKILL.md](skills/vibe-memory/SKILL.md) 挂成 Skill，按需调用 `vibe-memory recall` 或 `vibe-memory deeprecall`（直接复用当前 Harness 自己的 Agent / subagent，零额外鉴权）。

## 维护会话与后台开关

- 记忆维护和监督维护各是一条真实的持久化 DSH 会话（`cwd` 分别是 `<space>/maintainer/memory` 和 `<space>/maintainer/supervisor`）。后台唤醒、设置页「立即维护」「研究候选」和 `/memory run`、`/memory study` 都发到这两条会话里，侧栏随时能打开看它做了什么、接着聊。会话保留完整的宿主工具（能读仓库核实现状、写 `.meta/sources/*.mjs`），只隐藏前台 `recall` / `deeprecall`，并按角色挂载维护工具。
- 任意其他 Harness（Codex、Claude Code、Antigravity、Pi）直接打开同一个目录，就是同样有效的维护者，用 `vibe-memory` CLI 做同样的事。
- 一个空间同时只跑一个插件发起的维护任务（`.meta/maintain.lock`，进程崩溃自动释放）；普通同步和召回不占用这个锁。后台唤醒遇到会话正在运行或输入框有排队消息时跳过，不打断你们的聊天。
- **后台自动维护可以关。** 设置页或 `~/.vibe-memory/config.json` 里的 `autoMaintain: false` 只保留 0 Token 的纯对话同步，不再自动唤醒任何维护会话；需要时点按钮，或叫任意 AI 打开维护目录去维护。
- 本地同步默认每 5 分钟一次。自动维护的默认最小间隔是 **12 小时**（`maintainIntervalMinutes: 720`）。记忆维护只在有静置满 20 分钟的未读对话时启动；手动触发不受间隔限制。这些参数都能在设置页改，立即生效并写回共享配置。
- 已阅进度按**所有角色的连续轮数**计。已阅 208 轮后又聊了 2 轮，提示从 `offset=208` 读，仍可回看前文。CLI 用 `vibe-memory dialogues read <sourceKey> --offset 208`，处理完后按返回的 `throughTurns` 执行 `vibe-memory dialogues mark-reviewed <sourceKey> --through-turns 210`。插件唤醒期间追加的轮次不会被本轮标掉。历史被改写时，进度只保留到相同前缀。旧库第一次可写打开时自动迁移。

## 监督者与记忆研究

在 DSH Web / Desktop 的普通会话标题栏点击 **监督者**，按会话开启。默认不开启，自动代发也要单独打开。浮窗可拖动或收起，收起不停止。窗口切到后台时暂停界面轮询，回到前台立即刷新，不影响正在进行的旁观和代发。「停止」关闭监督者并释放分叉。

- **一轮一换。** 开启、「看一眼」、主回合结束和长任务中每隔 45 秒（上次查看结束后）都从主会话当前完整日志建立内存分叉。沿用模型、工作目录、预设和工具声明，不往主会话注入旁观提示。末尾附上监督记忆、全库目录摘要、命中项目的资料提纲、上次笔记和真人反馈。模型可看到继承的工具调用和结果；每次最多 8 个模型步骤、120 秒，另计用量。保留相同前缀便于复用模型缓存，实际命中由服务商决定。
- **Codex 缓存。** 对 `openai-codex`，若 Codex Connect 提供 `openaiCodexForkCache` 服务，有主会话前缀的实时监督者会沿用主会话的远端会话标识和缓存键。旁观和分叉内私聊仍用独立的 DSH 日志与连接，不改写主会话续传。盲测、后台维护和其他子代理不参与。旧版连接器没有此服务时仍按独立会话请求。
- **只读是提示词要求，不是权限隔离。** 监督者保留主会话的工具能力和宿主权限；公开搜索开关也是提示词约束。盲测仍使用无工具、无工作区、无历史的空白会话。
- **私聊与建议。** 主会话空闲时可在刚作出判断的分叉里继续问，私聊不会改写已锁定的判断。下一次查看或主会话新输入会释放分叉，私聊不落盘、不进入纯对话。空白输入框出现灰色建议时，`Tab` 只填入可编辑草稿，**不发送**，可用 `Ctrl+Z` 一步撤销。打字或 `Esc` 隐藏建议，输入法组字、候选菜单打开时不占用 `Tab`。
- **自动代发建议。** 可选连续 1–6 轮（默认 6）。打开时会使用当前已结束回合的建议；主会话运行中则等交卷。每次只发一步，建议为 `null`、达到上限或出错即停。在主输入框打字、关掉代发或点停止可接管，不会取消真人自己发起的回合。
- **模仿用户。** 除了纠错，也看用户怎样追问、重新审视前提、提出方向或推动探索。学的是换个场面仍用得上的做法，不是预测临时起意；猜不准用户想干什么时不给建议。
- **挑选原话。** 记忆维护者标已阅时可以顺手挑片段。例如 `vibe-memory dialogues mark-reviewed <完整sourceKey> --pick-users 2,5`（DSH：`memory_dialogues({action:"mark_reviewed", sourceKey, pickUsers:[2,5]})`）选取 `【用户 · 2】` 和 `【用户 · 5】`，只传位置，不写结论。`vibe-memory dialogues picks` 查看待研究的 `sourceKey` 和从 0 开始的 `offset`。没有新问题或在线对照时，攒到 3 场对话或 4 个片段才触发每日研究；`/memory study` 可提前研究，指定问题则不消耗这批片段。
- **分开记账。** `vibe-memory dialogues observations --limit 5` 查看已完成的旁观判断和真人回复对照，每空间最多保存 200 组。`replySource` 区分未使用 Tab（`manual`）、Tab 原样采纳（`tab`）、Tab 修改后发送（`tab-edited`）。以实际提交为准，撤销或丢弃不记采纳；不靠文字相同猜来源，不追标历史记录。手动复制粘贴不属于可识别的 Tab 操作。
- **学习边界。** 采纳说明建议合用，不算独立预测命中；修改只研究改动，不把建议学成用户口吻。两类 Tab 消息在纯对话里仍是用户发言，另标来源，不作独立盲测答案。自动代发仍单列为 `[监督者代发]`，不算真人意见或授权；私聊和代发不进入真人反馈对照。
- 在普通 DSH 会话执行 `/memory study [问题]`，监督维护者会回查包括已阅会话在内的旧交手，候选只记进 `maintainer/supervisor/QUESTIONS.md`（每个问题以 `## ` 开头，随快照保存，不进入 `recall` 或 `deeprecall`），落进 `supervisor/` 留待当面逐条定。启用自动维护后，研究每天至多一次，只用自己的游标（对照记录已阅、QUESTIONS 轮转、`supervisor_seen_at`），不消耗记忆维护者的已阅标记。`/memory run` 只跑记忆维护。

## 盲测：正文交付类的可选旁证

在 DSH 普通会话输入 `/memory exam [domain]`，只从本地题库 `.meta/judgments.json` 抽未用、未写进 `supervisor/` 的正反交稿，让两个全新的无工具子 Agent 分别拿「无记忆」与「现有 supervisor/」作答。历史对话不再自动抽题：用户的回答就在下一行，现有 `supervisor/` 又是从这些对话里提炼的，考不出真实效果。改代码、写文件类交付的原件早已变化，也不适合盲测。

真正的校准来自两处：监督者在线事先给出的判断与用户随后的真实反应（`dialogues observations`），以及用户当面对着原件逐条裁决。

## 安装

### 1. 安装统一 CLI（供任意 Harness 使用）

```powershell
# 从 GitHub Release 下载 shuind-vibe-memory-<version>.tgz 后全局安装（需 Node >= 24.9）
npm install -g ./shuind-vibe-memory-0.3.6.tgz

# 初始化共享配置与空间 maintainer/memory/AGENTS.md、maintainer/supervisor/AGENTS.md
vibe-memory init
```

### 2. 作为 DSH 原生插件安装（可选，获得 DSH 侧栏工作区、设置页与原生 recall/deeprecall 工具）

```powershell
# CLI / 默认 profile
dsh plugin add ./shuind-vibe-memory-0.3.6.tgz

# DSH Desktop（Windows）
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add ./shuind-vibe-memory-0.3.6.tgz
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

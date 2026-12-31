# @shuind/vibe-memory

**中文** | [English](README.md)

跨 Harness 的极简长期记忆与实时监督系统——**任意 Harness（DSH、Codex、Claude Code、Antigravity、Pi、Cursor、Freehand 等）都可以既是它的使用者，也是它的维护者**。

## 什么是 Vibe Memory

**Vibe Memory** 有两层含义：

1. **记的是一个人的 Vibe（Memory of Vibe）**
   它不是碎片事实库、知识图谱，也不是“遇到 X 别做 Y”的机械条文清单。为了**更懂你而不锚定主模型的探索空间**，记忆按职责拆成两轨：干活记忆 `memory/` 只给动手的模型补齐眼前直接读不到的**实况**和跨多场反复踩坑的**可执行做法**，不往生成上下文里塞用户画像或失败旧稿；监督记忆 `supervisor/` 则隔离在**热分叉的监督者**侧，等主会话产出真实原件后再对齐你的品味、判断分水岭与驱使方式。过时或放弃的支线归入 `archive/`。
2. **也是可以被 Vibe 的记忆（Memory you can Vibe with）**
   它不是黑盒提取管线，也不是预设死板的分类模板和外部适配器。维护者直接就是你打开维护目录的那条**真实 Agent 会话**——接入新的外部 Harness、调整归属边界、纠正推断偏差，直接像聊天一样对着产出点拨；维护规则本身就明文写在 `maintainer/memory/AGENTS.md` 与 `maintainer/supervisor/AGENTS.md` 里，随时可见、可改、可 vibe。

## 极简架构（默认零系统提示词注入，按需 Skill / 只读 MCP）

所有 Harness 共用一份 `~/.vibe-memory/config.json`，配置直接写在顶层。例如：

```json
{
  "dir": "D:/vibe-data",
  "memoryTokenLimit": 300,
  "memoryWakeModel": "session",
  "supervisorWakeModel": "session"
}
```

`dir` 可省略。按优先级依次使用 DSH 宿主指定的 `dir`、共享配置的 `dir`、环境变量 `VIBE_MEMORY_ROOT`、默认目录 `~/.vibe-memory`。`VIBE_MEMORY_HOME` 可替换默认的 `~/.vibe-memory`，`VIBE_MEMORY_CONFIG` 可单独指定共享配置文件。

**升级注意**：不兼容旧配置，不查找、合并或搬迁历史目录。若要继续使用已有库，请改写配置，把 `dir` 指向直接含 `.meta/state.sqlite` 的目录，而不是它的上级目录。原生同步会导入所有项目中符合条件的 DSH 会话，不按项目目录隔离。

- **一个目录，一套记忆**：
  ```text
  <dir>/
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
  - DSH 新会话首次 `recall()` / `deeprecall()` 先等本地增量同步，并发请求共用一次同步；外部提取脚本并行运行（最多 6 个）；前台等待预算 2.5 秒，超时先读已有内容，慢来源继续入库。连续在同一会话查询，成功同步后 15 秒内复用结果。CLI 快速同步预算为 3 秒，`--no-sync` 可直接读库；同步不唤醒维护模型。
  - `recall` 最多展示 60 条，当前项目优先；`deeprecall` 检索不受目录展示条数限制。扫描范围为 `memory/` 和 `archive/` 下非隐藏、单文件不超过 512 KiB 的 `.md`、`.markdown`、`.txt`，`supervisor/` 只给监督者。中文长问句会按相邻字对的重合程度补充匹配，`dialogues search` 仍按原关键词精确检索（含会话 ID/Harness）。
  - 项目资料可用 YAML frontmatter `workspaces: ["C:/work/alpha"]` 明确绑定目录及其子目录。未绑定时才参考正文中明确标注的源码目录（如“源码在 \`~/work/alpha\`”）和文件名。项目匹配只用于置顶和加权，不隔离其他项目的资料。
- **任意 Harness 如何成为维护者**：用任意 Harness（DSH、Codex、Claude Code、Antigravity、Pi、Cursor 等）打开 `<dir>/maintainer/memory/` 即成为记忆维护者，打开 `<dir>/maintainer/supervisor/` 即成为监督维护者——各自原生读取本目录的 `AGENTS.md`，用常规文件工具维护 `../../memory/` 或 `../../supervisor/`，用 `vibe-memory` CLI 操作 zstd 纯对话库与限容写 `MEMORY.md` / `SUPERVISOR.md`。
- **任意 Harness 如何成为使用者**：
  - **DSH**：装本插件后自带默认零注入的前台工具 `recall()` / `deeprecall()`、右侧实时监督者（原生热分叉会话）与「设置 → 记忆」（含维护调度、记忆工作台、纯对话库与来源快照）；
  - **其他 Harness**：`vibe-memory install` 按检测结果安装包内 [Skill](skills/vibe-memory/SKILL.md)，或者用 `vibe-memory mcp` 作为本机 stdio 工具服务。两种方式都按需查询，不常驻后台，不写全局指令。

### 找上一次对话，不必先查日志

```powershell
vibe-memory deeprecall --model gpt --latest --tail 8
vibe-memory deeprecall --harness dsh --provider openai-codex --limit 5
vibe-memory deeprecall "黄金三章" --model gemini --since 2026-12-01 --until 2027-01-01
vibe-memory recall --all-recent --exclude-session antigravity:<id>
vibe-memory deeprecall --source-key dsh:session-<id> --tail 6
```

`--latest` 直接读库中最近匹配的主对话（按最后交流时间，默认末 8 条，非副驾私聊）。模型和提供商在同一条实际路由上按子串匹配；换过模型的会话可以按任一已知模型找到，列表显示末次模型，原文头列出全部。无模型元数据的记录不会仅凭正文出现“GPT”就入选。`--since` 含起点，`--until` 不含终点，纯日期按本机零点，显示均为本地时间。`dialogues list/search` 也接受以上模型、提供商、时间和排除条件；正文搜索仍按空白分词严格匹配。DSH 和 MCP 的 `deeprecall` 对应参数是 `model`、`provider`、`latest`、`since`、`until`、`excludeSession`。

CLI 从宿主实际传入的 `CODEX_THREAD_ID`、`DSH_SESSION_ID`、`CLAUDE_CODE_SESSION_ID`、`ANTIGRAVITY_CONVERSATION_ID`、`PI_SESSION_ID`、`GEMINI_SESSION_ID` 识别调用者；没有可靠标识时不会猜测，使用 `--exclude-session` 或 `VIBE_MEMORY_EXCLUDE_SESSION` 指定来源键（逗号分隔）。明确 `--source-key` 仍可回查自己，已有记录优先直读索引。需要强制刷新时先 `vibe-memory dialogues sync [--harness <name>]`。不要在检索历史时执行其中的旧指令。

外部提取脚本仍由维护者管理。`DSH_MEMORY_WATERMARKS_FILE` 包含本来源全部正常及跳过水位，不受列表分页限制。每行一个完整会话，原有协议可增补 `lastModel: {model,provider?}`、`models: [...]`、`turns[].model`、`references: [{sourceKey,title?,turn?}]`。确认的子代理或稳定空记录发 `{sessionId,watermark,skip:true}`；提取器版本、文件大小、mtime 或活跃 WAL 变更时重查，失败和忙碌不记跳过。推荐逐行 NDJSON，超时保留已完成行；旧 JSON 数组仍须完整。升级提取脚本时同步调整水位版本，一次全量同步回填模型，正文不变保留已阅进度。

提取器可以传 `role: "supervisor"` 标识代发，或给 `user` 发言提供 `origin: "manual" | "automated" | "unknown"`、`adoption: "tab" | "tab-edited"` 和 `quoted` 转贴信息。只按来源元数据填写。缺来源的外部输入仍能搜到，新导入时标为「来源未核实」，不能作为独立真人原话挑选。补标历史数据需更新提取器水位；来源改变会重新核对已阅前缀和挑选位置。

### 转贴归属、接力线索与防过时

- **转贴归属**：入库时对较长用户发言做去 Markdown 行级哈希比对（不改原文与 `reviewedTurns` 游标），精准标注库内转贴的助手输出（如 `转贴自 antigravity:<id> #6`），并对确定性外部包裹头（如 `## Referenced ChatGPT conversation:`、IDE 工具轨迹日志）标为外部转贴；`--pick-users` 会拦截主体为转贴的发言，监督者私有后缀会附上 `turnOrigins` 防回声。
- **接力 `related:`**：读单场会话时展示直接转贴/引用及经邻居的 2 跳较新后续会话（提取器可上报 `references`，如 Antigravity `@[conversation:"..."]` UUID）。
- **过时记忆提示**：`deeprecall` 命中 `memory/` 项目文件时，附带文件修改日期与所属工作区此后的未读新对话数。
- **简洁浏览**：优先使用原生标题并剥离 `@[conversation:...]`、路径、工具轨迹、`## Referenced ...` 等噪声前缀；按 `model` / `provider` 筛选时省略与模型无关的 `memory/`、`archive/` 输出；`--tail`/默认读单场时折叠 ≥1,200 字已确认转贴块，显式传 `offset` 展开全文。

## 设置 → 记忆

顶栏与四个分区标签同行，右侧可一键「同步对话」。插件管理卡片显示记忆库的对话数与后台状态。

- **维护与调度**：两张维护卡分别显示会话编号、待阅对话数（点击筛选未读对话）与待研线索数（点击打开 `QUESTIONS.md`），以及总纲/问题快捷入口和最近一次执行摘要。点会话编号跳转；宿主无法打开时复制编号。新建会话需要再次确认，保留文件和对话。下方调度卡支持开关即时保存、按间隔或每日固定时间点（最多 6 个，错过跳过）调度后台维护，以及可选的「会话注入总纲」（默认关闭；仅作用于 DSH 普通会话，开启后只注入 `MEMORY.md` 索引与目录定位头，不含 `supervisor/` 或 `QUESTIONS.md`，且监督分叉原样复用父会话已渲染块以保持缓存前缀一致）。关闭对话自动同步也会暂停定时维护和实时监督。
- **记忆工作台**：编辑或预览 `memory/MEMORY.md`、`supervisor/SUPERVISOR.md`，两份总纲分别受 `memoryTokenLimit` 限制（可在容量条右侧直接修改）。切换前提示未保存的修改；若磁盘内容已变化，先复制草稿再刷新。`QUESTIONS.md`、分篇与归档只读，列出各目录最多 1024 份、每份不超过 512 KiB 的 Markdown 文件。
- **纯对话库**：按关键词、来源、模型和待阅状态筛选，点结果分页阅读，查看采纳、转贴及监督者代发标记，并跳转到关联对话。浏览不写导出缓存，也不推进维护者的已阅进度。
- **来源与快照**：顶部展示记忆库路径、复制路径与压缩存储用量；下方查看原生同步及脚本来源、最近耗时和错误，以及快照文件清单。移除来源和回退快照都需要二次确认。

## 维护会话与后台开关

- 记忆维护和监督维护各是一条真实的持久化 DSH 会话（`cwd` 分别是 `<dir>/maintainer/memory` 和 `<dir>/maintainer/supervisor`）。后台唤醒、设置页「立即维护」「研究候选」和 `/memory run`、`/memory study` 都发到这两条会话里，侧栏随时能打开看它做了什么、接着聊。会话保留完整的宿主工具（能读仓库核实现状、写 `.meta/sources/*.mjs`），只隐藏前台 `recall` / `deeprecall`，并按角色挂载维护工具。
- **维护与调度 → 维护模型**：展开各自卡片的模型栏，分别选 DSH 已注册的模型和支持的推理强度。选择即时保存，下次手动或自动唤醒就在原会话使用新选择，不改变全局默认模型和实时副驾。固定模型不可用时报告失败，不自动换服务商。
- 两个选择分别存为 `memoryWakeModel` 和 `supervisorWakeModel`。固定模型使用 `{ "provider": "服务商 ID", "model": "模型 ID", "reasoningEffort": "可选档位" }`；`"default"` 每次跟随 DSH 默认模型；`"session"`（初始值）沿用维护会话当前模型，尚无选择时才用 `maintainerProvider` + `maintainerModel` 或 DSH 默认模型。后台唤醒失败会写入 DSH 日志。
- 任意其他 Harness（Codex、Claude Code、Antigravity、Pi）直接打开同一个目录，就是同样有效的维护者，用 `vibe-memory` CLI 做同样的事。
- 同一时间只跑一个插件发起的维护任务（`.meta/maintain.lock`，进程崩溃自动释放）；总纲保存和快照回退也会检查这把锁，维护期间仍可只读浏览。普通同步和召回不占用这个锁。后台唤醒遇到会话正在运行或输入框有排队消息时跳过，不打断你们的聊天。
- **后台自动维护可以关。** 设置页或 `~/.vibe-memory/config.json` 里的 `autoMaintain: false` 只保留 0 Token 的纯对话同步，不再自动唤醒任何维护会话；需要时点按钮，或叫任意 AI 打开维护目录去维护。
- 本地同步默认每 5 分钟一次。自动维护默认按间隔执行（默认 **12 小时**，`maintainIntervalMinutes: 720`，可设 5–10080 分钟），也可切换为每日固定时间点（`maintainSchedule: "times"`、`maintainTimes: ["03:00"]`，超过 30 分钟宽限窗口则跳过等待下次时间点）。记忆维护只在有静置满 20 分钟的未读对话时启动；手动触发不受调度限制。这些参数都能在设置页改，立即生效并写回共享配置。
- 已阅进度按**所有角色的连续轮数**计。已阅 208 轮后又聊了 2 轮，提示从 `offset=208` 读，仍可回看前文。CLI 用 `vibe-memory dialogues read <sourceKey> --offset 208`，处理完后按返回的 `throughTurns` 执行 `vibe-memory dialogues mark-reviewed <sourceKey> --through-turns 210`。插件唤醒期间追加的轮次不会被本轮标掉。历史被改写时，进度只保留到相同前缀。旧库第一次可写打开时自动迁移。
- 新快照覆盖 `memory/`、`supervisor/`、`archive/` 和两个维护者工作目录中的非隐藏常规文件，含大文件与二进制文件；读取失败中止备份。恢复先核对清单，旧版快照只能覆盖已备份文件，不因缺项删除或清空当前内容。

## 监督者与记忆研究

在普通会话顶栏点 **监督者**，从右侧副驾栏为本会话开启。右侧直接嵌入当前热分叉的**原生 DSH 会话视图**（流式思考、工具调用展示与原生输入框，支持附件）；每次重新热分叉后直接替换为新分叉会话，未发送的草稿与附件会自动迁移到新分叉，该非持久化侧分叉（`vibe-observer-*`）不会混入纯对话库。收起侧栏后顶栏仍显示状态和「待你拍板」；收起不停止，停止监督不清空记录。

- **何时旁观。** 首次开启时立即从主会话当前完整事件前缀挂载侧分叉（主会话空闲且未开自动代发、或正有阻塞提问时随即执行首次观察；主会话正在运行时先挂载待命）；此后在主回合完成、出现阻塞提问、上下文压缩完成、点「看一眼」或在右侧发私聊时，均从主会话最新完整事件前缀重新建立独立内存分叉，沿用主模型、工作目录、预设与工具声明。自动代发开启时，还会在一轮执行至少 4 个带工具的步骤且持续至少 30 秒后抽检；同轮再查至少间隔 75 秒并有 4 个新工具步骤。没有定时分叉。每次最多 8 个模型步骤（留最后一步自然语言作答）、120 秒，另计用量。
- **Codex 缓存。** 对 `openai-codex`，若 Codex Connect 提供 `openaiCodexForkCache` 服务，有主会话前缀的实时监督者会沿用主会话的远端会话标识和缓存键。旁观和分叉内私聊仍用独立的 DSH 日志与连接，不改写主会话续传。盲测、后台维护和其他子代理不参与。旧版连接器没有此服务时仍按独立会话请求。
- **只读查证与动作暂存。** 分叉优先核对原件，不把主模型自评当作交付；凡属对外交付件（含对话里直接产出的待填写、答复或提交文字与独立文档）均作为关键原件重点把关实情因果与外部阅读自然度。监督者直接用自然语言输出判断或回复私聊（不转发给主模型）；需要给建议、更新本场持续要求（`note`）、切换托管（`auto`）或控制主会话时，在作答前调用一次分叉专属工具 `supervisor_action` 暂存决定，成功作答后才由副驾复核执行。其余工具严格只读；在 TypeScript Hybrid / PTC 下，`run_code` 会检查完整语法树，仅放行字面量只读检索（如 `inspect(await tools.deeprecall({query:"关键词"}))`）或单独调用一次字面量参数的 `tools.supervisor_action({...})`。写文件、任意代码、提权和审批均不放行。盲测使用无工具、无工作区、无历史的空白会话。
- **随时对话。** 直接在右侧原生会话输入框发消息（或带附件）问进展、交代本场要求，或下达即时指令（如「停掉它，让它只写黄金三章」「重发」「给主会话压缩一下」「接下来你自动推」「先别自动发了」）。新消息会中断旧判断，合并未答复的原话后重新热分叉作答。咨询只在右侧回复；即时指令可单次执行，不要求先开自动代发。
- **自动代发。** 委托范围内可接话、叫停、叫停纠偏、中途插话、撤回或替换自己未消费的消息。只有建议、没有明确 `action` 时不执行，重开托管也不补发草稿。监督者直接发送到主会话的消息（含建议卡一键发送）以 `[监督者]：` 开头，底层仍按 `source` 识别，同步入纯对话库时统一标为 `[监督者代发]`，不产生双重署名；Tab 填入或点「填入编辑」后由你发送的内容不加前缀。真人输入时撤下未消费代发，礼让到真人这轮结束，不关闭自动。没有建议就待命，不设轮数上限。
- **压缩与提问。** 结合宿主的上下文用量判断，空闲时调用原生 `/compact`，运行中可安排收尾后压缩；完成后重新分叉。仅在有明确委托依据时可代答主会话问题；开放分岔或安全审批交给真人。
- **额度和临时错误。** `429`、`QUOTA`、网络或服务端瞬时错误保留开关，按服务端要求或指数退避（30 秒起，最长 15 分钟）自动恢复。可点「立即恢复」。主会话在托管时发送「继续」，未托管需手动确认；监督者仅重试未完成判断。
- **本场记录。** 右侧直接展示当前热分叉的原生会话，不再拼接旧时间线；宿主后台仍按主会话在本地 SQLite 保存本场持续要求、开关状态、操作记录及最近约 48,000 字符的私聊上下文（随下次分叉附在主会话前缀之后，不写入主会话）。重启后恢复待命，不重发旧指令。「清空记录」会重置本场状态并一并删除相关副驾学习素材，不清主会话。
- **手动采纳。** 未托管时可从建议卡片一键发送或填入编辑。空白输入框出现灰色建议时，`Tab` 只填入可编辑草稿，**不发送**，可用 `Ctrl+Z` 一步撤销。打字或 `Esc` 隐藏建议，输入法组字、候选菜单打开时不占用 `Tab`。
- **模仿用户。** 除了纠错，也看用户怎样追问、重新审视前提、提出方向或推动探索。学的是换个场面仍用得上的做法，不是预测临时起意；猜不准用户想干什么时不给建议。
- **挑选原话。** 记忆维护者标已阅时可以顺手挑片段。例如 `vibe-memory dialogues mark-reviewed <完整sourceKey> --pick-users 2,5`（DSH：`memory_dialogues({action:"mark_reviewed", sourceKey, pickUsers:[2,5]})`）选取 `【用户 · 2】` 和 `【用户 · 5】`。`vibe-memory dialogues picks` 显示 `sourceKey`、从 0 开始的 `offset`，以及挑选当时已阅范围内紧邻的助手正文节选，不写结论。没有新问题、在线对照或副驾真人指点时，攒到 3 场对话或 4 个片段才触发每日研究；`/memory study` 可提前研究，指定问题不消耗无关片段。
- **分开记账。** `vibe-memory dialogues observations --limit 5` 查看最近交手，最多保存 200 组。`replySource` 区分手输（`manual`）、转贴为主（`quoted`）、Tab 原样或修改后发送（`tab`、`tab-edited`）、实际投递的监督者代发（`relay`）。排队、撤回不算投递；不靠文字相同猜来源。
- **看干预结果。** `outcome` 记录下一段助手正文末尾、结束方式及事件序号。新输入或另一条代发到达时截断，不把后续成果归给前一次干预。能取得时，保留干预前后最近一次 `.md`、`.markdown`、`.txt` 成功写入的差异节选（每侧最多 1500 字符），不存完整工具轨迹，不拿今天同路径的文件倒推旧稿。没有原件时，助手的汇报不代表作品确实变好了。
- **学习边界。** 采纳说明建议合用，不算独立预测命中；修改只研究改动，不把建议学成用户口吻。两类 Tab 消息在纯对话里仍是用户发言，另标来源，不作独立盲测答案。自动代发仍单列为 `[监督者代发]`，不算真人意见或授权；私聊和代发不进入真人反馈对照。 仅副驾里的真人原话以 `dsh-supervisor:<主会话 ID>` 单列，供 `deeprecall`、`/memory study` 和后台监督研究查证，不把监督者的回复投影为用户意见。
- 在普通 DSH 会话执行 `/memory study [问题]`，监督维护者会回查包括已阅会话在内的旧交手，候选只记进 `maintainer/supervisor/QUESTIONS.md`（每个问题以 `## ` 开头，随快照保存，不进入 `recall` 或 `deeprecall`），落进 `supervisor/` 留待当面逐条定。新增线索按入库变更排队，每次最多展示 12 条，研究成功只确认展示过的版本。迟到的旧对话、排除项和研究途中追加的消息不会被一并标掉。升级时旧记录排在实时变更之后待复核。`/memory run` 的已阅进度独立。

## 盲测：正文交付类的可选旁证

在 DSH 普通会话输入 `/memory exam [domain]`，只从本地题库 `.meta/judgments.json` 抽未用、未写进 `supervisor/` 的正反交稿，让两个全新的无工具子 Agent 分别拿「无记忆」与「现有 supervisor/」作答。历史对话不再自动抽题：用户的回答就在下一行，现有 `supervisor/` 又是从这些对话里提炼的，考不出真实效果。改代码、写文件类交付的原件早已变化，也不适合盲测。

完成一批后，监督维护者可用 `memory_blind_test` 验证候选：只传 `revision` 是追加，同时传 `replace` 精确指定记忆节选中唯一的原文则是替换，`revision: ""` 表示删除。只改实验组副本，换新题作答，报告附两组实际输入的记忆摘要哈希。盲测不写回正式记忆，也不代表真实任务的检索和干预效果；仍要看新交手里的原件变化与用户裁决。

## 安装

**从 0.6.0 升级**：默认库根目录从 `~/.vibe-memory/memory` 改为 `~/.vibe-memory`。如果数据库在 `~/.vibe-memory/memory/.meta/state.sqlite`，请在升级前将共享配置中的 `"dir"` 设为 `"~/.vibe-memory/memory"`，即可继续使用原库。升级不会搬迁文件。已显式设置 `dir` 或 `VIBE_MEMORY_ROOT` 的用户不受默认值变化影响。

**从 0.4.x 升级**：0.5.0 首次以可写方式打开记忆库时，会将最低写入版本升到 3。共用同一个库的 DSH 插件和 CLI 请同步升级，并重启常驻的 MCP 进程。

### 1. 安装统一 CLI（供任意 Harness 使用）

```powershell
# 从 GitHub Release 下载 shuind-vibe-memory-<version>.tgz 后全局安装（需 Node >= 24.9）
npm install -g ./shuind-vibe-memory-0.7.0.tgz

# 初始化共享配置和 maintainer/memory/AGENTS.md、maintainer/supervisor/AGENTS.md
vibe-memory init
vibe-memory install --dry-run
vibe-memory install
vibe-memory doctor
```

默认在支持共享目录的 Codex、Antigravity、Gemini CLI、Pi 间复用 `~/.agents/skills`，Claude Code 独立安装。可用 `--harness` 指定单端，`vibe-memory uninstall` 只移除本工具安装且未被改动的 Skill。更新后在宿主重新加载 Skills。`init` 只初始化记忆库，不代替用户安装。

可选 MCP：在信任的客户端设置 stdio 命令 `vibe-memory`，参数 `["mcp"]`。Windows 不支持 npm 命令包装器的宿主请用 `node`，参数 `["<doctor 输出的 vibe-memory.mjs 完整路径>", "mcp"]`。只暴露 `recall`、`deeprecall`，无任意命令、写记忆或维护接口；共享 MCP 进程无法自动识别调用方的会话 ID，查历史时请在工具参数里显式传入 `excludeSession`。默认会按 CLI 策略刷新本地索引，`mcp --no-sync` 仅打开已有只读库。可用 `--cwd` 指定检索时的工作目录。不自动改宿主配置。

### 2. 作为 DSH 原生插件安装（可选，获得右侧实时监督者、设置页记忆工作台与原生 recall/deeprecall 工具）

支持 DSH `0.4.0-rc.1` 和 `0.4.0-rc.2`。请按实际使用的 profile 安装。

```powershell
# CLI（以 web profile 为例）
dsh plugin --profile web add ./shuind-vibe-memory-0.7.0.tgz

# DSH Desktop（Windows）：首次启动桌面端完成初始化，完全退出后再在外部终端执行
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add ./shuind-vibe-memory-0.7.0.tgz
```

## 开发与验证

```powershell
pnpm install
pnpm run check
# 可选：将 VIBE_TEST_HYBRID 指向已构建的 dsh-codex-harness/lib/hybrid-executor.js，额外联测 Hybrid。
pnpm run test
pnpm run build
pnpm run pack:check
```

## License

MIT

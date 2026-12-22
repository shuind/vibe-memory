# @shuind/vibe-memory

面向 DeepSeek Harness（DSH `0.3.0-rc.1`–`0.3.0-rc.4`）的跨 Harness 长期记忆插件。

## 什么是 Vibe Memory

**Vibe Memory** 有两层含义：

1. **记的是一个人的 Vibe（Memory of Vibe）**
   它不是碎片事实库、知识图谱，也不是“遇到 X 别做 Y”的机械条文清单。核心记忆 `MEMORY.md` 严格限容（默认 `1,000` Token），持续提炼并**推断**一个人的品味、思想哲学、判断准绳与思考方式；具体项目的脉络、语境与踩坑老实归到 `library/` 的项目文件里，跨项目通用的规律与思想专题与之并存、各归其位，过时或放弃的支线果断归入 `archive/`。
2. **也是可以被 Vibe 的记忆（Memory you can Vibe with）**
   它不是黑盒提取管线，也不是预设死板的分类模板和外部适配器。维护者本身就是一个**真实可对话的 DSH Session**——接入新的外部 Harness、调整记忆颗粒度、纠正一条推断偏差、或理顺项目与通用层的边界，都无需改配置文件或等插件适配，直接像聊天一样对着产出点拨，让记忆在互动中自己长出来。

## 极简架构

- **记忆 ≠ Agent**：具有连续性的是**记忆空间**（支持多空间，如个人 / 公司，按工作区自动匹配）。记忆属于空间目录，不属于某一条会话；随时可以换模型、重置或删掉维护会话而不损任何记忆。
- **维护者即真实 DSH Session**：不重造 Agent 循环、重试、压缩、流式或模型选择器；侧栏自动挂出记忆空间工作区，打开即自动接管为维护会话并排除出同步防回声。
- **前台零注入，只有两个工具**：
  - `recall()`：无参数，立刻返回当前空间的完整 `MEMORY.md`、`library/` 路径及现有文件清单；普通 Agent 用自己原生工具按需翻 `library/`。
  - `deeprecall(query?)`：带上调用方近期对话唤醒维护会话，深查记忆、资料库、封存与跨 Harness 纯对话/原始日志后返回所需上下文。
- **全 Harness 纯对话层（单 SQLite 按行 `zstd` 压缩）**：
  - 复用 Node 24 原生 `node:sqlite` + `node:zlib` `zstd`，零外部依赖；流式解压全文检索，不存未压缩全文副本。
  - DSH 会话原生同步；**不硬编码任何外部 Harness**——Codex、Claude Code、Antigravity、Pi 或公司自研工具等，都由维护会话只读探索格式、写几十行 `.mjs` 脚本放 `.meta/sources/` 并通过 `memory_sources` 登记，后台按 watermark 增量同步。
  - 支持 `/memory export` 或在设置页导出干净纯对话文本 / LRU 自动清理临时文件路径，方便转交其他模型。

## 安装

从 [GitHub Releases](https://github.com/shuind/vibe-memory/releases) 下载对应版本的 `shuind-vibe-memory-<version>.tgz` 后安装到 DSH：

```powershell
# CLI / 默认 profile
dsh plugin add ./shuind-vibe-memory-0.1.0.tgz

# DSH Desktop（Windows）
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add ./shuind-vibe-memory-0.1.0.tgz
```

安装重启后，在 DSH 侧栏打开 **`记忆 · 默认`** 工作区，直接发一句 `建立记忆` 即可开始。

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

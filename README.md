# @shuind/hybrid-memory

面向 DeepSeek Harness（DSH `0.3.0-rc.1`–`0.3.0-rc.4`）的极简跨 Harness 长期记忆插件。

## 核心理念

- **记忆 ≠ Agent**：具有连续性的是**记忆空间**（支持多空间，如个人 / 公司，按工作区自动匹配）。每个空间只有一份严格限容的动态记忆 `MEMORY.md`（默认上限 `1,000` Token）、维护 Agent 自行长出来的 `library/`，以及 `archive/`。
- **维护 Agent 直接就是一个真实 DSH Session**：不重造 Agent 循环、重试、压缩、流式或模型选择器；侧栏自动挂出记忆空间工作区，你可以直接点开看、切换模型/思考强度、直接跟它对话，随时重置/删除会话而不损记忆。
- **前台零注入，只有两个工具**：
  - `recall()`：无参数，立刻返回当前空间的完整 `MEMORY.md`、`library/` 路径及现有文件清单；普通 Agent 直接用自己原生工具按需翻 `library/`。
  - `deeprecall(query?)`：带上当前会话近期对话唤醒该空间的维护 Session，查阅记忆、资料库、封存及跨 Harness 纯对话/原始日志后返回所需上下文。
- **全 Harness 干净纯对话层（单 SQLite 按行 `zstd` 压缩）**：
  - 零外部依赖（复用 Node 24 原生 `node:sqlite` + `node:zlib` `zstd`），流式解压检索，不存未压缩全文副本。
  - DSH 会话原生同步（自动排除维护 Session 自身与子代理防回声）；
  - **不硬编码任何外部 Harness**：其他 Harness（Codex / Claude Code / Antigravity / Pi / 公司自研工具等）由维护 Agent 自己只读探索格式、写小脚本放 `.meta/sources/` 并通过 `memory_sources` 登记，后台按 watermark 增量同步。
  - 支持 `/memory export` 或在设置页导出干净纯对话文本 / LRU 自动清理文件路径，方便转交其他模型。

## 安装

从 [GitHub Releases](https://github.com/shuind/hybrid-memory/releases) 下载对应版本的 `shuind-hybrid-memory-<version>.tgz` 后安装到 DSH：

```powershell
# CLI / 默认 profile
dsh plugin add ./shuind-hybrid-memory-0.1.0.tgz

# DSH Desktop（Windows）
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add ./shuind-hybrid-memory-0.1.0.tgz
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

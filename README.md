# @shuind/dsh-memory

面向 DeepSeek Harness（DSH `0.3.0-rc.1`–`0.3.0-rc.4`）的极简跨 Harness 长期记忆插件。

## 核心理念

- **记忆 ≠ Agent**：具有连续性的是**记忆空间**（可多空间，如个人 / 公司，按工作区自动匹配）。每个空间只有一份严格限容的动态记忆 `MEMORY.md`（默认上限 `1,000` Token）、维护 Agent 自行长出来的 `library/`，以及 `archive/`。
- **维护 Agent 直接就是一个真实 DSH Session**：不重造 Agent 循环、重试、压缩、流式或模型选择器；你可以在 DSH 里直接点开它看、切换模型/思考强度、直接跟它对话，随时重置/删除会话而不损记忆。
- **前台零注入，只有两个工具**：
  - `recall()`：无参数，立刻返回当前空间的完整 `MEMORY.md` 与 `library/` 路径；普通 Agent 直接用自己原生工具翻 `library/`。
  - `deeprecall(query?)`：唤醒该空间的维护 Session，查阅记忆、资料库、封存及跨 Harness 纯对话/原始日志后返回所需上下文。
- **全 Harness 干净纯对话层（单 SQLite 按行 `zstd` 压缩）**：
  - 零外部依赖（复用 Node 24 原生 `node:sqlite` + `node:zlib` `zstd`）。
  - DSH 会话原生同步（自动排除维护 Session 自身与子代理防回声）；
  - **不硬编码任何外部 Harness**：其他 Harness（Codex / Claude Code / Antigravity / Pi / 公司自研工具等）由维护 Agent 自己探索格式、写小脚本放 `.meta/sources/` 并通过 `memory_sources` 登记，后台按书签增量同步。
  - 任意会话支持一键复制干净纯对话正文或导出 LRU 自动清理的临时文件路径，方便直接喂给其他模型。

## 开发与验证

```powershell
pnpm install
pnpm run check
pnpm run test
pnpm run build
```

## License

MIT

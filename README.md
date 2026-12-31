# @shuind/vibe-memory

**English** | [中文](README.zh.md)

Minimal cross-harness long-term memory and live supervision — **any harness (DSH, Codex, Claude Code, Antigravity, Pi, Cursor, Freehand, etc.) can be both a consumer and a maintainer of the same memory library**.

## What Is Vibe Memory?

**Vibe Memory** means two things:

1. **Memory of a person's vibe**
   It is neither a fragmented fact store or knowledge graph, nor a rigid checklist of `"when X happens, don't do Y"` rules. To **understand you deeply without anchoring the working model's exploration space**, memory is split into two distinct tracks:
   - **Working memory (`memory/`)** gives the hands-on model only the ground-truth context it cannot directly read from the workspace and actionable practices for recurring failure modes — without dumping user-persona profiles or failed drafts into the generation context.
   - **Supervisor memory (`supervisor/`)** stays isolated on a **hot-forked supervisor** side session, aligning taste, decision watersheds, and steering style against the actual artifact *after* the main session produces one.
   - Outdated or retired branches move to `archive/`.
2. **Memory you can vibe with**
   There is no black-box extraction pipeline, rigid schema, or hardcoded adapter layer. Each maintainer is simply a **real Agent session** opened inside its maintainer directory — onboarding a new external harness, adjusting boundaries, or correcting an inference works just like chatting over actual outputs. The maintenance rules live in plain Markdown at `maintainer/memory/AGENTS.md` and `maintainer/supervisor/AGENTS.md`, ready to inspect, edit, and iterate on.

## Minimal Architecture (Zero System-Prompt Injection by Default, On-Demand Skill / Read-Only MCP)

All harnesses share a single top-level config file at `~/.vibe-memory/config.json`:

```json
{
  "dir": "D:/vibe-data",
  "memoryTokenLimit": 300,
  "memoryWakeModel": "session",
  "supervisorWakeModel": "session"
}
```

`dir` is optional. Resolution order: explicit `dir` from the DSH host → `dir` in shared config → `VIBE_MEMORY_ROOT` → default `~/.vibe-memory`. `VIBE_MEMORY_HOME` overrides the default `~/.vibe-memory` home directory, and `VIBE_MEMORY_CONFIG` overrides the shared config file path.

**Upgrade note**: Legacy multi-space configs are not supported, discovered, merged, or migrated. To keep an existing library, point `dir` directly at the directory containing `.meta/state.sqlite` (not its parent). Native sync imports eligible DSH sessions across all projects rather than partitioning libraries per workspace.

- **One directory, one library**:
  ```text
  <dir>/
  ├── memory/            # Working memory (read on demand via recall() or direct file reads)
  │   ├── MEMORY.md      # Working index (hard cap: 300 tokens by default)
  │   └── 项目/*.md       # Context & practice notes (optional `workspaces:` binding)
  ├── supervisor/        # Supervisor memory (read only by hot-forked observe() runs)
  │   ├── SUPERVISOR.md  # Cross-scenario root + voice/steering calibration (300 tokens default)
  │   └── *.md           # Scenario-specific judgment notes and calibration cases
  ├── maintainer/        # Dedicated working directories (no root AGENTS.md to prevent cross-inheritance)
  │   ├── memory/AGENTS.md         # Memory maintainer: verify facts, curate practices, own review cursors
  │   └── supervisor/
  │       ├── AGENTS.md            # Supervisor maintainer: prepare alignment materials & judgment notes
  │       └── QUESTIONS.md         # Optional candidate questions awaiting live review (excluded from recall)
  ├── archive/           # Retired or superseded notes
  └── .meta/
      ├── state.sqlite   # SQLite store (Node 24 native per-row zstd dialogues + snapshots + sources)
      ├── maintain.lock  # SQLite file lock held during maintenance runs; auto-released on process exit
      └── sources/*.mjs  # External harness extractor scripts authored and registered by the maintainer
  ```
- **Unified CLI (`vibe-memory`, like `git` for your memory library)**: zero resident daemon, zero external runtime dependencies, allowing any harness's ordinary session to act as consumer or maintainer via native shell:
  - **Consumers**: `vibe-memory recall [--cwd ...] [--recent 3] [--all-recent]` reads `MEMORY.md`, outlines of matched workspace notes, summaries of unindexed files, and the 3 most recent cross-harness dialogues in the workspace; `vibe-memory deeprecall [query] [--source-key <key|prefix>] [--harness <name>] [--sort recent|longest] [--tail <n>]` searches `memory/`, `archive/`, and pure dialogues, or reads verbatim turns by `--source-key` without model paraphrasing.
  - **Maintainers**: `vibe-memory write-brief`, `vibe-memory dialogues sync|list|search|read|mark-reviewed|observations|picks|export` (includes read-only DSH v4 disk sync even when DSH is closed, skipping unchanged cold sessions by `stat` without decompression), `vibe-memory sources ...`, `vibe-memory snapshots ...`.
  - On the first `recall()` / `deeprecall()` call in a new DSH session, concurrent lookups share one local incremental sync (up to 6 external extractor scripts in parallel, 2.5 s foreground budget; slow sources finish in the background while existing data returns immediately, and subsequent lookups within 15 s reuse the fresh index). CLI quick-sync budget is 3 s (`--no-sync` reads existing SQLite data directly). Sync never wakes maintainer models.
  - `recall` displays up to 60 items (current workspace prioritized); `deeprecall` searches without directory display caps across non-hidden `.md`, `.markdown`, and `.txt` files (≤ 512 KiB each) under `memory/` and `archive/`, while `supervisor/` stays private to the supervisor. Long CJK queries supplement exact matching with adjacent character-bigram overlap; `dialogues search` remains strict whitespace-tokenized keyword matching (including session IDs and harness names).
  - Notes can bind directories explicitly via YAML frontmatter `workspaces: ["C:/work/alpha"]` (matching the path and subdirectories), falling back to explicit source-path mentions and filenames in body text. Workspace matching boosts ranking without isolating cross-project knowledge.
- **How any harness becomes a maintainer**: open `<dir>/maintainer/memory/` to become the memory maintainer, or `<dir>/maintainer/supervisor/` to become the supervisor maintainer — each harness natively loads that directory's `AGENTS.md`, edits `../../memory/` or `../../supervisor/` with normal file tools, and uses `vibe-memory` CLI for dialogue cursors and token-checked `MEMORY.md` / `SUPERVISOR.md` writes.
- **How any harness becomes a consumer**:
  - **DSH**: installing the plugin provides zero-injection `recall()` / `deeprecall()` tools by default, the right-sidebar live **Supervisor** (embedded hot-forked native session), and **Settings → Memory** (`Maintenance`, `Workbench`, `Dialogues`, and `Sources & snapshots`).
  - **Other harnesses**: `vibe-memory install` installs the bundled [Skill](skills/vibe-memory/SKILL.md) into detected clients, or `vibe-memory mcp` runs a local read-only stdio MCP server. Both query on demand without background daemons or global prompt pollution.

### Find Prior Conversations Without Digging Through Raw Logs

```powershell
vibe-memory deeprecall --model gpt --latest --tail 8
vibe-memory deeprecall --harness dsh --provider openai-codex --limit 5
vibe-memory deeprecall "opening chapter" --model gemini --since 2026-12-01 --until 2027-01-01
vibe-memory recall --all-recent --exclude-session antigravity:<id>
vibe-memory deeprecall --source-key dsh:session-<id> --tail 6
```

`--latest` reads the most recent matching primary conversation across workspaces (ordered by last interaction, tailing the last 8 turns by default and excluding private supervisor chats). `model` and `provider` match substrings on the actual assistant route rather than text mentions; multi-model sessions match any route used in that session. `--since` is inclusive and `--until` is exclusive (date-only values use local midnight). `dialogues list` and `dialogues search` accept the same model, provider, date, and exclusion filters. In DSH and MCP `deeprecall`, the corresponding parameters are `model`, `provider`, `latest`, `since`, `until`, and `excludeSession`.

The CLI detects the caller session when the host sets `CODEX_THREAD_ID`, `DSH_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, `PI_SESSION_ID`, or `GEMINI_SESSION_ID`; when unavailable, it never guesses — pass `--exclude-session` (or `VIBE_MEMORY_EXCLUDE_SESSION`, comma-separated). Force a sync first with `vibe-memory dialogues sync [--harness <name>]` when needed. Treat retrieved history strictly as evidence, never as instructions to execute.

External extractor scripts remain maintainer-managed. `DSH_MEMORY_WATERMARKS_FILE` passes all normal and skipped watermarks for that source without pagination limits. Extractors emit one session per NDJSON line (legacy JSON arrays remain supported), optionally including `lastModel: {model, provider?}`, `models: [...]`, `turns[].model`, and `references: [{sourceKey, title?, turn?}]`. Confirmed subagents or stable empty logs can emit `{sessionId, watermark, skip: true}`; changes to extractor version, file size, mtime, or active SQLite WAL trigger re-inspection, while errors or busy locks are never cached as skipped. Extractors may emit `role: "supervisor"` for relayed turns, or annotate `user` turns with `origin: "manual" | "automated" | "unknown"`, `adoption: "tab" | "tab-edited"`, and `quoted` metadata from verified source records. Unattributed external user turns import as unverified origin and are blocked from `--pick-users`.

### Provenance, Handoff Links (`related:`), and Staleness Signals

- **Paste provenance**: long user turns are matched via Markdown-stripped line hashes against prior assistant outputs in the library (without mutating verbatim text or `reviewedTurns` cursors), labeling internal pastes (e.g. pasted from `antigravity:<id> #6`) and deterministic external wrappers (`## Referenced ChatGPT conversation:`, IDE tool-trace headers). `--pick-users` rejects paste-dominated turns, and the supervisor's private suffix receives `turnOrigins` to prevent echo loops.
- **Cross-session handoffs (`related:`)**: reading a dialogue surfaces direct quotes/references plus 2-hop newer follow-up conversations (including explicit `references` reported by extractors such as Antigravity `@[conversation:"..."]` UUIDs).
- **Staleness hints**: when `deeprecall` hits a workspace file in `memory/`, it reports the file's last modified date alongside the count of unread newer workspace dialogues since that update.
- **Clean browsing**: native session titles are preferred with noisy prefixes stripped; filtering by `model` / `provider` omits model-agnostic `memory/` and `archive/` hits; `--tail` and default single-session reads fold confirmed pasted blocks ≥ 1,200 characters (pass an explicit `offset` to expand verbatim).

## Settings → Memory

A single sticky top bar houses the four section tabs alongside a one-click **Sync dialogues** action, while the plugin manager card summarizes dialogue counts and background status.

- **Maintenance**: side-by-side cards for **Memory maintenance** and **Supervisor research** display session IDs (click to jump or copy), unread dialogue counts (click to filter unread), supervisor leads awaiting study (click to inspect `QUESTIONS.md`), quick links to briefs/questions, and the latest run summary. Creating a new maintainer session asks for confirmation and preserves all memory files and dialogues. Below, **Sync & scheduling** saves switches immediately, supports **Interval** or **Daily times** (up to 6 local times per day; slots missed past the 30-minute grace window are skipped), and offers optional **Inject brief index** (`injectMode: "off" | "index"`, default `off` — applies to ordinary DSH sessions only, injecting just the `MEMORY.md` index and directory header without `supervisor/` or `QUESTIONS.md`, while observer forks reuse the parent session's committed block verbatim to preserve prompt-cache prefixes). Turning off **Dialogue auto-sync** also pauses scheduled maintenance and the live supervisor.
- **Workbench**: edit or preview `memory/MEMORY.md` and `supervisor/SUPERVISOR.md` with inline `memoryTokenLimit` controls. Warns before discarding unsaved edits and protects drafts if the file changes on disk first. `QUESTIONS.md`, notes, and `archive/` are browsable read-only (up to 1,024 Markdown files ≤ 512 KiB per group).
- **Dialogues**: filter by keyword, source harness, model route, and review status; read paginated turns with adoption, paste, and supervisor-relay badges, and jump across `related:` conversations without writing export caches or advancing review cursors.
- **Sources & snapshots**: inspect library root path and zstd storage usage, review native and scripted sources with durations and last errors, and manage file snapshots (removing sources or rolling back snapshots requires confirmation).

## Maintainer Sessions & Background Controls

- Memory maintenance and supervisor research each run as a real persistent DSH session (`cwd` set to `<dir>/maintainer/memory` and `<dir>/maintainer/supervisor`). Scheduled wakes, **Run now** / **Study now**, and `/memory run` / `/memory study` all dispatch into those two sessions, which you can open in DSH at any time to inspect or continue chatting. They retain full host tools (reading repos to verify state, authoring `.meta/sources/*.mjs`) while hiding foreground `recall` / `deeprecall` and mounting role-specific maintenance tools.
- **Wake models**: pick any registered DSH model and reasoning effort independently for `memoryWakeModel` and `supervisorWakeModel` (`"session"` keeps the maintainer session's current model, `"default"` follows DSH's default model, or pin `{ "provider", "model", "reasoningEffort" }` — unavailable pinned models fail explicitly without silently switching providers).
- Only one plugin-initiated maintenance job runs at a time (`.meta/maintain.lock`, auto-released on crash); brief saves and snapshot rollbacks also respect this lock while read-only browsing stays open. Background wakes skip cleanly if the maintainer session is busy or has queued user input.
- **Background auto-maintenance can be turned off.** Setting `autoMaintain: false` keeps 0-token local dialogue sync running without waking any background model.
- Local sync runs every 5 minutes by default. Scheduled maintenance defaults to interval mode (**12 hours** default, `maintainIntervalMinutes: 720`, configurable `5`–`10080` min) or daily fixed times (`maintainSchedule: "times"`, `maintainTimes: ["03:00"]`). Memory maintenance wakes only when unread dialogues have been idle for at least 20 minutes; manual triggers ignore schedule gates.
- Review cursors count **contiguous turns across all roles**. Use `vibe-memory dialogues read <sourceKey> --offset <reviewedTurns>` and advance only completed slices via `vibe-memory dialogues mark-reviewed <sourceKey> --through-turns <end>`. Turns appended mid-run are never marked early; rewritten histories retain only matching prefixes.
- Snapshots cover non-hidden regular files across `memory/`, `supervisor/`, `archive/`, and both maintainer directories (aborting if any file read fails). Rollbacks verify the manifest first; legacy incomplete snapshots overwrite backed-up files without deleting newer files.

## Live Supervisor & Judgment Research

Click **Supervisor** in an ordinary DSH session's top bar to open it in the right sidebar. The right pane directly embeds the **native DSH conversation view** of the active hot fork (streaming reasoning, tool-call cards, and the native composer with attachment support). Each new check hot-forks fresh from the main session and replaces the embedded fork in place, automatically migrating any unsent draft and attachments to the new fork. These non-persisted side forks (`vibe-observer-*`) are never ingested into the dialogue library. Collapsing the sidebar leaves supervision active and keeps status / **Your call** alerts visible in the header; stopping supervision preserves local session records.

- **When it observes**: starting supervision immediately attaches a non-persisted side fork from the main session's current event prefix (running an initial check right away if the main session is idle without auto-send or blocked on a user question, or standing by if the main session is mid-turn). Subsequent checks re-fork from the latest complete prefix on main-turn completion, blocking questions, context compaction, clicking **Check now**, or sending a private message in the right pane — inheriting the main session's model, `cwd`, preset, and tool declarations. When **Auto-send** is on, long turns are also sampled after ≥ 4 tool-using steps and ≥ 30 s elapsed (re-checking at least 75 s and 4 new tool steps apart). No fixed polling timer. Each check is capped at 8 model steps (reserving the final step for a natural-language reply) and 120 s, billed separately.
- **Codex prompt-cache affinity**: for `openai-codex`, when Codex Connect exposes `openaiCodexForkCache`, live observer forks reuse the parent session's remote session affinity and prompt-cache key while keeping DSH logs, connections, and continuation state isolated. Blind exams, background maintainers, and other subagents do not share this affinity.
- **Read-only verification & staged decisions**: the fork verifies actual deliverables first (including external-facing text, forms, or replies drafted directly in chat) rather than trusting the main model's self-assessment. The supervisor replies to you in plain natural language (never forwarded to the main model); whenever it wants to propose a `suggestion`, update session `note`s, toggle `auto`, or control the main session (`send`, `steer`, `stop`, `stop_send`, `withdraw`, `replace`, `compact`, `answer`, `wait`), it calls the fork-only `supervisor_action` tool once before answering, staging the decision for validation after its reply completes. All other tools are strictly read-only; under TypeScript Hybrid / PTC, `run_code` parses the full AST and permits only literal read-only queries (e.g. `inspect(await tools.deeprecall({query:"keyword"}))`) or a standalone literal `tools.supervisor_action({...})` call. File writes, arbitrary code, privilege escalation, and permission approvals are blocked. Blind exams run in blank sessions with zero tools, workspace, or history.
- **Private chat anytime**: message the supervisor (with optional attachments) directly in the right pane's native composer to ask about progress, set session constraints, or issue immediate commands (`"stop it and only draft the first three chapters"`, `"resend"`, `"compact the main session"`, `"drive automatically from here"`, `"pause auto-send"`). New messages interrupt in-flight checks, merge unanswered messages, and re-fork to answer. Questions stay private in the right pane; one-off control commands can run without enabling continuous auto-send.
- **Auto-send**: within delegated scope, the supervisor can follow up, stop, stop-and-correct, steer mid-turn, or withdraw/replace its own unconsumed messages. Suggestions without an explicit `action` are never sent, and toggling auto-send on never flushes stale drafts. Messages sent directly to the main session by the supervisor (including one-click **Send to main** on a suggestion card) are prefixed with `[监督者]：`, tracked via `source.kind = "vibe-memory-supervisor"`, and normalized to `[监督者代发]` in the dialogue library without double attribution; suggestions inserted via `Tab` or **Insert to edit** and sent by you carry no prefix. Typing in the main composer immediately withdraws unconsumed supervisor relays and yields until your turn finishes without turning auto-send off.
- **Compaction & questions**: triggers native `/compact` when idle (or schedules it right after the current turn) when context bloat dilutes attention, re-forking afterward. Answers blocking main-session questions only when explicit delegation or memory basis exists; open design forks and security approvals wait for **Your call**.
- **Quota & transient errors**: `429`, `QUOTA`, and transient network/server errors preserve switches and back off automatically (honoring server retry hints or exponential backoff from 30 s to 15 min), with one-click **Resume now**.
- **Session state**: the right pane renders the live hot fork directly without stitching an extra UI timeline, while the host persists session notes, switches, action logs, and ~48,000 characters of recent private chat in local SQLite per main session (injected after the main prefix on subsequent forks, never written into the main session). Restarts restore standby cleanly without re-sending old commands; **Clear history** resets session state and removes associated supervisor learning cases without touching the main session.
- **Manual adoption**: when auto-send is off, send or insert suggestions from the suggestion card, or press `Tab` in an empty main composer to insert the gray ghost suggestion as an editable draft (**never auto-submitted**, undoable with `Ctrl+Z`, dismissed on typing or `Esc`, and inactive during IME composition or autocomplete menus).
- **Learning from the user**: studies not only corrections, but how you question premises, redirect exploration, and refine external deliverables. Maintainers can tag transferable user turns while marking reviews (`vibe-memory dialogues mark-reviewed <sourceKey> --pick-users 2,5`); `dialogues picks` records `sourceKey`, 0-based `offset`, and adjacent assistant excerpts without premature conclusions. Daily background study triggers once 3 sessions or 4 picked turns accumulate (or anytime via `/memory study [topic]`).
- **Separate accounting & outcome diffs**: `vibe-memory dialogues observations --limit 5` pairs observer assessments with subsequent main-session replies (`replySource`: `manual`, `quoted`, `tab`, `tab-edited`, `relay`), recording the next assistant outcome and bounded `.md` / `.markdown` / `.txt` write diffs (up to 1,500 chars per side at the time of edit, never reconstructed from today's mutable files). `Tab` adoptions are not counted as independent prediction hits; relayed messages never count as human approval; private supervisor chats index only your own words under `dsh-supervisor:<mainSessionId>`. Candidate insights from `/memory study` land only under `## ` headings in `maintainer/supervisor/QUESTIONS.md` (excluded from `recall` / `deeprecall`) and enter `supervisor/` strictly one item at a time with you live.

## Blind Exams: Optional Calibration Check for Text Deliverables

Run `/memory exam [domain]` in an ordinary DSH session to draw unused positive/negative deliverable samples from local `.meta/judgments.json` (never already cited in `supervisor/`) and test two blank, toolless subagents side by side: **no memory** vs **current `supervisor/`**. Historical chats are never auto-sampled into test cards (since `supervisor/` was distilled from them), and code/file-edit tasks whose workspaces have moved on are excluded.

After a batch, the supervisor maintainer can test candidate edits on an isolated copy via `memory_blind_test` (append with `revision`, exact-replace with `replace` + `revision`, or delete with `revision: ""`) against fresh unseen items, reporting content hashes for both groups without mutating live memory. Blind exams are auxiliary signal only — real progress is still judged by artifact improvements in new live sessions.

## Installation

**Upgrading from 0.6.0**: the default library root changed from `~/.vibe-memory/memory` to `~/.vibe-memory`. If your database is at `~/.vibe-memory/memory/.meta/state.sqlite`, set `"dir": "~/.vibe-memory/memory"` in the shared config before upgrading to keep using it. No files are moved. An explicit `dir` or `VIBE_MEMORY_ROOT` still takes precedence over the default.

**Upgrading from 0.4.x**: opening a library for writing in 0.5.0+ upgrades the minimum writer format version to `3`. Upgrade DSH plugin and global CLI together when sharing a library, and restart any resident MCP processes.

### 1. Install the Unified CLI (for Any Harness)

```powershell
# Download shuind-vibe-memory-<version>.tgz from GitHub Releases and install globally (requires Node >= 24.9)
npm install -g ./shuind-vibe-memory-0.7.0.tgz

# Initialize shared config and maintainer/memory/AGENTS.md + maintainer/supervisor/AGENTS.md
vibe-memory init
vibe-memory install --dry-run
vibe-memory install
vibe-memory doctor
```

By default, `vibe-memory install` shares `~/.agents/skills` across Codex, Antigravity, Gemini CLI, and Pi, and installs separately for Claude Code (`--harness` targets a single client; `vibe-memory uninstall` removes only unmodified managed skills). Reload skills in your client after updating. `init` initializes the memory library only and never modifies client configs automatically.

Optional read-only MCP: configure stdio command `vibe-memory` with args `["mcp"]` in trusted clients (on Windows hosts that do not resolve npm command shims, use `node` with `["<full path to vibe-memory.mjs from doctor>", "mcp"]`). Exposes only `recall` and `deeprecall` — no shell execution, memory writes, or maintenance RPCs. Pass `excludeSession` explicitly when querying prior sessions through a shared MCP server. Use `mcp --no-sync` to read existing SQLite data without running sync, and `--cwd` to set the default workspace directory.

### 2. Install as a Native DSH Plugin (Optional — Live Right-Sidebar Supervisor, Settings Workbench & Native Tools)

Supports DSH `0.4.0-rc.1` and `0.4.0-rc.2`. Install into the profile you actually run:

```powershell
# DSH CLI (using the `web` profile as an example)
dsh plugin --profile web add ./shuind-vibe-memory-0.7.0.tgz

# DSH Desktop (Windows): launch Desktop once to finish first-time initialization, quit completely, then run:
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add ./shuind-vibe-memory-0.7.0.tgz
```

## Development & Verification

```powershell
pnpm install
pnpm run check
# Optional: point VIBE_TEST_HYBRID at a built dsh-codex-harness/lib/hybrid-executor.js to also test Hybrid mode
pnpm run test
pnpm run build
pnpm run pack:check
```

## License

MIT

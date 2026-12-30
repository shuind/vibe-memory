/** Minimal dedicated tools mounted ONLY inside the Maintenance Agent's own DSH Session. */
import fs from 'node:fs'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { runBlindExam } from './blind-exam.ts'
import type { BriefTarget, MaintainerRole, SpacePaths } from '../storage/space-fs.ts'
import {
  atomicWriteText,
  briefFileLabel,
  captureSpaceSnapshotFiles,
  MemoryBudgetError,
  readBriefText,
  writeBriefTextEnforced,
} from '../storage/space-fs.ts'
import { formatDialogueRead, type MemorySqliteStore } from '../storage/sqlite-store.ts'
import { estimateTokens } from '../storage/tokens.ts'
import { runRegisteredSourceScript } from '../sync/script-runner.ts'

const studyReaders = new Set(['read', 'inspect', 'glob', 'grep', 'read_image', 'activate_tools'])
const studyActions = new Set(['list', 'search', 'read', 'observations', 'picks'])

/** A study uses the live maintainer, but has no general writer, command interpreter or exam access. */
export function scopeSupervisorStudy(agent: Agent, paths: SpacePaths): () => void {
  const tools = agent.ctx.get('tools')
  if (!tools) throw new Error('监督研究需要 DSH 工具服务。')
  const questions = defineTool({
    name: 'memory_questions',
    description: '不传参数读取 ./QUESTIONS.md；传 content 保存完整 Markdown，保留其他待核问题。',
    parameters: { content: { type: 'string', description: '完整 QUESTIONS.md，按 ## 标题分节。' } },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute({ content }) {
      const file = paths.questionsFile
      const stat = fs.lstatSync(file, { throwIfNoEntry: false })
      if (stat && (!stat.isFile() || stat.size > 128 * 1024)) throw new Error('QUESTIONS.md 不是普通文件或过大。')
      if (content === undefined) return stat ? fs.readFileSync(file, 'utf8') : ''
      if (Buffer.byteLength(content) > 128 * 1024) throw new Error('QUESTIONS.md 不得超过 128 KiB。')
      atomicWriteText(file, content)
      return '已保存 ./QUESTIONS.md。'
    },
  })
  const effects = [tools.register(questions)]
  const close = () => { for (const dispose of effects.splice(0).reverse()) dispose() }
  try {
    if (!tools.get(questions.name, agent) || !tools.get('memory_dialogues', agent)) {
      // A hybrid root normally hides these two tools inside run_code. Mount a reversible,
      // agent-local native view instead. Disposing setRoot() would leave a dead root in rc.1.
      const dialogues = tools.getRegistration('memory_dialogues', agent)
      if (!dialogues) throw new Error('监督研究需要 memory_dialogues。')
      const direct = tools.getAll(agent).filter(t => studyReaders.has(t.name))
      const entries = [...direct, dialogues, questions]
      effects.push(tools.setHosts({
        include: () => () => {},
        register: () => { throw new Error('监督研究期间不新增工具。') },
        get: (name, viewer) => viewer === agent ? entries.find(t => t.name === name) : undefined,
        getAll: viewer => viewer === agent ? entries : [],
      }))
    }
    effects.push(tools.guard(exec => {
      if (exec.name === questions.name || studyReaders.has(exec.name)) return
      if (exec.name === 'memory_dialogues' && studyActions.has((exec.arguments as { action: string }).action)) return
      return '非当面监督研究只允许查证和通过 memory_questions 写 ./QUESTIONS.md。'
    }))
    // Release before a queued face-to-face turn starts, even if whenIdle() is still pending.
    effects.push(agent.ctx.on('session/event', (session, event) => {
      if (session.id === agent.id && event.type === 'turn/end') close()
    }))
    return close
  } catch (err) {
    close()
    throw err
  }
}

export interface MaintainerToolsDeps {
  readonly host?: Context
  /** Memory maintainer: memory brief, sources, reviewed cursor. Supervisor maintainer: supervisor brief, observations, exam. */
  readonly role?: MaintainerRole
  /** Only these source keys, up to their counts at wake time, can be acknowledged. */
  readonly reviewLimits?: ReadonlyMap<string, number>
  /** Live variant for a persistent session: wake-time limits while a plugin wake runs, none in face-to-face chat. */
  readonly getReviewLimits?: () => ReadonlyMap<string, number> | undefined
  readonly paths: SpacePaths
  readonly store: MemorySqliteStore
  readonly getTokenLimit: () => number
  readonly syncNow?: (signal?: AbortSignal) => Promise<unknown>
}

export function buildMaintainerTools(deps: MaintainerToolsDeps): ToolDefinition[] {
  const role = deps.role
  const reviewLimits = () => deps.getReviewLimits?.() ?? deps.reviewLimits
  const writeBriefTool = defineTool({
    name: 'memory_write_brief',
    description: 'Write MEMORY.md (working agent memory) or SUPERVISOR.md (supervisor core thought & speaking style) for this memory space with automatic pre-write snapshot and strict token-budget enforcement.',
    parameters: {
      target: {
        type: 'string',
        enum: ['memory', 'supervisor'],
        description: 'Which brief file to write: "memory" (MEMORY.md, default) or "supervisor" (SUPERVISOR.md).',
      },
      content: {
        type: 'string',
        required: true,
        description: 'Complete new contents for the selected brief file.',
      },
      reason: {
        type: 'string',
        description: 'Short description of what changed (stored with the rollback snapshot).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          target: { type: 'string', required: true },
          tokens: { type: 'number', required: true },
          limit: { type: 'number', required: true },
          bytes: { type: 'number', required: true },
          path: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Saved ${value.target === 'supervisor' ? 'SUPERVISOR.md' : 'MEMORY.md'} (${value.tokens} / ${value.limit} tokens, ${value.bytes} bytes) at ${value.path}`,
      }],
    },
    async execute(args) {
      const target: BriefTarget = args.target === 'supervisor' || (args.target === undefined && role === 'supervisor') ? 'supervisor' : 'memory'
      if (role !== undefined && target !== role) {
        throw new Error(target === 'supervisor' ? 'SUPERVISOR.md 归监督维护者。' : 'MEMORY.md 归记忆维护者。')
      }
      const label = briefFileLabel(target)
      const content = String(args.content ?? '')
      const reason = typeof args.reason === 'string' && args.reason.trim().length > 0
        ? args.reason.trim()
        : `maintainer update ${label}`
      const limit = deps.getTokenLimit()
      const currentTokens = estimateTokens(content)
      if (currentTokens > limit) {
        const bytes = Buffer.byteLength(content, 'utf8')
        throw new MemoryBudgetError(currentTokens, limit, bytes, label)
      }
      const before = captureSpaceSnapshotFiles(deps.paths)
      const prevText = readBriefText(deps.paths, target)
      if (prevText !== content.replace(/\r\n/g, '\n')) {
        deps.store.saveSnapshot(`before: ${reason}`, before)
      }
      const saved = writeBriefTextEnforced(deps.paths, target, content, limit)
      return {
        ok: true,
        target,
        tokens: saved.tokens,
        limit,
        bytes: saved.bytes,
        path: saved.path,
      }
    },
  })

  const dialogueActions = ['sync', 'list', 'search', 'read', 'mark_reviewed', 'observations', 'picks']
  const dialoguesTool = defineTool({
    name: 'memory_dialogues',
    description: 'Sync, list, full-text search, read (zstd-decompressed), or mark reviewed pure dialogues stored in this space SQLite database.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: dialogueActions,
        description: 'Operation on the dialogue store. picks lists pending original user turns selected for study. observations lists separate before/after supervisor cases, NOT user opinions.',
      },
      sort: {
        type: 'string',
        enum: ['recent', 'longest'],
        description: 'Sort order for action="list" (default "recent"; use "longest" to find deep multi-turn discussions).',
      },
      query: {
        type: 'string',
        description: 'Search text for action="search".',
      },
      harness: {
        type: 'string',
        description: 'Optional harness filter (e.g. "dsh" or a registered source name).',
      },
      sourceKey: {
        type: 'string',
        description: 'Target sourceKey (e.g. "dsh:<id>"), sessionId, or unique prefix for action="read".',
      },
      sourceKeys: {
        type: 'array',
        items: { type: 'string' },
        description: 'List of sourceKeys for action="mark_reviewed".',
      },
      throughTurns: {
        type: 'number',
        description: 'With mark_reviewed and one exact sourceKey: absolute count through the last fully processed turn (all roles). Use the read header, so later appends stay unread.',
      },
      pickUsers: {
        type: 'array', items: { type: 'number' },
        description: 'Optional with mark_reviewed and one exact sourceKey: N from 【用户 · N】 for reusable original examples of initiative, questions, reframing, exploration or correction. No Tab replies.',
      },
      onlyUnreviewed: {
        type: 'boolean',
        description: 'When true with action="list", return only unreviewed dialogues.',
      },
      limit: {
        type: 'number',
        description: 'Max items to return (default 20).',
      },
      offset: {
        type: 'number',
        description: 'Zero-based offset. For assigned memory work, read starts at reviewedTurns by default. Pass 0 to read from the beginning.',
      },
      tail: {
        type: 'number',
        description: 'With action="read", return the latest N turns instead of starting from offset 0.',
      },
      maxChars: {
        type: 'number',
        description: 'Max characters returned for action="read" (default 24000).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const action = String(args.action)
      if (!dialogueActions.includes(action)) throw new Error(`Unsupported memory_dialogues action: ${action}`)
      const harness = typeof args.harness === 'string' && args.harness.trim().length > 0 ? args.harness.trim() : undefined
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 20
      const offset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0

      if (action === 'sync') {
        const summary = deps.syncNow !== undefined
          ? await deps.syncNow(exec.signal)
          : { note: 'sync callback unavailable' }
        const stats = deps.store.stats()
        return { text: JSON.stringify({ synced: summary, stats }, null, 2) }
      }

      if (action === 'observations') {
        return { text: JSON.stringify(deps.store.observerCases(Math.min(limit, 20), args.onlyUnreviewed === true)) }
      }

      if (action === 'picks') {
        return { text: JSON.stringify(deps.store.pendingPicks(limit)) }
      }

      if (action === 'list') {
        const sort = args.sort === 'longest' ? 'longest' : 'recent'
        const items = deps.store.listDialogues({
          ...(harness !== undefined ? { harness } : {}),
          ...(args.onlyUnreviewed === true ? { onlyUnreviewed: true } : {}),
          sort,
          limit,
          offset,
        })
        return { text: JSON.stringify({ count: items.length, sort, items }, null, 2) }
      }

      if (action === 'search') {
        const query = typeof args.query === 'string' ? args.query : ''
        const hits = deps.store.searchDialogues(query, {
          ...(harness !== undefined ? { harness } : {}),
          limit,
        })
        return { text: JSON.stringify({ count: hits.length, hits }, null, 2) }
      }

      if (action === 'read') {
        const sourceKey = typeof args.sourceKey === 'string' ? args.sourceKey.trim() : ''
        if (!sourceKey) throw new Error('sourceKey is required for action="read"')
        const resolved = deps.store.resolveDialogue(sourceKey)
        if (resolved.status === 'not_found') return { text: JSON.stringify({ found: false, sourceKey }) }
        if (resolved.status === 'ambiguous') {
          return { text: JSON.stringify({ found: false, ambiguous: true, sourceKey, matches: resolved.matches }, null, 2) }
        }
        const dlg = resolved.dialogue
        const ceiling = reviewLimits()?.get(dlg.sourceKey)
        const tail = typeof args.tail === 'number' && Number.isFinite(args.tail) && args.tail > 0 ? args.tail : undefined
        const maxChars = typeof args.maxChars === 'number' && args.maxChars > 0 ? Math.min(args.maxChars, 120_000) : 24_000
        return { text: formatDialogueRead(dlg, {
          offset: args.offset === undefined && ceiling !== undefined ? dlg.reviewedTurns : offset,
          ...(tail !== undefined ? { tail } : {}),
          maxChars,
        }, ceiling) }
      }

      if (action === 'mark_reviewed') {
        if (role === 'supervisor') throw new Error('已阅标记归记忆维护者，监督维护者不标。')
        const keys = Array.isArray(args.sourceKeys)
          ? args.sourceKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
          : typeof args.sourceKey === 'string' && args.sourceKey.trim().length > 0
            ? [args.sourceKey.trim()]
            : []
        const pickUsers = Array.isArray(args.pickUsers) ? args.pickUsers : []
        const throughTurns = args.throughTurns
        const updated = deps.store.markReviewed(keys, Date.now(), pickUsers, throughTurns, reviewLimits())
        return { text: JSON.stringify({ updated, keys, pickUsers, throughTurns }) }
      }

      throw new Error(`Unsupported memory_dialogues action: ${action}`)
    },
  })

  const sourcesTool = defineTool({
    name: 'memory_sources',
    description: 'Manage external harness extractor scripts registered in this memory space. Use this after writing a small script in .meta/sources/ to pull clean pure dialogues from any harness.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'register', 'toggle', 'remove', 'run'],
        description: 'Source registry action.',
      },
      name: {
        type: 'string',
        description: 'Source / harness name (e.g. "codex", "claude-code", "company-cli").',
      },
      scriptPath: {
        type: 'string',
        description: 'Path to the extractor script (relative to space dir or absolute).',
      },
      command: {
        type: 'string',
        description: 'Optional interpreter command prefix (auto-detected for .js/.mjs/.py/.ps1/.sh when omitted).',
      },
      description: {
        type: 'string',
        description: 'Short description of what this source collects.',
      },
      enabled: {
        type: 'boolean',
        description: 'Enable/disable flag for action="register" or action="toggle".',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const action = String(args.action)
      if (action === 'list') {
        return { text: JSON.stringify({ sourcesDir: deps.paths.sourcesDir, sources: deps.store.listSources() }, null, 2) }
      }
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      if (!name) throw new Error('name is required')

      if (action === 'register') {
        const scriptPath = typeof args.scriptPath === 'string' ? args.scriptPath.trim() : ''
        if (!scriptPath) throw new Error('scriptPath is required for action="register"')
        const registered = deps.store.registerSource({
          name,
          scriptPath,
          ...(typeof args.command === 'string' && args.command.trim().length > 0 ? { command: args.command.trim() } : {}),
          ...(typeof args.description === 'string' && args.description.trim().length > 0 ? { description: args.description.trim() } : {}),
          ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
        })
        return { text: JSON.stringify({ registered }, null, 2) }
      }

      if (action === 'toggle') {
        const enabled = args.enabled !== false
        const updated = deps.store.setSourceEnabled(name, enabled)
        return { text: JSON.stringify({ updated, name, enabled }) }
      }

      if (action === 'remove') {
        const removed = deps.store.removeSource(name)
        return { text: JSON.stringify({ removed, name }) }
      }

      if (action === 'run') {
        const source = deps.store.listSources().find(s => s.name === name)
        if (!source) throw new Error(`Unknown registered source: ${name}`)
        const result = await runRegisteredSourceScript(source, deps.paths.rootDir, deps.store, {
          ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
        })
        return { text: JSON.stringify(result, null, 2) }
      }

      throw new Error(`Unsupported memory_sources action: ${action}`)
    },
  })

  const blind = defineTool({
    name: 'memory_blind_test',
    description: '正文交付类的可选旁证：只从本地题库抽未用、未写进 supervisor/ 的正反交稿，对比无记忆与现有 supervisor/ 的判断。domain 限定题组；revision 提交尚未写入的假说，换新题验证。每题两个无工具新子会话独立作答后才揭晓，另计用量。',
    parameters: {
      domain: { type: 'string', description: '只考本地 judgments.json 中指定的领域。' },
      revision: { type: 'string', description: '待检验的新理解（最多900字），不能包含考题和答案。与 replace 同用时可传空串测试删除。' },
      replace: { type: 'string', description: '可选：在盲测记忆节选中唯一命中的原文（最多900字），仅在实验组用 revision 替换，不写文件。' },
    },
    output: { schema: { type: 'string' }, render: (_, text) => [{type:'text', text}] },
    async execute(args, exec) {
      if (!deps.host || !exec.agent) throw new Error('需要 DSH 维护会话。')
      const result = await runBlindExam(deps.host, exec.agent, deps.store, deps.paths, {
        ...(typeof args.domain === 'string' ? { domain: args.domain } : {}),
        ...(typeof args.revision === 'string' ? { revision: args.revision } : {}),
        ...(typeof args.replace === 'string' ? { replace: args.replace } : {}),
      }, exec.signal)
      return JSON.stringify(result)
    },
  })
  if (role === 'memory') return [writeBriefTool, dialoguesTool, sourcesTool]
  if (role === 'supervisor') return [writeBriefTool, dialoguesTool, ...(deps.host ? [blind] : [])]
  return [writeBriefTool, dialoguesTool, sourcesTool, ...(deps.host ? [blind] : [])]
}

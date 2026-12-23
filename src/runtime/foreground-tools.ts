/**
 * Foreground tools exposed to ordinary DSH sessions.
 *
 * Strictly TWO tools, ZERO system-prompt injection:
 * - `recall()`: zero-parameter immediate read of the active space's MEMORY.md + paths.
 * - `deeprecall({ query? })`: delegates deep recall to the space's Maintenance Session.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { MemoryRuntime } from './manager.ts'
import { formatLibraryRecallBlocks } from '../storage/library-index.ts'
import { formatRecentDialoguesWindow } from '../storage/sqlite-store.ts'
import { extractTextBlocks } from '../sync/dsh-dialogue.ts'

function readCallerCwd(exec: { agent?: unknown }): string | undefined {
  const agent = exec.agent as { session?: { header?: { cwd?: unknown } } } | undefined
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
}

function readCallerSessionId(exec: { agent?: unknown }): string | undefined {
  const agent = exec.agent as { id?: unknown; session?: { id?: unknown; header?: { id?: unknown } } } | undefined
  const raw = agent?.id ?? agent?.session?.id ?? agent?.session?.header?.id
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

async function readCallerRecentDialogue(exec: { agent?: unknown }, maxChars = 4000): Promise<string | undefined> {
  type EventLike = {
    type?: string
    data?: {
      message?: { content?: unknown; source?: { kind?: unknown } }
      content?: unknown
      source?: { kind?: unknown }
    }
  }
  const session = (exec.agent as {
    session?: {
      readEvents?: (fromSeq?: number) => Promise<readonly EventLike[]>
      snapshotEvents?: (fromSeq?: number) => readonly EventLike[]
      events?: readonly EventLike[]
    }
  } | undefined)?.session
  if (session === undefined) return undefined

  let events: readonly EventLike[] = []
  if (typeof session.readEvents === 'function') {
    try { events = await session.readEvents() } catch {}
  }
  if (events.length === 0 && typeof session.snapshotEvents === 'function') {
    try { events = session.snapshotEvents() } catch {}
  }
  if (events.length === 0 && Array.isArray(session.events)) {
    events = session.events
  }
  if (events.length === 0) return undefined

  const lines: string[] = []
  for (const ev of events.slice(-32)) {
    if (ev.type === 'user/message') {
      const msg = ev.data?.message !== undefined && typeof ev.data.message === 'object' ? ev.data.message : ev.data
      const kind = msg?.source?.kind
      if (kind !== undefined && kind !== 'user' && kind !== 'human') continue
      const text = extractTextBlocks(msg?.content)
      if (text) lines.push(`User: ${text}`)
    } else if (ev.type === 'assistant/message') {
      const text = extractTextBlocks(ev.data?.message?.content)
      if (text) lines.push(`Assistant: ${text}`)
    }
  }
  if (lines.length === 0) return undefined
  const joined = lines.slice(-8).join('\n\n')
  return joined.length > maxChars ? joined.slice(-maxChars) : joined
}

export function buildForegroundMemoryTools(runtime: MemoryRuntime): ToolDefinition[] {
  const recallTool = defineTool({
    name: 'recall',
    description: 'Recall the user\'s current bounded memory (MEMORY.md), the live L0 library/ catalog with one-line summaries (plus L1 heading outline for the current workspace project), and recent cross-harness dialogues from the same workspace. Call this with no arguments when prior experience, taste, collaboration boundaries, or recent activity may help.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          space: { type: 'string', required: true },
          label: { type: 'string', required: true },
          memory: { type: 'string', required: true },
          tokens: { type: 'number', required: true },
          limit: { type: 'number', required: true },
          rootDir: { type: 'string', required: true },
          memoryFile: { type: 'string', required: true },
          libraryDir: { type: 'string', required: true },
          libraryFiles: { type: 'array', items: { type: 'string' }, required: true },
          libraryEntries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                sizeBytes: { type: 'number', required: true },
                summary: { type: 'string', required: true },
                matchedWorkspace: { type: 'boolean', required: true },
                headings: { type: 'array', items: { type: 'string' }, required: true },
              },
            },
          },
          archiveDir: { type: 'string', required: true },
          recentDialogues: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sourceKey: { type: 'string', required: true },
                harness: { type: 'string', required: true },
                title: { type: 'string', required: true },
                cwd: { type: 'string', required: true },
                updatedAt: { type: 'number', required: true },
                turnCount: { type: 'number', required: true },
                lastUserText: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const libraryBlock = formatLibraryRecallBlocks(value.libraryEntries)
        const recentBlock = formatRecentDialoguesWindow(value.recentDialogues)
        return [{
          type: 'text',
          text: [
            `[Memory Space: ${value.label} (${value.space}) | ${value.tokens}/${value.limit} tokens]`,
            `MEMORY.md: ${value.memoryFile}`,
            value.libraryFiles.length > 0
              ? `library/: ${value.libraryDir} (${value.libraryFiles.length} files)`
              : `library/: ${value.libraryDir} (empty)`,
            `archive/: ${value.archiveDir}`,
            ``,
            value.memory.trim().length > 0 ? value.memory : '(MEMORY.md is currently empty.)',
            ...(libraryBlock ? [``, libraryBlock] : []),
            ...(recentBlock ? [``, recentBlock] : []),
          ].join('\n'),
        }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const cwd = readCallerCwd(exec)
      const excludeSessionId = readCallerSessionId(exec)
      return runtime.recallFresh({
        ...(cwd !== undefined ? { cwd } : {}),
        ...(excludeSessionId !== undefined ? { excludeSessionId } : {}),
        ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
      })
    },
  })

  const deepRecallTool = defineTool({
    name: 'deeprecall',
    description: 'Ask the memory maintainer agent to deeply recall context across the memory space, library, archive, and cross-harness historical dialogues. Omit query to let it infer what historical context helps the current conversation.',
    parameters: {
      query: {
        type: 'string',
        description: 'Optional description of what you want to recall from past experience or cross-harness history.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          space: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          answer: { type: 'string', required: true },
          rootDir: { type: 'string', required: true },
          memoryFile: { type: 'string', required: true },
          libraryDir: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.answer}\n\n[space=${value.space}, library=${value.libraryDir}]`,
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const cwd = readCallerCwd(exec)
      const query = typeof args.query === 'string' && args.query.trim().length > 0 ? args.query.trim() : undefined
      const callerRecentDialogue = await readCallerRecentDialogue(exec)
      return runtime.deepRecall({
        ...(cwd !== undefined ? { cwd } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(callerRecentDialogue !== undefined ? { callerRecentDialogue } : {}),
        ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
      })
    },
  })

  return [recallTool, deepRecallTool]
}

export function registerForegroundMemoryTools(ctx: Context, runtime: MemoryRuntime): () => void {
  const tools = ctx.get('tools')
  if (tools === undefined || typeof tools.register !== 'function') return () => {}
  const disposers = buildForegroundMemoryTools(runtime).map(tool => tools.register(tool))
  return () => {
    for (const off of disposers.splice(0).reverse()) off()
  }
}

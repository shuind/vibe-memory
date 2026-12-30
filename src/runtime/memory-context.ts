/**
 * Optional, cache-friendly DSH runtime-context injection for @shuind/vibe-memory.
 *
 * Modes (default `'off'` — zero injection):
 * - `'off'`: foreground `recall()` / `deeprecall()` tools only.
 * - `'index'`: inject `memory/MEMORY.md` (bounded working index) with its directory location.
 *
 * Never injects into blind exams, maintainer sessions, or with `supervisor/` / `QUESTIONS.md`.
 * Observer forks inherit their parent session's last rendered block verbatim so prompt-cache prefixes stay intact.
 */
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AssembleContext, SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { readMemoryText, resolveMemoryPaths } from '../storage/space-fs.ts'
import { normalizeCwdKey } from '../storage/sqlite-store.ts'
import type { MemoryRuntime } from './manager.ts'

export const MEMORY_CONTEXT_NAME = 'vibe-memory-index'
const MEMORY_CONTEXT_ORDER = 250
const MAX_CACHED_SESSIONS = 200

function isSameOrChildDir(candidate: string, parent: string): boolean {
  const normCandidate = normalizeCwdKey(candidate)
  const normParent = normalizeCwdKey(parent)
  if (!normCandidate || !normParent) return false
  return normCandidate === normParent || normCandidate.startsWith(`${normParent}/`)
}

function isExcludedSession(runtime: MemoryRuntime, sessionId: string, cwd: string | undefined): boolean {
  if (sessionId.startsWith('vibe-exam-')) return true
  const settings = runtime.getEffectiveSettings()
  return settings.maintainerSessionId === sessionId
    || (!!cwd && isSameOrChildDir(cwd, resolveMemoryPaths(settings).maintainerDir))
    || runtime.isMaintainerSessionId(sessionId)
}

export function buildInjectedMemoryText(runtime: MemoryRuntime): string {
  const settings = runtime.getEffectiveSettings()
  if (!settings.enabled || settings.injectMode !== 'index') return ''

  const paths = resolveMemoryPaths(settings)
  let memory = ''
  try {
    memory = readMemoryText(paths).trim()
  } catch {
    return ''
  }
  if (!memory) return ''
  return `[Memory Index | memory/: ${path.resolve(paths.memoryDir)}]\n\n${memory}`
}

export function registerMemoryContextInjection(ctx: Context, runtime: MemoryRuntime): () => void {
  const systemPrompt = (ctx as unknown as { get?: (key: string) => SystemPrompt | undefined }).get?.('systemPrompt')
  if (systemPrompt === undefined || typeof systemPrompt.context !== 'function') return () => {}

  const renderedBySession = new Map<string, string>()
  const remember = (sessionId: string, text: string) => {
    renderedBySession.delete(sessionId)
    renderedBySession.set(sessionId, text)
    if (renderedBySession.size > MAX_CACHED_SESSIONS) {
      const oldest = renderedBySession.keys().next().value
      if (oldest !== undefined) renderedBySession.delete(oldest)
    }
  }

  const disposeContext = systemPrompt.context({
    name: MEMORY_CONTEXT_NAME,
    order: MEMORY_CONTEXT_ORDER,
    interpolate: false,
    text(context: AssembleContext): string {
      const session = context.session
      if (!session) return ''
      const rawId = session.id ?? session.header?.id
      if (!rawId) return ''
      const sessionId = String(rawId)
      const cwd = typeof session.header?.cwd === 'string' && session.header.cwd.length > 0
        ? session.header.cwd
        : undefined
      try {
        if (isExcludedSession(runtime, sessionId, cwd)) return ''

        // Keep observer forks byte-identical to their parent's committed snapshot for prefix cache reuse.
        if (sessionId.startsWith('vibe-observer-')) {
          const parentId = session.header?.parentSession ? String(session.header.parentSession) : undefined
          if (parentId !== undefined && renderedBySession.has(parentId)) {
            return renderedBySession.get(parentId)!
          }
        }

        const rendered = buildInjectedMemoryText(runtime)
        remember(sessionId, rendered)
        return rendered
      } catch {
        return ''
      }
    },
  })

  const offDisposed = typeof (ctx as unknown as { on?: (event: string, fn: (arg: { agent?: { id?: unknown } }) => void) => () => void }).on === 'function'
    ? (ctx as unknown as { on: (event: string, fn: (arg: { agent?: { id?: unknown } }) => void) => () => void }).on('agent/disposed', ({ agent }) => {
        if (agent?.id !== undefined) renderedBySession.delete(String(agent.id))
      })
    : undefined

  return () => {
    offDisposed?.()
    renderedBySession.clear()
    disposeContext()
  }
}

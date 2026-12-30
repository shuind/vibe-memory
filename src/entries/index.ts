/** Main Cordis host entry for @shuind/dsh-memory. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-tools'
import {
  MEMORY_SETTINGS_NAMESPACE,
  readHostSettings,
  readHostUserSettings,
} from '../contracts/settings.ts'
import type { MemorySettings } from '../contracts/types.ts'
import { mergeWithSharedConfig } from '../storage/shared-config.ts'
import { registerMemoryCommand } from '../runtime/commands.ts'
import { registerForegroundMemoryTools } from '../runtime/foreground-tools.ts'
import { registerMemoryContextInjection } from '../runtime/memory-context.ts'
import { MemoryRuntime } from '../runtime/manager.ts'
import { DshMemoryRemote } from '../runtime/remote.ts'
import type { SessionQueryLike } from '../sync/dsh-dialogue.ts'

export const name = MEMORY_SETTINGS_NAMESPACE
/** Cordis 4 inject array: only require root `tools`; optional services bind via `ctx.inject`. */
export const inject = ['tools'] as const

export { MEMORY_SETTINGS_NAMESPACE, MEMORY_SETTINGS_SCHEMA } from '../contracts/settings.ts'
export type { MemorySettings } from '../contracts/types.ts'
export { MemoryRuntime } from '../runtime/manager.ts'

export function apply(ctx: Context): void {
  let prefsService: { current?: () => MemorySettings } | undefined
  let sessionQueryService: SessionQueryLike | undefined
  let agentsCtx: Context | undefined
  let workspaceCtx: Context | undefined

  const resolveLiveSettings = (): MemorySettings => {
    const prefUser = readHostUserSettings<MemorySettings>(ctx, 'dsh-memory-preferences')
    if (prefUser.found) return mergeWithSharedConfig(prefUser.user, { explicitHost: true })
    const mainUser = readHostUserSettings<MemorySettings>(ctx, MEMORY_SETTINGS_NAMESPACE)
    if (mainUser.found) return mergeWithSharedConfig(mainUser.user, { explicitHost: true })
    if (prefsService !== undefined && typeof prefsService.current === 'function') {
      return mergeWithSharedConfig(prefsService.current())
    }
    const fromHost = readHostSettings<MemorySettings>(ctx, 'dsh-memory-preferences')
      ?? readHostSettings<MemorySettings>(ctx, MEMORY_SETTINGS_NAMESPACE)
    return mergeWithSharedConfig(fromHost)
  }

  const runtime = new MemoryRuntime({
    ctx,
    getHostCtx: () => agentsCtx ?? ctx,
    getWorkspaceCtx: () => workspaceCtx ?? ctx,
    getSettings: resolveLiveSettings,
    getSessionQuery: () => sessionQueryService ?? (ctx.get('sessionQuery') as unknown as SessionQueryLike | undefined),
  })

  // Foreground read surface: strictly recall() and deeprecall(), zero system-prompt injection.
  const disposeTools = registerForegroundMemoryTools(ctx, runtime)

  // Mount authenticated Host Typert Remote via Cordis plugin lifecycle so Gateway exports it.
  try {
    void Promise.resolve(
      (ctx as unknown as { plugin?: (cls: unknown, cfg: unknown) => unknown }).plugin?.(DshMemoryRemote, { runtime }),
    ).catch(err => {
      ctx.logger?.warn('dsh-memory: could not mount Typert remote service')
      ctx.logger?.warn(err)
    })
  } catch (err) {
    ctx.logger?.warn('dsh-memory: could not mount Typert remote service')
    ctx.logger?.warn(err)
  }

  // Bind optional host services lazily via ctx.inject so ordering never blocks startup.
  const injectOpt = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (subCtx: Context) => (() => void) | void) => void
  }).inject

  if (typeof injectOpt === 'function') {
    injectOpt.call(ctx, ['dshMemoryPreferences'], subCtx => {
      prefsService = (subCtx as unknown as { get?: (k: string) => { current?: () => MemorySettings } | undefined })
        .get?.('dshMemoryPreferences')
      void runtime.ensureWorkspacesRegistered().catch(() => {})
      return () => { prefsService = undefined }
    })

    injectOpt.call(ctx, ['sessionQuery'], subCtx => {
      sessionQueryService = subCtx.get('sessionQuery') as unknown as SessionQueryLike | undefined
      return () => { sessionQueryService = undefined }
    })

    injectOpt.call(ctx, ['commands'], subCtx => registerMemoryCommand(subCtx, runtime))

    injectOpt.call(ctx, ['systemPrompt'], subCtx => registerMemoryContextInjection(subCtx, runtime))

    injectOpt.call(ctx, ['workspaceRegistry'], subCtx => {
      workspaceCtx = subCtx
      void runtime.ensureWorkspacesRegistered().catch(() => {})
      return () => { workspaceCtx = undefined }
    })

    injectOpt.call(ctx, ['agents'], subCtx => {
      agentsCtx = subCtx
      const liveAgents = (subCtx.get('agents') as { list?: () => Iterable<unknown> } | undefined)?.list?.()
      if (liveAgents !== undefined) {
        for (const existing of liveAgents) {
          if (existing !== null && typeof existing === 'object') {
            try { runtime.adoptIfMaintainerAgent(existing as never) } catch {}
            runtime.restoreObserver(existing as never)
          }
        }
      }
      const offCreated = typeof subCtx.on === 'function'
        ? subCtx.on('agent/created', ({ agent }) => {
            if (agent !== null && typeof agent === 'object') {
              try { runtime.adoptIfMaintainerAgent(agent) } catch {}
              runtime.restoreObserver(agent)
            }
          })
        : undefined
      const offStatus = typeof subCtx.on === 'function'
        ? subCtx.on('agent/status', ({ agent, status }) => {
            if (status === 'idle' && agent !== null && typeof agent === 'object') {
              try { runtime.scheduleSessionSync(agent) } catch {}
            }
          })
        : undefined
      // Only current and persisted per-session opt-ins have a live watcher.
      const offObservers = [
        subCtx.on('session/event', (session, event) => {
          runtime.observer(String(session.id))?.event(event)
        }),
        subCtx.on('agent/inbox/inserted', ({ agent, message }) => {
          runtime.observer(String(agent.id))?.inbox(message, false)
        }),
        subCtx.on('agent/inbox/discarded', ({ agent, message }) => {
          runtime.observer(String(agent.id))?.inbox(message, true)
        }),
        subCtx.on('agent/disposed', ({ agent }) => runtime.stopObserver(String(agent.id))),
      ]
      return () => {
        for (const off of offObservers) off()
        offCreated?.()
        offStatus?.()
        agentsCtx = undefined
      }
    })
  } else {
    // Direct test/minimal-host fallback when ctx.inject is absent.
    const disposeCommand = registerMemoryCommand(ctx, runtime)
    const disposeContext = registerMemoryContextInjection(ctx, runtime)
    void runtime.ensureWorkspacesRegistered().catch(() => {})
    const effectFallback = (ctx as unknown as { effect?: (fn: () => () => void | Promise<void>, label?: string) => void }).effect
    effectFallback?.(() => () => { disposeContext(); disposeCommand() }, 'dsh-memory: fallback command')
  }

  runtime.startScheduler()

  const effect = (ctx as unknown as { effect?: (fn: () => () => void | Promise<void>, label?: string) => void }).effect
  if (typeof effect === 'function') {
    effect(() => async () => {
      disposeTools()
      await runtime.dispose()
    }, 'dsh-memory: runtime lifecycle')
  }
}

export default { name, inject, apply }

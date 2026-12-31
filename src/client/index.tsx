/** DSH Settings and Session UI for @shuind/vibe-memory over authenticated Typert RPC. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import { memoryRemoteContribution, type SupervisorInput, type SupervisorView } from '../contracts/remote-schema.ts'
import { SupervisorEntry, SupervisorPanel } from './supervisor.tsx'
import { forkBindings, ForkConversation, forkSlot } from './supervisor-session.tsx'
import { supervisorChannels } from './supervisor-channel.ts'
import { SupervisorOverlay } from './supervisor-overlay.tsx'
import { en, zh } from './locales.ts'
import { unwrap, type MemoryRemoteBridge, type MemorySettingsInjected, type DshMemoryClientApi } from './api.ts'
import { MemoryBundleCard, MemorySettingsTab } from './settings/panel.tsx'

export { MemoryBundleCard, MemorySettingsTab }

const NS = 'dsh-memory' as const

function createMemoryRemoteBridge(ctx: Context): MemoryRemoteBridge {
  const remote = (ctx as unknown as { remote?: TypertClientRemote }).remote
  let boundApi: DshMemoryClientApi | undefined
  let resolveBound: (() => void) | undefined
  const boundReady = new Promise<void>(resolve => {
    resolveBound = resolve
  })

  ;(ctx as unknown as {
    inject?: (deps: string[], fn: (remoteCtx: Context) => (() => void) | void) => void
  }).inject?.(['remote', 'remote.dshMemoryRemote'], remoteCtx => {
    try {
      const r = (remoteCtx as unknown as { remote?: { dshMemoryRemote?: DshMemoryClientApi } }).remote
      boundApi = r?.dshMemoryRemote
      if (boundApi !== undefined) resolveBound?.()
    } catch {}
    return () => { boundApi = undefined }
  })

  const mounted: Promise<void> = remote === undefined
    ? Promise.resolve()
    : remote.$mount(memoryRemoteContribution).then(dispose => {
      ;(ctx as unknown as { effect?: (fn: () => () => void, label?: string) => void }).effect?.(
        () => () => { void dispose() },
        'dsh-memory client: remote mount',
      )
    })
  void mounted.catch(() => {})

  const ready: Promise<void> = (async () => {
    await mounted
    if (boundApi !== undefined) return
    await Promise.race([
      boundReady,
      new Promise<void>(resolve => { setTimeout(resolve, 4000) }),
    ])
  })()

  return {
    ready,
    api(): DshMemoryClientApi {
      if (boundApi !== undefined) return boundApi
      try {
        const fromCtx = (ctx as unknown as { get?: (key: string) => unknown }).get?.('remote.dshMemoryRemote') as DshMemoryClientApi | undefined
        if (fromCtx !== undefined) return fromCtx
      } catch {}
      throw new Error('dsh-memory 宿主服务尚未就绪，请先确认插件已启用并重启 DSH。')
    },
  }
}

export function applyMemoryClient(ctx: Context): void {
  const host = ctx as unknown as {
    locale?: {
      register?: (ns: string, dicts: Record<string, Record<string, string>>) => () => void
      bind: (ns: string) => (key: string) => string
    }
    slots?: {
      inject: (slot: string, fn: () => () => void) => () => void
      register: (meta: Record<string, unknown>, component: unknown) => () => void
    }
    effect?: (fn: () => () => void, label?: string) => void
  }
  const slots = host.slots
  if (slots === undefined) return

  if (typeof host.locale?.register === 'function') {
    host.effect?.(() => host.locale!.register!(NS, { en, zh }), 'dsh-memory client: dictionaries')
  }
  const t = host.locale?.bind(NS) ?? ((key: string) => key)
  const bridge = createMemoryRemoteBridge(ctx)
  const injected = (): MemorySettingsInjected => ({
    bridge,
    openSession(id) {
      // The session controller is optional. Older hosts may not have the ID in their list yet.
      const sessions = (ctx as unknown as { get?: (name: string) => unknown }).get?.('sessions') as
        { open?: (sessionId: SessionId) => void } | undefined
      if (!sessions?.open) return false
      sessions.open(id as SessionId)
      return true
    },
  })
  const supervise = async (input: SupervisorInput): Promise<SupervisorView> => {
    await bridge.ready
    return unwrap(await bridge.api().supervise(input))
  }

  const disposers: Array<() => void> = []
  const headerSlot = 'conversation.session.header.utilities'
  const overlaySlot = 'conversation.input.overlay'
  const panelSlot = 'sidebar.right.pane.tab'
  const id = '@shuind/vibe-memory/supervisor'
  const kind = 'vibe-memory-supervisor'
  const injectSupervisor = supervisorChannels(supervise)
  const native = forkBindings(ctx as unknown as Parameters<typeof forkBindings>[0])
  // Register a page, not a replacement for the frame's occupied `rightbar` seat.
  ctx.effect(() => ctx.sidebarRightTabs.register({ id, kind, title: () => t('supervisor') }), 'dsh-memory: supervisor tab')
  disposers.push(
    slots.inject(panelSlot, () => slots.register({
      name: panelSlot, key: id, locale: NS,
      children: { [forkSlot]: { kind: 'single', scope: 'session' } },
      inject: (sessionId: SessionId) => ({ ...injectSupervisor(sessionId), ...native }),
    }, SupervisorPanel)),
    slots.inject(forkSlot, () => slots.register({ name: forkSlot }, ForkConversation)),
    slots.inject(headerSlot, () =>
      slots.register({
        name: headerSlot,
        id: 'dsh-memory-supervisor',
        order: 35,
        locale: NS,
        inject: (sessionId: SessionId) => ({
          ...injectSupervisor(sessionId),
          toggleSupervisor() {
            const sidebar = ctx.sidebarRight
            // openTab deduplicates only within one pane. Reuse a tab even after a split or drag.
            const tab = sidebar.tabsIn(sessionId).find(item => item.kind === kind)
            if (!tab) sidebar.openTabIn(sessionId, kind)
            else sidebar.dockIn(sessionId, tab.id, !sidebar.isShowingIn(sessionId, tab.id))
          },
        }),
      }, SupervisorEntry),
    ),
    slots.inject(overlaySlot, () =>
      slots.register({
        name: overlaySlot,
        id: 'dsh-memory-suggestion',
        order: 35,
        inject: injectSupervisor,
      }, SupervisorOverlay),
    ),
  )
  disposers.push(
    slots.inject('settings.section', () =>
      slots.register({
        name: 'settings.section',
        id: 'dsh-memory',
        order: 35,
        label: () => t('settingsTabLabel'),
        locale: NS,
        inject: injected,
      }, MemorySettingsTab),
    ),
  )
  disposers.push(
    slots.inject('plugins.bundle.config', () =>
      slots.register({
        name: 'plugins.bundle.config',
        key: '@shuind/vibe-memory',
        locale: NS,
        inject: injected,
      }, MemoryBundleCard),
    ),
  )

  host.effect?.(() => () => {
    for (const off of disposers.splice(0).reverse()) off()
  }, 'dsh-memory: client UI')
}

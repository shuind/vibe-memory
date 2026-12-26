/** DSH Settings and Session UI for @shuind/vibe-memory over authenticated Typert RPC. */
import { useEffect, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteResult, TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import { memoryRemoteContribution, type SupervisorInput, type SupervisorView } from '../contracts/remote-schema.ts'
import type { MemorySpaceStatus } from '../contracts/types.ts'
import { SupervisorEntry, supervisorEn, supervisorZh } from './supervisor.tsx'
import { supervisorChannels } from './supervisor-channel.ts'
import { SupervisorOverlay } from './supervisor-overlay.tsx'

const NS = 'dsh-memory' as const

const en = {
  ...supervisorEn,
  settingsTabLabel: 'Memory',
  bundleSummary: 'Cross-harness persistent memory maintained by a dedicated DSH session, with zero-injection recall() and deeprecall().',
  bundlePath: 'Open Settings -> Memory to manage spaces, maintainer session, and pure-dialogue exports.',
  spaceLabel: 'Memory Space',
  maintainerSession: 'Maintainer Session',
  resetSession: 'New Session',
  runNow: 'Maintain Now',
  memoryCapacity: 'MEMORY.md Index Capacity',
  memoryEditor: 'memory/MEMORY.md (Index)',
  saveMemory: 'Save MEMORY.md',
  sourcesTitle: 'Registered Sources',
  sourcesHint: 'DSH sessions sync natively. External harnesses are discovered and registered by the maintainer session itself.',
  sourcesEmpty: '(DSH native only so far; open the Memory workspace in the sidebar and ask the maintainer session to add other harnesses.)',
  dialoguesTitle: 'Pure Dialogues (zstd SQLite)',
  dialoguesEmpty: '(No dialogues ingested yet.)',
  searchPlaceholder: 'Search dialogues...',
  searchBtn: 'Search',
  copyDialogue: 'Copy Text',
  exportPath: 'Export File Path',
  snapshotsTitle: 'Rollback Snapshots',
  snapshotsEmpty: '(No snapshots yet.)',
  rollback: 'Rollback',
  enable: 'Enable',
  disable: 'Disable',
  remove: 'Remove',
  memoryPlaceholder: 'MEMORY.md is empty.',
} as const

const zh = {
  ...supervisorZh,
  settingsTabLabel: '记忆',
  bundleSummary: '由独立 DSH 会话持续维护的跨 Harness 长期记忆：零注入 recall() / deeprecall()，有限 MEMORY.md + 自建资料库 + zstd 压缩纯对话库。',
  bundlePath: '请在「设置 → 记忆」中管理记忆空间、维护会话与纯对话导出。',
  spaceLabel: '记忆空间',
  maintainerSession: '维护会话',
  resetSession: '新建维护会话',
  runNow: '立即维护',
  memoryCapacity: 'MEMORY.md 索引容量',
  memoryEditor: 'memory/MEMORY.md（普通记忆索引）',
  saveMemory: '保存 MEMORY.md',
  sourcesTitle: '已登记的外部来源',
  sourcesHint: 'DSH 会话原生同步；其他 Harness 由维护会话自行探索、写提取脚本并登记，无需插件硬编码。',
  sourcesEmpty: '（目前仅同步 DSH；打开侧栏「记忆 · 默认」工作区直接跟维护会话说话即可接入其他 Harness。）',
  dialoguesTitle: '全 Harness 纯对话库（单 SQLite 按行 zstd 压缩）',
  dialoguesEmpty: '（暂无已入库的纯对话。）',
  searchPlaceholder: '搜索纯对话…',
  searchBtn: '搜索',
  copyDialogue: '复制纯对话',
  exportPath: '复制文件路径',
  snapshotsTitle: '维护快照与回退',
  snapshotsEmpty: '（暂无快照。）',
  rollback: '回退到此版本',
  enable: '启用',
  disable: '停用',
  remove: '移除',
  memoryPlaceholder: 'MEMORY.md 当前为空。',
} as const

interface DialogueHit {
  sourceKey: string
  harness: string
  sessionId: string
  title: string
  cwd: string
  updatedAt: number
  turnCount: number
  rawChars: number
  compressedBytes: number
  reviewedAt: number | null
  snippet: string
}

interface DshMemoryClientApi {
  supervise(input: SupervisorInput): Promise<RemoteResult<SupervisorView>>
  overview(): Promise<RemoteResult<{ spaces: MemorySpaceStatus[] }>>
  readMemory(input: { spaceId: string }): Promise<RemoteResult<{ space: string; memory: string; tokens: number; limit: number }>>
  saveMemory(input: { spaceId: string; content: string }): Promise<RemoteResult<{ tokens: number; limit: number; bytes: number }>>
  syncSpace(input: { spaceId: string }): Promise<RemoteResult<{ ok: boolean }>>
  maintainNow(input: { spaceId: string }): Promise<RemoteResult<{ space: string; ran: boolean; sessionId?: string; reply?: string; syncedCount: number }>>
  resetSession(input: { spaceId: string }): Promise<RemoteResult<{ ok: boolean }>>
  rollback(input: { spaceId: string; snapshotId: number }): Promise<RemoteResult<{ restoredId: number; files: string[] }>>
  toggleSource(input: { spaceId: string; name: string; enabled: boolean }): Promise<RemoteResult<{ ok: boolean }>>
  removeSource(input: { spaceId: string; name: string }): Promise<RemoteResult<{ ok: boolean }>>
  listDialogues(input: { spaceId: string; harness?: string; query?: string; limit?: number }): Promise<RemoteResult<{ items: DialogueHit[] }>>
  exportDialogue(input: { spaceId: string; sourceKey: string }): Promise<RemoteResult<{ space: string; sourceKey: string; title: string; turnCount: number; filePath: string; text: string }>>
}

interface MemoryRemoteBridge {
  readonly ready: Promise<void>
  api(): DshMemoryClientApi
}

interface MemorySettingsInjected {
  bridge: MemoryRemoteBridge
}

type MemoryTabProps = InjectFace<MemorySettingsInjected> & {
  t: (key: string) => string
}

function unwrap<T>(res: RemoteResult<T>): T {
  if (res.ok) return res.value
  const msg = (res.error as unknown as { message?: string })?.message
  throw new Error(msg ?? 'remote-request-failed')
}

const styles = `
.dsh-mem-root { max-width: 760px; font-size: 13px; color: var(--dsw-alias-label-primary); display: flex; flex-direction: column; gap: 12px; }
.dsh-mem-card { border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2)); border-radius: 12px; background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); padding: 12px 16px; display: flex; flex-direction: column; gap: 10px; }
.dsh-mem-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.dsh-mem-title { font-size: 13px; font-weight: 600; margin: 0; }
.dsh-mem-muted { font-size: 12px; color: var(--dsw-alias-label-secondary); line-height: 1.5; }
.dsh-mem-btn { background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 5px 10px; font-size: 12px; color: inherit; cursor: pointer; }
.dsh-mem-btn:disabled { opacity: 0.5; cursor: default; }
.dsh-mem-btn-primary { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); border-color: transparent; font-weight: 500; }
.dsh-mem-textarea { width: 100%; min-height: 160px; box-sizing: border-box; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.5; padding: 8px 10px; border-radius: 8px; border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: inherit; resize: vertical; }
.dsh-mem-input { height: 30px; padding: 0 10px; border-radius: 8px; border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: inherit; font-size: 12px; }
.dsh-mem-list { display: flex; flex-direction: column; gap: 6px; }
.dsh-mem-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 0; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.dsh-mem-item:first-child { border-top: 0; padding-top: 0; }
.dsh-mem-badge { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
.dsh-mem-status { font-size: 12px; padding: 6px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
`

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

function fmtTime(ms: number): string {
  if (!ms) return '-'
  return new Date(ms).toLocaleString()
}

export function MemoryBundleCard({ t }: MemoryTabProps) {
  return (
    <section>
      <p>{t('bundleSummary')}</p>
      <p>{t('bundlePath')}</p>
    </section>
  )
}

export function MemorySettingsTab({ bridge, t }: MemoryTabProps) {
  const [spaces, setSpaces] = useState<MemorySpaceStatus[]>([])
  const [selectedId, setSelectedId] = useState<string>('default')
  const [memoryDraft, setMemoryDraft] = useState<string>('')
  const [memoryTokens, setMemoryTokens] = useState<number>(0)
  const [dialogues, setDialogues] = useState<DialogueHit[]>([])
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<string>('')

  const activeSpace = spaces.find(s => s.id === selectedId) ?? spaces[0]

  const refreshAll = async (targetSpaceId?: string) => {
    await bridge.ready
    const api = bridge.api()
    const ov = unwrap(await api.overview())
    setSpaces(ov.spaces)
    const id = targetSpaceId ?? (ov.spaces.some(s => s.id === selectedId) ? selectedId : ov.spaces[0]?.id ?? 'default')
    setSelectedId(id)
    const mem = unwrap(await api.readMemory({ spaceId: id }))
    setMemoryDraft(mem.memory)
    setMemoryTokens(mem.tokens)
    const dlgs = unwrap(await api.listDialogues({
      spaceId: id,
      ...(searchQuery.trim() ? { query: searchQuery.trim() } : {}),
      limit: 30,
    }))
    setDialogues(dlgs.items)
  }

  useEffect(() => {
    void refreshAll().catch(err => setNotice(err instanceof Error ? err.message : String(err)))
  }, [])

  const runAction = async (label: string, fn: () => Promise<void>) => {
    if (busy !== null) return
    setBusy(label)
    setNotice('')
    try {
      await bridge.ready
      await fn()
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const handleSelectSpace = (id: string) => {
    setSelectedId(id)
    void runAction('switch', async () => {
      await refreshAll(id)
    })
  }

  const handleSaveMemory = () => {
    if (!activeSpace) return
    void runAction('save', async () => {
      const res = unwrap(await bridge.api().saveMemory({
        spaceId: activeSpace.id,
        content: memoryDraft,
      }))
      setMemoryTokens(res.tokens)
      setNotice(`已保存 MEMORY.md（${res.tokens} / ${res.limit} tokens）`)
      await refreshAll(activeSpace.id)
    })
  }

  const handleMaintainNow = () => {
    if (!activeSpace) return
    void runAction('maintain', async () => {
      const res = unwrap(await bridge.api().maintainNow({ spaceId: activeSpace.id }))
      setNotice(`已完成维护（会话 ${res.sessionId ?? '-'}，同步 +${res.syncedCount}）`)
      await refreshAll(activeSpace.id)
    })
  }

  const handleResetSession = () => {
    if (!activeSpace) return
    void runAction('reset', async () => {
      unwrap(await bridge.api().resetSession({ spaceId: activeSpace.id }))
      setNotice('已重置维护会话（记忆文件与纯对话库均不受影响）')
      await refreshAll(activeSpace.id)
    })
  }

  const handleSearch = () => {
    if (!activeSpace) return
    void runAction('search', async () => {
      const dlgs = unwrap(await bridge.api().listDialogues({
        spaceId: activeSpace.id,
        ...(searchQuery.trim() ? { query: searchQuery.trim() } : {}),
        limit: 30,
      }))
      setDialogues(dlgs.items)
    })
  }

  const handleExport = (sourceKey: string, mode: 'copy' | 'path') => {
    if (!activeSpace) return
    void runAction(`export:${sourceKey}`, async () => {
      const res = unwrap(await bridge.api().exportDialogue({
        spaceId: activeSpace.id,
        sourceKey,
      }))
      const clipValue = mode === 'copy' ? res.text : res.filePath
      try {
        await navigator.clipboard.writeText(clipValue)
        setNotice(mode === 'copy'
          ? `已复制纯对话原文（${res.turnCount} 轮）到剪贴板`
          : `已复制干净文件路径：${res.filePath}`)
      } catch {
        setNotice(`已导出（${res.turnCount} 轮）：${res.filePath}`)
      }
    })
  }

  return (
    <section className="dsh-mem-root">
      <style>{styles}</style>

      {notice && <div className="dsh-mem-status">{notice}</div>}

      <div className="dsh-mem-card">
        <div className="dsh-mem-row">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="dsh-mem-title">{t('spaceLabel')}</span>
            <select
              className="dsh-mem-input"
              value={activeSpace?.id ?? 'default'}
              onChange={e => handleSelectSpace(e.target.value)}
            >
              {spaces.map(s => (
                <option key={s.id} value={s.id}>{s.label} ({s.id})</option>
              ))}
            </select>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="dsh-mem-btn" disabled={busy !== null} onClick={handleResetSession}>
              {t('resetSession')}
            </button>
            <button type="button" className="dsh-mem-btn dsh-mem-btn-primary" disabled={busy !== null} onClick={handleMaintainNow}>
              {t('runNow')}
            </button>
          </div>
        </div>
        {activeSpace && (
          <div className="dsh-mem-muted">
            <div>{activeSpace.dir}</div>
            <div>
              {t('maintainerSession')}: <code>{activeSpace.maintainerSessionId ?? '(首次运行或在侧栏「记忆」工作区新建)'}</code>
              {' · '}
              {t('memoryCapacity')}: <strong>{memoryTokens} / {activeSpace.memoryTokenLimit}</strong> tokens
              {' · '}
              SQLite: {fmtBytes(activeSpace.dbBytes)}（{activeSpace.dialogueCount} 场对话，zstd {fmtBytes(activeSpace.totalCompressedBytes)}）
            </div>
          </div>
        )}
      </div>

      <div className="dsh-mem-card">
        <div className="dsh-mem-row">
          <h3 className="dsh-mem-title">{t('memoryEditor')}</h3>
          <button type="button" className="dsh-mem-btn dsh-mem-btn-primary" disabled={busy !== null} onClick={handleSaveMemory}>
            {t('saveMemory')}
          </button>
        </div>
        <textarea
          className="dsh-mem-textarea"
          value={memoryDraft}
          onChange={e => setMemoryDraft(e.target.value)}
          placeholder={t('memoryPlaceholder')}
        />
      </div>

      <div className="dsh-mem-card">
        <h3 className="dsh-mem-title">{t('sourcesTitle')}</h3>
        <div className="dsh-mem-muted">{t('sourcesHint')}</div>
        <div className="dsh-mem-list">
          {(activeSpace?.sources ?? []).length === 0 && (
            <div className="dsh-mem-muted">{t('sourcesEmpty')}</div>
          )}
          {(activeSpace?.sources ?? []).map(src => (
            <div key={src.name} className="dsh-mem-item">
              <div>
                <strong>{src.name}</strong> <span className="dsh-mem-badge">{src.sessionCount} sessions</span>
                <div className="dsh-mem-muted">{src.scriptPath}{src.lastError ? ` · Error: ${src.lastError}` : ''}</div>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="dsh-mem-btn"
                  disabled={busy !== null}
                  onClick={() => activeSpace && void runAction(`toggle:${src.name}`, async () => {
                    unwrap(await bridge.api().toggleSource({
                      spaceId: activeSpace.id,
                      name: src.name,
                      enabled: !src.enabled,
                    }))
                    await refreshAll(activeSpace.id)
                  })}
                >
                  {src.enabled ? t('disable') : t('enable')}
                </button>
                <button
                  type="button"
                  className="dsh-mem-btn"
                  disabled={busy !== null}
                  onClick={() => activeSpace && void runAction(`remove:${src.name}`, async () => {
                    unwrap(await bridge.api().removeSource({
                      spaceId: activeSpace.id,
                      name: src.name,
                    }))
                    await refreshAll(activeSpace.id)
                  })}
                >
                  {t('remove')}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="dsh-mem-card">
        <div className="dsh-mem-row">
          <h3 className="dsh-mem-title">{t('dialoguesTitle')}</h3>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              className="dsh-mem-input"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') handleSearch() }}
              placeholder={t('searchPlaceholder')}
            />
            <button type="button" className="dsh-mem-btn" disabled={busy !== null} onClick={handleSearch}>
              {t('searchBtn')}
            </button>
          </div>
        </div>
        <div className="dsh-mem-list">
          {dialogues.length === 0 && <div className="dsh-mem-muted">{t('dialoguesEmpty')}</div>}
          {dialogues.map(dlg => (
            <div key={dlg.sourceKey} className="dsh-mem-item">
              <div style={{ minWidth: 0, flex: 1 }}>
                <div>
                  <span className="dsh-mem-badge">{dlg.harness}</span>{' '}
                  <strong>{dlg.title || dlg.sessionId}</strong>
                </div>
                <div className="dsh-mem-muted">
                  {dlg.turnCount} turns · {fmtBytes(dlg.compressedBytes)} zstd · {fmtTime(dlg.updatedAt)}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                <button type="button" className="dsh-mem-btn" disabled={busy !== null} onClick={() => handleExport(dlg.sourceKey, 'copy')}>
                  {t('copyDialogue')}
                </button>
                <button type="button" className="dsh-mem-btn" disabled={busy !== null} onClick={() => handleExport(dlg.sourceKey, 'path')}>
                  {t('exportPath')}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="dsh-mem-card">
        <h3 className="dsh-mem-title">{t('snapshotsTitle')}</h3>
        <div className="dsh-mem-list">
          {(activeSpace?.snapshots ?? []).length === 0 && <div className="dsh-mem-muted">{t('snapshotsEmpty')}</div>}
          {(activeSpace?.snapshots ?? []).slice(0, 10).map(snap => (
            <div key={snap.id} className="dsh-mem-item">
              <div>
                <strong>#{snap.id}</strong> {snap.reason}
                <div className="dsh-mem-muted">{fmtTime(snap.createdAt)} · {snap.files.length} files · {fmtBytes(snap.compressedBytes)}</div>
              </div>
              <button
                type="button"
                className="dsh-mem-btn"
                disabled={busy !== null}
                onClick={() => activeSpace && void runAction(`rollback:${snap.id}`, async () => {
                  unwrap(await bridge.api().rollback({
                    spaceId: activeSpace.id,
                    snapshotId: snap.id,
                  }))
                  setNotice(`已回退到快照 #${snap.id}`)
                  await refreshAll(activeSpace.id)
                })}
              >
                {t('rollback')}
              </button>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}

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
  const injected = (): MemorySettingsInjected => ({ bridge })
  const supervise = async (input: SupervisorInput): Promise<SupervisorView> => {
    await bridge.ready
    return unwrap(await bridge.api().supervise(input))
  }

  const disposers: Array<() => void> = []
  const headerSlot = 'conversation.session.header.utilities'
  const overlaySlot = 'conversation.input.overlay'
  const injectSupervisor = supervisorChannels(supervise)
  disposers.push(
    slots.inject(headerSlot, () =>
      slots.register({
        name: headerSlot,
        id: 'dsh-memory-supervisor',
        order: 35,
        locale: NS,
        inject: injectSupervisor,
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

import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText, unwrap, type MemoryTabProps, type Overview, type SpaceStatus, type UpdateSettingsInput } from '../api.ts'
import { formatter, type Translate } from '../locales.ts'
import { styles } from '../styles.ts'
import { fmtBytes, type PageProps } from './shared.tsx'
import { Maintenance } from './maintenance.tsx'
import { Workbench, MEMORY_PATH } from './workbench.tsx'
import { Dialogues } from './dialogues.tsx'
import { Sources } from './sources.tsx'

const tabs = ['tabMaintenance', 'tabWorkbench', 'tabLibrary', 'tabSources'] as const
type Tab = typeof tabs[number]
type Toast = { kind: 'info' | 'error'; text: string }

function defaultSpace(overview?: Overview) {
  return overview?.spaces.find(s => s.id === (overview.settings.defaultSpace ?? 'default')) ?? overview?.spaces[0]
}

function useOverview(bridge: MemoryTabProps['bridge'], poll = false) {
  const [overview, setOverview] = useState<Overview>()
  const [error, setError] = useState('')
  const version = useRef(0)
  const refresh = useCallback(async (patch?: UpdateSettingsInput) => {
    const request = ++version.current
    try {
      await bridge.ready
      const api = bridge.api()
      const next = unwrap(await (patch ? api.updateSettings(patch) : api.overview()))
      // Writes are serialized. A poll started during a write may still carry the old settings.
      if (patch) ++version.current
      if (patch || request === version.current) { setOverview(next); setError('') }
    } catch (err) {
      if (patch) throw err
      if (request === version.current) setError(errorText(err))
    }
  }, [bridge])
  useEffect(() => {
    void refresh()
    const timer = poll ? setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, 15_000) : undefined
    return () => { ++version.current; clearInterval(timer) }
  }, [refresh, poll])
  return { overview, refresh, error }
}

function Background({ settings, t }: { settings: Overview['settings']; t: Translate }) {
  return <span className="dsh-mem-pill dsh-mem-inline">
    <span className="dsh-mem-dot" data-state={settings.enabled && settings.autoMaintain ? 'ok' : 'idle'} />
    {t(!settings.enabled ? 'pausedBackground' : settings.autoMaintain ? 'autoOn' : 'autoOff')}
  </span>
}

export function MemoryBundleCard({ bridge, t }: MemoryTabProps) {
  const { overview, refresh, error } = useOverview(bridge)
  const space = defaultSpace(overview)
  return <section className="dsh-mem-root">
    <style>{styles}</style>
    <div className="dsh-mem-row">
      <div className="dsh-mem-inline">
        {overview && space ? <>
          <strong title={space.dir}>{space.label}</strong>
          <span className="dsh-mem-pill">{formatter(t)('summaryCount', { n: space.dialogueCount })}</span>
          <Background settings={overview.settings} t={t} />
        </> : t(overview ? 'noSpace' : error ? 'bundleSummary' : 'loading')}
      </div>
      <button type="button" className="dsh-mem-btn" onClick={() => void refresh()}>{t('refresh')}</button>
    </div>
    <span className="dsh-mem-muted">{error || t('bundlePath')}</span>
  </section>
}

function Header({ page, spaces, select, tab, go, dirty, sync }: {
  page: PageProps; spaces: SpaceStatus[]; select: (id: string) => void; tab: Tab
  go: (tab: Tab) => void; dirty: boolean; sync: () => void
}) {
  const { t, tf, space, settings, busy, copyText } = page
  return <header className="dsh-mem-head">
    <div className="dsh-mem-row">
      <label className="dsh-mem-inline dsh-mem-title">{t('spaceLabel')}
        <select className="dsh-mem-select" value={space.id} aria-label={t('spaceLabel')} onChange={e => select(e.target.value)}>
          {spaces.map(s => <option key={s.id} value={s.id}>{s.label === s.id ? s.id : `${s.label} (${s.id})`}</option>)}
        </select>
      </label>
      <div className="dsh-mem-dirline" style={{ flex: '1 1 160px' }} title={space.dir}>
        <span className="dsh-mem-mono">{space.dir}</span>
        <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" onClick={() => void copyText(space.dir)}>{t('copyPath')}</button>
      </div>
      <button type="button" className="dsh-mem-btn" disabled={busy('sync')} onClick={sync}>{t(busy('sync') ? 'loading' : 'syncNow')}</button>
    </div>
    <div className="dsh-mem-inline">
      <span className="dsh-mem-pill">{t(settings.enabled ? 'syncOn' : 'syncOff')}</span>
      <span className="dsh-mem-pill">{tf('summaryCount', { n: space.dialogueCount })}</span>
      <span className="dsh-mem-pill" data-tone={space.unreviewedCount ? 'warn' : undefined} title={t('metricUnreviewedHint')}>{tf('pendingCount', { n: space.unreviewedCount })}</span>
      <span className="dsh-mem-pill" title={t('metricPicksHint')}>{tf('leadsCount', { n: space.pendingPicksCount })}</span>
      <Background settings={settings} t={t} />
      <span className="dsh-mem-faint" title={`DB ${fmtBytes(space.dbBytes)}`}>zstd {fmtBytes(space.totalCompressedBytes)}</span>
    </div>
    <nav className="dsh-mem-seg dsh-mem-nav" aria-label={t('spaceNav')}>
      {tabs.map(key => <button type="button" key={key} aria-pressed={tab === key} onClick={() => go(key)}>
        {t(key)}{key === 'tabLibrary' && <span>{space.dialogueCount}</span>}
        {key === 'tabWorkbench' && dirty && <span className="dsh-mem-modified" title={t('unsaved')} />}
      </button>)}
    </nav>
  </header>
}

export function MemorySettingsTab({ bridge, t, openSession }: MemoryTabProps) {
  const { overview, refresh, error } = useOverview(bridge, true)
  const [selectedId, select] = useState<string>()
  const space = overview?.spaces.find(s => s.id === selectedId) ?? defaultSpace(overview)
  const currentSpace = useRef(space?.id)
  currentSpace.current = space?.id
  const taskKey = (action: string) => JSON.stringify([space?.id, action])
  const [tab, setTab] = useState<Tab>('tabMaintenance')
  const [file, setFile] = useState(MEMORY_PATH)
  const [dirty, setDirty] = useState(false)
  const [discard, setDiscard] = useState<() => void>()
  const [revision, bump] = useState(0)
  const [toast, setToast] = useState<Toast>()
  const pendingRef = useRef(new Set<string>())
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const writes = useRef(Promise.resolve())
  const [saving, setSaving] = useState(0)
  useEffect(() => {
    if (!toast || toast.kind === 'error') return
    const timer = setTimeout(() => setToast(undefined), 2600)
    return () => clearTimeout(timer)
  }, [toast])
  function notify(text: string, kind: Toast['kind'] = 'info') {
    if (currentSpace.current === space?.id) setToast({ text, kind })
  }
  function leave(action: () => void) {
    if (pending.has(taskKey('saveBrief'))) return
    if (dirty) setDiscard(() => action)
    else action()
  }
  function go(next: Tab) {
    if (tab !== next) leave(() => setTab(next))
  }
  async function run(name: string, action: () => Promise<void>) {
    const key = taskKey(name)
    if (pendingRef.current.has(key)) return
    pendingRef.current.add(key)
    setPending(new Set(pendingRef.current))
    try { await action() }
    catch (err) { notify(errorText(err) === 'brief-conflict' ? t('briefConflict') : errorText(err), 'error') }
    finally { pendingRef.current.delete(key); setPending(new Set(pendingRef.current)) }
  }
  function update(patch: UpdateSettingsInput) {
    // A blur and a click may save two different fields in the same event sequence.
    setSaving(n => n + 1)
    writes.current = writes.current.then(() => refresh(patch))
      .then(() => notify(t('autoSaved')), err => notify(errorText(err), 'error'))
      .finally(() => setSaving(n => n - 1))
    return writes.current
  }
  async function copyText(value: string, message = t('copied')) {
    try { await navigator.clipboard.writeText(value); notify(message) }
    catch { notify(t('copyProblem'), 'error') }
  }
  const tf = formatter(t)
  const page: PageProps | undefined = overview && space ? {
    bridge, t, tf, space, settings: overview.settings, run, notify, refresh, update, copyText,
    busy: key => key === 'settings' ? saving > 0 : pending.has(taskKey(key)),
    ...(openSession && { openSession }),
  } : undefined
  return <section className="dsh-mem-root">
    <style>{styles}</style>
      {toast && (
        <div className="dsh-mem-toast-wrap">
          <div className="dsh-mem-toast" data-kind={toast.kind} role={toast.kind === 'error' ? 'alert' : 'status'}>
            <span>{toast.text}</span>
            <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" aria-label={t('dismiss')} title={t('dismiss')} onClick={() => setToast(undefined)}>×</button>
          </div>
        </div>
      )}
    {error && <div role="alert" className="dsh-mem-inline dsh-mem-error-text">{error}
      <button type="button" className="dsh-mem-btn" onClick={() => void refresh()}>{t('retry')}</button></div>}
    {!page || !overview || !space ? !error && t(overview ? 'noSpace' : 'loading') : <>
      <Header page={page} spaces={overview.spaces} tab={tab} dirty={dirty} go={go}
        select={id => leave(() => { setFile(MEMORY_PATH); select(id); setToast(undefined) })}
        sync={() => void run('sync', async () => {
          const result = unwrap(await bridge.api().syncSpace({ spaceId: space.id }))
          await refresh()
          if (currentSpace.current !== space.id) return
          bump(n => n + 1)
          if (result.ok) notify(t('synced'))
          else notify(tf('syncIssues', { error: result.errors?.join(' · ') || t('sourceFailure') }), 'error')
        })} />
      {discard && <div role="alertdialog" aria-label={t('unsaved')} className="dsh-mem-row dsh-mem-discard">
        {t('discardHint')}
        <div className="dsh-mem-inline">
          <button type="button" className="dsh-mem-btn" autoFocus onClick={() => setDiscard(undefined)}>{t('cancel')}</button>
          <button type="button" className="dsh-mem-btn" data-confirm="true" onClick={() => { setDirty(false); discard(); setDiscard(undefined) }}>{t('discard')}</button>
        </div>
      </div>}
      <div className="dsh-mem-page" key={space.id} inert={!!discard}>
        {tab === 'tabMaintenance' && <Maintenance {...page} openFile={path => { setFile(path); go('tabWorkbench') }} />}
        {tab === 'tabWorkbench' && <Workbench {...page} file={file} setDirty={setDirty} leave={leave} select={setFile} />}
        {tab === 'tabLibrary' && <Dialogues {...page} revision={revision} />}
        {tab === 'tabSources' && <Sources {...page} />}
      </div>
    </>}
  </section>
}

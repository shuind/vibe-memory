import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText, unwrap, type MemoryTabProps, type Overview, type UpdateSettingsInput } from '../api.ts'
import { formatter, type Translate } from '../locales.ts'
import { styles } from '../styles.ts'
import type { PageProps } from './shared.tsx'
import { Maintenance } from './maintenance.tsx'
import { Workbench, MEMORY_PATH } from './workbench.tsx'
import { Dialogues } from './dialogues.tsx'
import { Sources } from './sources.tsx'

const tabs = ['tabMaintenance', 'tabWorkbench', 'tabLibrary', 'tabSources'] as const
type Tab = typeof tabs[number]
type Toast = { kind: 'info' | 'error'; text: string }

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
  const detail = !settings.enabled || !settings.autoMaintain
    ? undefined
    : settings.maintainSchedule === 'times'
      ? `${t('scheduleModeTimes')} · ${(settings.maintainTimes ?? ['03:00']).join(', ')}`
      : `${t('maintainInterval')} · ${settings.maintainIntervalMinutes}`
  return <span className="dsh-mem-pill dsh-mem-inline" title={detail}>
    <span className="dsh-mem-dot" data-state={settings.enabled && settings.autoMaintain ? 'ok' : 'idle'} />
    {t(!settings.enabled ? 'pausedBackground' : settings.autoMaintain ? 'autoOn' : 'autoOff')}
  </span>
}

export function MemoryBundleCard({ bridge, t }: MemoryTabProps) {
  const { overview, refresh, error } = useOverview(bridge)
  return <section className="dsh-mem-root">
    <style>{styles}</style>
    <div className="dsh-mem-row">
      <div className="dsh-mem-inline">
        {overview ? <>
          <strong title={overview.status.dir}>{t('memoryLibrary')}</strong>
          <span className="dsh-mem-pill">{formatter(t)('summaryCount', { n: overview.status.dialogueCount })}</span>
          <Background settings={overview.settings} t={t} />
        </> : t(error ? 'bundleSummary' : 'loading')}
      </div>
      <button type="button" className="dsh-mem-btn" onClick={() => void refresh()}>{t('refresh')}</button>
    </div>
    <span className="dsh-mem-muted">{error || t('bundlePath')}</span>
  </section>
}

function Topbar({ page, tab, dirty, sync, go }: {
  page: PageProps; tab: Tab; dirty: boolean; sync: () => void; go: (next: Tab) => void
}) {
  const { t, status, busy } = page
  return <header className="dsh-mem-topbar">
    <nav className="dsh-mem-nav" aria-label={t('memoryNav')}>
      {tabs.map(key => <button type="button" key={key} aria-pressed={tab === key} onClick={() => go(key)}>
        {t(key)}{key === 'tabLibrary' && <span className="dsh-mem-pill">{status.dialogueCount}</span>}
        {key === 'tabWorkbench' && dirty && <span className="dsh-mem-modified" title={t('unsaved')} />}
      </button>)}
    </nav>
    <button type="button" className="dsh-mem-btn" disabled={busy('sync')} onClick={sync}>{t(busy('sync') ? 'loading' : 'syncNow')}</button>
  </header>
}

export function MemorySettingsTab({ bridge, t, openSession }: MemoryTabProps) {
  const { overview, refresh, error } = useOverview(bridge, true)
  const [tab, setTab] = useState<Tab>('tabMaintenance')
  const [unreadVisit, setUnreadVisit] = useState(0)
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
    setToast({ text, kind })
  }
  function leave(action: () => void) {
    if (pendingRef.current.has('saveBrief')) return
    if (dirty) setDiscard(() => action)
    else action()
  }
  function go(next: Tab) {
    if (tab !== next) leave(() => { setUnreadVisit(0); setTab(next) })
  }
  function showUnread() {
    // Re-entering from an open reader must clear its filters, page and history too.
    leave(() => { setUnreadVisit(n => n + 1); setTab('tabLibrary') })
  }
  function openFile(path: string) {
    leave(() => { setFile(path); setTab('tabWorkbench') })
  }
  async function run(key: string, action: () => Promise<void>) {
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
  const page: PageProps | undefined = overview ? {
    ...overview, bridge, t, tf, run, notify, refresh, update, copyText,
    busy: key => key === 'settings' ? saving > 0 : pending.has(key),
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
    {!page ? !error && t('loading') : <>
      <Topbar page={page} tab={tab} dirty={dirty} go={go}
        sync={() => void run('sync', async () => {
          const result = unwrap(await bridge.api().sync())
          await refresh()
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
      <div className="dsh-mem-page" inert={!!discard}>
        {tab === 'tabMaintenance' && <Maintenance {...page} openFile={openFile} showUnread={showUnread} />}
        {tab === 'tabWorkbench' && <Workbench {...page} file={file} setDirty={setDirty} leave={leave} select={setFile} />}
        {tab === 'tabLibrary' && <Dialogues key={unreadVisit} {...page} revision={revision} initialUnread={unreadVisit > 0} />}
        {tab === 'tabSources' && <Sources {...page} />}
      </div>
    </>}
  </section>
}

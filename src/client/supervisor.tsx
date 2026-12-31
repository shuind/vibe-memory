/** Session utility and native DSH right-sidebar page. The host owns docking and collapse. */
import { useEffect, useState } from 'react'
import type { SupervisorView } from '../contracts/remote-schema.ts'
import { ForkPane, type ForkProps } from './supervisor-session.tsx'
import { typing, type InsertionActions, type SupervisorChannel, type UseInput } from './supervisor-channel.ts'
import { Switch } from './switch.tsx'
import type { Translate } from './locales.ts'

interface SupervisorProps extends SupervisorChannel {
  sessionId: string
  useInput: UseInput
  inputActions: InsertionActions
  t: Translate
}

function useStatus({ useSupervisor, useInput, t }: SupervisorProps) {
  const state = useSupervisor(s => s)
  const { view, failure, sending } = state
  const auto = state.auto ?? view?.auto ?? false
  const drafting = useInput(typing) || view?.drafting
  // A decision is actionable even during a private reply or a quota pause.
  const key = view?.waitingForUser ? 'decision' : failure || view?.error ? 'failed'
    : view?.quotaPause ? 'paused' : sending || view?.replying ? 'replying'
    : !view?.enabled ? 'supervisor' : auto && drafting ? 'yielding' : view.busy ? 'checking'
    : !auto ? 'active' : view.standby ? 'standby' : 'driving'
  return { ...state, auto, key, status: t(key) }
}

export function SupervisorEntry(props: SupervisorProps & { toggleSupervisor(): void }) {
  const { view, failure, status, key } = useStatus(props)
  const { t } = props
  const detail = view?.waitingForUser || failure || view?.error || view?.research || view?.activity
  const title = [t('supervisor'), key !== 'supervisor' && status, detail].filter(Boolean).join(' · ')
  return <>
    <style>{launcherStyles}</style>
    <button type="button" className="dsh-mem-sv-launch" data-enabled={view?.enabled} data-status={key}
      title={title} aria-label={title} onClick={props.toggleSupervisor}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
      <span role="status">{status}</span>
    </button>
  </>
}

function Suggestion({ view, props }: { view: SupervisorView; props: SupervisorProps }) {
  const { t, run, inputActions, fill } = props
  const { suggestion: text, updatedAt: suggestionAt } = view
  const [notice, setNotice] = useState<'copied' | 'svCopyFailed' | 'editFailed'>()
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(undefined), 3000)
    return () => clearTimeout(timer)
  }, [notice])
  async function copy() {
    try { await navigator.clipboard.writeText(text); setNotice('copied') }
    catch { setNotice('svCopyFailed') }
  }
  return <div className="sv-suggestion">
    <div className="sv-text">{text}</div>
    <div className="sv-row">
      <button type="button" className="sv-primary" onClick={() => void run('send', { suggestionAt })}>{t('sendMain')}</button>
      <button type="button" onClick={() => {
        if (!fill(inputActions, suggestionAt, text)) setNotice('editFailed')
      }}>{t('edit')}</button>
      <button type="button" onClick={copy}>{t(notice === 'copied' ? 'copied' : 'copy')}</button>
    </div>
    {notice && notice !== 'copied' && <small role="status">{t(notice)}</small>}
  </div>
}

function Countdown({ retryAt, t }: { retryAt: number; t: Translate }) {
  const [now, setNow] = useState(Date.now)
  const seconds = Math.ceil((retryAt - now) / 1000)
  const pending = seconds > 0
  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pending])
  const clock = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
  return <time role="timer" title={new Date(retryAt).toLocaleString()}>
    {pending ? `${t('retryTime')} ${clock}` : t('svRetryDue')}
  </time>
}

export function SupervisorPanel(props: SupervisorProps & ForkProps) {
  return <SessionPanel key={props.sessionId} {...props} />
}

function SessionPanel(props: SupervisorProps & ForkProps) {
  const { t, run } = props
  const { view, failure, pending, auto, status, key } = useStatus(props)
  const [confirm, setConfirm] = useState(false)
  const error = failure || view?.error
  const detail = view?.research ? `${t('investigating')} · ${view.research}` : view?.activity
  useEffect(() => {
    if (view?.enabled && !view.forkId && !view.busy && !error && !pending) void run('attach')
  }, [view?.enabled, view?.forkId, view?.busy, pending, error, run])

  return <section className="dsh-mem-sv" aria-label={t('supervisor')}>
    <style>{styles}</style>
    {view?.enabled && <div className="sv-controls">
      <div className="sv-row">
        <span title={t('autoHint')}><Switch checked={auto} label={t('auto')}
          onChange={auto => void run('auto', { auto })} /></span>
        <small className="sv-pill">{t('sent')} {view.sent}</small>
      </div>
      <div className="sv-row sv-toolbar">
        <strong>{t('svPrivate')}</strong>
        <span className="sv-spacer" />
        <button type="button" onClick={() => void run('refresh')}>{t('checkNow')}</button>
        <button type="button" aria-expanded={confirm} onClick={() => setConfirm(!confirm)}>{t('clearLog')}</button>
        <button type="button" className="sv-stop" onClick={() => { setConfirm(false); void run('stop') }}>{t('stop')}</button>
      </div>
      {confirm && <div className="sv-row sv-alert" role="alert">
        {t('confirmClear')}
        <button type="button" className="sv-stop" onClick={() => { setConfirm(false); void run('clear') }}>{t('clearYes')}</button>
        <button type="button" onClick={() => setConfirm(false)}>{t('cancel')}</button>
      </div>}
    </div>}
    {view?.enabled && <div className="sv-fork">
      {view.forkId ? <ForkPane id={view.forkId} props={props} /> : !error && <small className="sv-loading">{t('loading')}</small>}
    </div>}
    {!view?.enabled && <div className="sv-body">
      {!view && !failure && <small>{t('loading')}</small>}
      {view && !view.enabled && <div className="sv-intro">
        <div className="sv-row"><strong>{t('supervisor')}</strong><small className="sv-pill">{t('scope')}</small></div>
        <ul><li>{t('terms')}</li><li>{t('svTools')}</li><li>{t('svRecords')}</li></ul>
        <button type="button" className="sv-primary" disabled={pending === 'start'}
          onClick={() => void run('start')}>{t('start')}</button>
      </div>}
    </div>}
    {view?.enabled && view.suggestion && <Suggestion key={view.updatedAt} props={props} view={view} />}
    {view?.enabled && <div className="sv-live" data-status={key}>
      <div className="sv-row sv-status" role="status">
        <strong>{status}</strong>
        {detail && <small title={detail}>{detail}</small>}
      </div>
      {view.waitingForUser && <div className="sv-alert" role="status">{view.waitingForUser}</div>}
      {view.quotaPause && <div className="sv-row sv-alert sv-quota">
        <strong>{t(view.quotaPause === 'main' ? 'mainPause' : 'observerPause')}</strong>
        {view.retryAt > 0 && <Countdown key={view.retryAt} t={t} retryAt={view.retryAt} />}
        <button type="button" onClick={() => void run('resume')}>{t('resume')}</button>
      </div>}
    </div>}
    {error && <div className="sv-row sv-error" role="alert">
      {error}
      {failure && <button type="button" onClick={() => void run('read')}>{t('retry')}</button>}
    </div>}
  </section>
}

const launcherStyles = `
.dsh-mem-sv-launch { display: inline-flex; align-items: center; gap: 5px; padding: 5px 7px; font: inherit; font-size: 12px; line-height: 18px; border-radius: 8px; border: 0; cursor: pointer; color: var(--dsw-alias-label-secondary); background: transparent; white-space: nowrap; }
.dsh-mem-sv-launch:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-mem-sv-launch[data-enabled=true] { color: var(--dsw-alias-state-success-primary); }
.dsh-mem-sv-launch:is([data-status=decision],[data-status=paused]) { color: var(--dsw-alias-state-warn-primary, #b87400); background: color-mix(in srgb, currentColor 11%, transparent); font-weight: 600; }
.dsh-mem-sv-launch[data-status=failed] { color: var(--dsw-alias-state-error-primary); }
@container (max-width: 430px) {
  .dsh-mem-sv-launch:not([data-status=decision]) span { display: none; }
  .dsh-mem-sv-launch[data-status=decision] svg { display: none; }
}
`

const styles = `
.dsh-mem-sv {
  --sv-good: var(--dsw-alias-state-success-primary, #16835c);
  --sv-warn: var(--dsw-alias-state-warn-primary, #b87400);
  --sv-bad: var(--dsw-alias-state-error-primary, #cc3f45);
  --sv-muted: var(--dsw-alias-label-secondary);
  display: flex; flex-direction: column; min-width: 0; min-height: 0; height: 100%; container-type: inline-size;
  font-size: 13px; line-height: 1.55; overflow: auto; overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base);
}
.dsh-mem-sv > * { flex: none; }
.dsh-mem-sv > :not(.sv-fork) :where(button:not([role=switch])) { flex: none; font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; color: inherit; padding: 4px 8px; border: 0; border-radius: 7px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-sv > :not(.sv-fork) button:not(.sv-primary,[role=switch]):enabled:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-mem-sv > :not(.sv-fork) button.sv-primary { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); font-weight: 500; padding: 6px 10px; }
.dsh-mem-sv > :not(.sv-fork) button.sv-primary:enabled:hover { opacity: .86; }
.dsh-mem-sv > :not(.sv-fork) button:disabled { opacity: .45; cursor: default; }
.dsh-mem-sv .sv-stop { color: var(--sv-bad); }
.dsh-mem-sv > :not(.sv-fork) :is(small, time) { color: var(--sv-muted); font-size: 12px; }
.dsh-mem-sv > :not(.sv-fork) strong { font-weight: 600; }
.dsh-mem-sv .sv-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.dsh-mem-sv .sv-spacer { flex: 1; }
.dsh-mem-sv .sv-pill { border-radius: 999px; background: var(--dsw-alias-bg-layer-2); padding: 1px 8px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.dsh-mem-sv .sv-controls, .dsh-mem-sv .sv-intro, .dsh-mem-sv .sv-live { display: flex; flex-direction: column; gap: 6px; padding: 8px 12px; font-size: 12px; }
.dsh-mem-sv .sv-body:has(.sv-intro) { display: flex; }
.dsh-mem-sv .sv-intro { margin: auto; max-width: 440px; gap: 14px; padding: 16px; border-radius: 14px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); font-size: 13px; }
.dsh-mem-sv .sv-intro strong { font-size: 16px; }
.dsh-mem-sv .sv-intro ul { display: grid; gap: 10px; list-style: disc; padding-inline-start: 17px; margin: 0; color: var(--sv-muted); }
.dsh-mem-sv .sv-intro li::marker { color: var(--sv-good); }
.dsh-mem-sv .sv-intro .sv-primary { padding: 9px; font-size: 13px; }
.dsh-mem-sv .sv-controls { border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dsh-mem-sv .sv-toolbar { gap: 2px; }
.dsh-mem-sv .sv-toolbar button { padding: 4px 6px; background: transparent; }
.dsh-mem-sv .sv-toolbar button:not(.sv-stop) { color: var(--sv-muted); }
.dsh-mem-sv .sv-body { min-height: 72px; flex: 1; padding: 14px 12px; overflow: auto; overscroll-behavior: contain; user-select: text; }
.dsh-mem-sv > .sv-fork { display: flex; flex-direction: column; min-height: 0; min-width: 0; flex: 1 1 0; overflow: hidden; line-height: normal; overflow-wrap: normal; }
.dsh-mem-sv .sv-fork > [data-conversation-content] { min-height: 0; flex: 1; }
.dsh-mem-sv .sv-loading { margin: auto; color: var(--sv-muted); }
.dsh-mem-sv .sv-alert { --sv-tone: var(--sv-warn); }
.dsh-mem-sv .sv-text { white-space: pre-wrap; margin-top: 3px; }
.dsh-mem-sv .sv-suggestion { padding: 9px 10px; margin: 6px 10px; max-height: 24%; overflow: auto; border-radius: 10px; border: 1px solid color-mix(in srgb, var(--sv-good) 32%, transparent); background: color-mix(in srgb, var(--sv-good) 6%, transparent); }
.dsh-mem-sv .sv-suggestion .sv-row { margin-top: 10px; }
.dsh-mem-sv .sv-alert {
  border-left: 3px solid var(--sv-tone); padding: 7px 10px; border-radius: 4px 9px 9px 4px; background: color-mix(in srgb, var(--sv-tone) 9%, transparent);
}
.dsh-mem-sv .sv-live { border-top: 1px solid var(--dsw-alias-border-l1); max-height: 30%; overflow: auto; user-select: text; }
.dsh-mem-sv .sv-live:is([data-status=decision],[data-status=paused],[data-status=yielding]) { --sv-tone: var(--sv-warn); }
.dsh-mem-sv .sv-live[data-status=failed] { --sv-tone: var(--sv-bad); }
.dsh-mem-sv .sv-status { flex-wrap: nowrap; }
.dsh-mem-sv .sv-status::before { content: ""; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--sv-tone, var(--sv-good)); }
.dsh-mem-sv .sv-status strong { white-space: nowrap; }
.dsh-mem-sv .sv-status small { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dsh-mem-sv .sv-quota time { font-variant-numeric: tabular-nums; }
.dsh-mem-sv .sv-quota button { margin-left: auto; }
.dsh-mem-sv .sv-error { padding: 8px 12px; max-height: 20%; overflow: auto; color: var(--sv-bad); user-select: text; }
@container (min-width: 545px) {
  .dsh-mem-sv .sv-controls { flex-direction: row; flex-wrap: wrap; justify-content: space-between; }
  .dsh-mem-sv .sv-toolbar strong, .dsh-mem-sv .sv-toolbar .sv-spacer { display: none; }
  .dsh-mem-sv .sv-controls .sv-alert { flex-basis: 100%; }
}
@container (max-width: 300px) {
  .dsh-mem-sv .sv-toolbar strong, .dsh-mem-sv .sv-toolbar .sv-spacer { display: none; }
  .dsh-mem-sv .sv-toolbar { justify-content: space-between; }
}
`

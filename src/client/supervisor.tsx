/** Session utility and native DSH right-sidebar page. The host owns docking and collapse. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { SUPERVISOR_TEXT_LIMIT, type SupervisorView } from '../contracts/remote-schema.ts'
import { typing, type InsertionActions, type SupervisorChannel, type UseInput } from './supervisor-channel.ts'
import { Switch } from './switch.tsx'
import type { LocaleKey, Translate } from './locales.ts'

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

const labels = new Map<string, LocaleKey>([
  ['user', 'you'], ['reply', 'supervisor'], ['observation', 'observation'], ['suggestion', 'suggestion'],
  ['action', 'action'], ['wait', 'decision'], ['pause', 'paused'], ['resume', 'resumed'], ['error', 'failed'],
])

function Observation({ text, t }: { text: string; t: Translate }) {
  const content = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [long, setLong] = useState(false)
  useLayoutEffect(() => {
    const el = content.current!
    // Measure wrapped lines too: the host lets the reader resize the dock while it is open.
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1 || text.split(/\r\n?|\n/).length > 3)
    if (expanded) return
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [text, expanded])
  return <>
    <div ref={content} className="sv-text sv-observation" data-folded={!expanded}>{text}</div>
    {long && <button type="button" className="sv-link" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{t(expanded ? 'svHide' : 'svShow')}</button>}
  </>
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

const inputLine = 20
function fitRows(el: HTMLTextAreaElement) {
  // Start at one row with no vertical padding, so deletion and soft wraps resize equally.
  el.rows = 1
  if (el.value) el.rows = Math.min(5, Math.max(el.value.split('\n').length, Math.ceil(el.scrollHeight / inputLine)))
}

function PrivateInput({ t, enabled, send }: { t: Translate; enabled: boolean; send(text: string): ReturnType<SupervisorChannel['run']> }) {
  const box = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const [draft, setDraft] = useState('')
  useLayoutEffect(() => {
    if (box.current) fitRows(box.current)
    else composing.current = false
  }, [enabled, draft])
  useLayoutEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let width = el.clientWidth
    const observer = new ResizeObserver(() => {
      if (width === el.clientWidth) return
      width = el.clientWidth
      fitRows(el)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [enabled])
  if (!enabled) return null
  async function ask() {
    const text = draft.trim()
    if (!text || composing.current) return
    setDraft('')
    if (!await send(text)) setDraft(value => value ? `${text}\n${value}` : draft)
  }
  return <div className="sv-input">
    <textarea ref={box} value={draft} rows={1} maxLength={SUPERVISOR_TEXT_LIMIT} placeholder={t('question')}
      aria-label={t('question')} title={t('svShortcuts')} onChange={e => setDraft(e.target.value)}
      onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
      onKeyDown={e => {
        if (e.key !== 'Enter' || e.shiftKey || composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return
        e.preventDefault()
        e.stopPropagation()
        void ask()
      }} />
    <button type="button" className="sv-primary" disabled={!draft.trim()} onClick={ask}>{t('ask')}</button>
  </div>
}

export function SupervisorPanel(props: SupervisorProps) {
  return <SessionPanel key={props.sessionId} {...props} />
}

function SessionPanel(props: SupervisorProps) {
  const { t, run } = props
  const { view, failure, pending, sending, auto, web, status, key } = useStatus(props)
  const [startWeb, setStartWeb] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const body = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const error = failure || view?.error
  const timeline = view?.timeline ?? []
  const latest = timeline.findLast(entry => entry.kind === 'suggestion')
  const observation = timeline.findLast(entry => entry.kind === 'observation')
  const last = timeline.at(-1)
  const detail = view?.research ? `${t('investigating')} · ${view.research}` : view?.activity
  useLayoutEffect(() => {
    if (!view?.enabled) follow.current = true
    if (body.current && follow.current) body.current.scrollTop = view?.enabled ? body.current.scrollHeight : 0
  }, [last?.at, last?.text, timeline.length, sending, view?.enabled, view?.suggestion])

  return <section className="dsh-mem-sv" aria-label={t('supervisor')}>
    <style>{styles}</style>
    {view?.enabled && <div className="sv-controls">
      <div className="sv-row">
        <span title={t('autoHint')}><Switch checked={auto} label={t('auto')}
          onChange={auto => void run('auto', { auto })} /></span>
        <small className="sv-pill">{t('sent')} {view.sent}</small>
        <span className="sv-spacer" />
        <span title={t('svWebHint')}><Switch checked={web ?? view.web} label={t('web')}
          onChange={web => void run('web', { web })} /></span>
      </div>
      <div className="sv-row sv-toolbar">
        <strong>{t('timeline')}</strong>
        <span className="sv-spacer" />
        <button type="button" onClick={() => void run('refresh')}>{t('checkNow')}</button>
        <button type="button" aria-expanded={confirm} onClick={() => setConfirm(!confirm)}>{t('clearLog')}</button>
        <button type="button" className="sv-stop" onClick={() => { setConfirm(false); setStartWeb(false); void run('stop') }}>{t('stop')}</button>
      </div>
      {confirm && <div className="sv-row sv-alert" role="alert">
        {t('confirmClear')}
        <button type="button" className="sv-stop" onClick={() => { setConfirm(false); void run('clear') }}>{t('clearYes')}</button>
        <button type="button" onClick={() => setConfirm(false)}>{t('cancel')}</button>
      </div>}
    </div>}
    <div className="sv-body" ref={body} onScroll={e => {
      const el = e.currentTarget
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36
    }}>
      {!view && !failure && <small>{t('loading')}</small>}
      {view && !view.enabled && <div className="sv-intro">
        <div className="sv-row"><strong>{t('supervisor')}</strong><small className="sv-pill">{t('scope')}</small></div>
        <ul><li>{t('terms')}</li><li>{t('svTools')}</li><li>{t('svRecords')}</li></ul>
        <Switch checked={startWeb} label={t('web')} disabled={pending === 'start'} onChange={setStartWeb} />
        <button type="button" className="sv-primary" disabled={pending === 'start'}
          onClick={() => void run('start', { web: startWeb })}>{t('start')}</button>
      </div>}
      {view?.enabled && <div role="log" aria-label={t('timeline')}>
        {!timeline.length && !sending && <small>{view.busy ? status : t('waiting')}</small>}
        {timeline.map((entry, i) => <article key={`${entry.at}-${i}`} data-kind={entry.kind}>
          <div className="sv-item" data-older={entry.kind === 'observation' && entry !== observation}>
            <div className="sv-row sv-meta"><strong>{t(labels.get(entry.kind) ?? 'action')}</strong>
              {(entry.kind === 'user' || entry.kind === 'reply') && <span>{t('svPrivate')}</span>}
              <time>{new Date(entry.at).toLocaleTimeString()}</time>
            </div>
            {entry === latest && view.suggestion && entry.text === view.suggestion
              ? <Suggestion key={view.updatedAt} props={props} view={view} />
              : entry.kind === 'observation' ? <Observation text={entry.text} t={t} />
              : <div className="sv-text">{entry.text}</div>}
          </div>
        </article>)}
        {view.suggestion && latest?.text !== view.suggestion && <Suggestion key={view.updatedAt} props={props} view={view} />}
        {sending && <article data-kind="user" aria-busy="true"><div className="sv-item">
          <div className="sv-row sv-meta"><strong>{t('you')}</strong><span>{t('svSending')}</span></div>
          <div className="sv-text">{sending}</div>
        </div></article>}
      </div>}
    </div>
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
    <PrivateInput t={t} enabled={!!view?.enabled} send={text => {
      follow.current = true
      return run('ask', { text })
    }} />
  </section>
}

const launcherStyles = `
.dsh-mem-sv-launch { display: inline-flex; align-items: center; gap: 5px; padding: 5px 7px; font: inherit; font-size: 12px; line-height: 18px; border-radius: 8px; border: 0; cursor: pointer; color: var(--dsw-alias-label-secondary); background: transparent; white-space: nowrap; }
.dsh-mem-sv-launch:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-mem-sv-launch[data-enabled=true] { color: var(--dsw-alias-state-success-primary); }
.dsh-mem-sv-launch:is([data-status=decision],[data-status=paused]) { color: var(--dsw-alias-state-warning-primary, #b87400); background: color-mix(in srgb, currentColor 11%, transparent); font-weight: 600; }
.dsh-mem-sv-launch[data-status=failed] { color: var(--dsw-alias-state-error-primary); }
@container (max-width: 430px) {
  .dsh-mem-sv-launch:not([data-status=decision]) span { display: none; }
  .dsh-mem-sv-launch[data-status=decision] svg { display: none; }
}
`

const styles = `
.dsh-mem-sv {
  --sv-good: var(--dsw-alias-state-success-primary, #16835c);
  --sv-warn: var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #b87400));
  --sv-bad: var(--dsw-alias-state-error-primary, #cc3f45);
  --sv-muted: var(--dsw-alias-label-secondary);
  display: flex; flex-direction: column; min-width: 0; min-height: 0; height: 100%; container-type: inline-size;
  font-size: 13px; line-height: 1.55; overflow: auto; overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base);
}
.dsh-mem-sv * { box-sizing: border-box; }
.dsh-mem-sv > * { flex: none; }
.dsh-mem-sv :where(button:not([role=switch])) { flex: none; font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; color: inherit; padding: 4px 8px; border: 0; border-radius: 7px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-sv button:not(.sv-primary,[role=switch]):enabled:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-mem-sv button.sv-primary { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); font-weight: 500; padding: 6px 10px; }
.dsh-mem-sv button.sv-primary:enabled:hover { opacity: .86; }
.dsh-mem-sv button:disabled { opacity: .45; cursor: default; }
.dsh-mem-sv .sv-stop { color: var(--sv-bad); }
.dsh-mem-sv small, .dsh-mem-sv time { color: var(--sv-muted); font-size: 12px; }
.dsh-mem-sv strong { font-weight: 600; }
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
.dsh-mem-sv article { position: relative; padding: 0 0 16px 12px; margin-left: 4px; border-left: 1px solid var(--dsw-alias-border-l2); }
.dsh-mem-sv article:last-child { border-color: transparent; padding-bottom: 0; }
.dsh-mem-sv article::before { content: ""; position: absolute; inset: 6px auto auto -4px; border-radius: 50%; width: 7px; height: 7px; background: var(--sv-tone, var(--dsw-alias-label-tertiary)); }
.dsh-mem-sv article:is([data-kind=suggestion],[data-kind=reply],[data-kind=action],[data-kind=resume]) { --sv-tone: var(--sv-good); }
.dsh-mem-sv article:is([data-kind=wait],[data-kind=pause]), .dsh-mem-sv .sv-alert { --sv-tone: var(--sv-warn); }
.dsh-mem-sv article[data-kind=error] { --sv-tone: var(--sv-bad); }
.dsh-mem-sv .sv-meta { font-size: 12px; color: var(--sv-muted); }
.dsh-mem-sv .sv-meta time { font-size: 11px; font-variant-numeric: tabular-nums; }
.dsh-mem-sv .sv-meta strong { color: var(--sv-tone, currentColor); }
.dsh-mem-sv .sv-text { white-space: pre-wrap; margin-top: 3px; }
.dsh-mem-sv .sv-item[data-older=true] { color: var(--sv-muted); }
.dsh-mem-sv .sv-observation[data-folded=true] { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
.dsh-mem-sv .sv-link { padding: 2px 4px; margin: 2px 0 0 -4px; background: transparent; color: var(--sv-muted); text-decoration: underline; text-underline-offset: 3px; }
.dsh-mem-sv .sv-suggestion { padding: 9px 10px; margin-top: 5px; border-radius: 10px; border: 1px solid color-mix(in srgb, var(--sv-good) 32%, transparent); background: color-mix(in srgb, var(--sv-good) 6%, transparent); }
.dsh-mem-sv .sv-suggestion .sv-row { margin-top: 10px; }
.dsh-mem-sv article:is([data-kind=user],[data-kind=reply]) .sv-item { width: fit-content; max-width: 94%; padding: 8px 11px; border-radius: 4px 12px 12px; background: var(--dsw-alias-bg-layer-1); }
.dsh-mem-sv article[data-kind=user] .sv-item { margin-left: auto; border-radius: 12px 4px 12px 12px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-sv article[aria-busy=true] { opacity: .72; }
.dsh-mem-sv article:is([data-kind=wait],[data-kind=pause],[data-kind=error]) .sv-item, .dsh-mem-sv .sv-alert {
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
.dsh-mem-sv .sv-input { display: flex; align-items: flex-end; gap: 8px; margin: 0 10px 10px; padding: 5px 5px 5px 10px; border-radius: 12px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
.dsh-mem-sv .sv-input:focus-within { border-color: var(--dsw-alias-border-l4, var(--sv-muted)); }
.dsh-mem-sv textarea { flex: 1; min-width: 0; margin: 5px 0; padding: 0; border: 0; outline: 0; background: transparent; color: inherit; font: inherit; line-height: ${inputLine}px; overflow-y: auto; resize: none; }
.dsh-mem-sv textarea:placeholder-shown { overflow: hidden; }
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

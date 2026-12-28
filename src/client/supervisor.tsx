/** Session utility and native DSH right-sidebar page. The host owns docking and collapse. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { SUPERVISOR_TEXT_LIMIT, type SupervisorView } from '../contracts/remote-schema.ts'
import { typing, type InsertionActions, type SupervisorChannel, type UseInput } from './supervisor-channel.ts'

export const supervisorEn = {
  supervisor: 'Supervisor', scope: 'This session only',
  terms: 'Checks fork this session with the same model and tool definitions, at additional cost. Only read-only searches can run. Records and reply pairings stay local. Only your own messages to the supervisor are used for deeprecall learning.',
  web: 'Allow public web searches', investigating: 'Investigating',
  auto: 'Auto-send', sent: 'Sent', driving: 'Auto on', replying: 'Replying',
  standby: 'Auto ready', yielding: 'Your turn', decision: 'Your call',
  autoHint: 'Typing in the main composer pauses automatic delivery without turning it off.',
  checking: 'Observing', active: 'Suggestions', start: 'Start for this session', stop: 'Stop',
  paused: 'Paused', mainPause: 'Main session paused', observerPause: 'Supervisor paused',
  retryTime: 'Next retry', resume: 'Resume now', retry: 'Retry', loading: 'Loading…',
  observation: 'Observation', checkNow: 'Check now', waiting: 'Waiting for the next observation.',
  suggestion: 'Suggestion', sendMain: 'Send to main', edit: 'Insert to edit', copy: 'Copy', copied: 'Copied',
  copyFailed: 'Select the suggestion to copy manually.', editFailed: 'The draft changed or is unavailable. Try again.',
  timeline: 'Session timeline', you: 'You', ask: 'Send', question: 'Message the supervisor…',
  clearLog: 'Clear history', confirmClear: 'Clear supervisor history for this session?',
  clearYes: 'Clear', cancel: 'Cancel', action: 'Action', resumed: 'Resumed', failed: 'Error',
}

export const supervisorZh: typeof supervisorEn = {
  supervisor: '监督者', scope: '仅当前会话',
  terms: '监督者从主会话分叉，沿用模型和工具声明，另计用量。执行时只放行只读检索。监督记录和真人回复配对保存在本地，只有你对监督者说的原话会供 deeprecall 学习。',
  web: '允许搜索公开网页', investigating: '正在查证',
  auto: '自动代发', sent: '已代发', driving: '代发中', replying: '回复中',
  standby: '代发待命', yielding: '让你先发', decision: '待你拍板',
  autoHint: '在主会话输入时，监督者会立即让你先发，不会关闭自动代发。',
  checking: '观察中', active: '仅建议', start: '为当前会话开启', stop: '停止监督',
  paused: '已暂停', mainPause: '主会话已暂停', observerPause: '监督者已暂停',
  retryTime: '下次重试', resume: '立即恢复', retry: '重试', loading: '读取中…',
  observation: '观察', checkNow: '看一眼', waiting: '等待下一次观察。',
  suggestion: '建议', sendMain: '发送到主会话', edit: '填入编辑', copy: '复制', copied: '已复制',
  copyFailed: '请选中建议后手动复制。', editFailed: '草稿已更改或暂不可用，请重试。',
  timeline: '本场监督记录', you: '你', ask: '发送', question: '和监督者说点什么…',
  clearLog: '清空记录', confirmClear: '清空本场监督记录？',
  clearYes: '清空', cancel: '取消', action: '操作', resumed: '已恢复', failed: '出错',
}

interface SupervisorProps extends SupervisorChannel {
  sessionId: string
  useInput: UseInput
  inputActions: InsertionActions
  t: (key: keyof typeof supervisorEn) => string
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
  const [notice, setNotice] = useState<'copied' | 'copyFailed' | 'editFailed'>()
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(undefined), 3000)
    return () => clearTimeout(timer)
  }, [notice])
  async function copy() {
    try { await navigator.clipboard.writeText(text); setNotice('copied') }
    catch { setNotice('copyFailed') }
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

const labels = new Map<string, keyof typeof supervisorEn>([
  ['user', 'you'], ['reply', 'supervisor'], ['observation', 'observation'], ['suggestion', 'suggestion'],
  ['action', 'action'], ['wait', 'decision'], ['pause', 'paused'], ['resume', 'resumed'], ['error', 'failed'],
])

export function SupervisorPanel(props: SupervisorProps) {
  return <SessionPanel key={props.sessionId} {...props} />
}

function SessionPanel(props: SupervisorProps) {
  const { t, run } = props
  const { view, failure, pending, sending, auto, status } = useStatus(props)
  const [web, setWeb] = useState(false)
  const [draft, setDraft] = useState('')
  const [confirm, setConfirm] = useState(false)
  const body = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const error = failure || view?.error
  const timeline = view?.timeline ?? []
  const latest = timeline.findLast(entry => entry.kind === 'suggestion')
  const last = timeline.at(-1)
  useLayoutEffect(() => {
    if (body.current && follow.current) body.current.scrollTop = body.current.scrollHeight
  }, [last?.at, last?.text, timeline.length, sending, view?.enabled])

  async function ask() {
    const text = draft.trim()
    if (!text) return
    follow.current = true
    setDraft('')
    if (!await run('ask', { text })) setDraft(value => value ? `${text}\n${value}` : draft)
  }

  return <section className="dsh-mem-sv" aria-label={t('supervisor')}>
    <style>{styles}</style>
    {view?.enabled && <div className="sv-controls">
      <div className="sv-row">
        <label title={t('autoHint')}><input type="checkbox" role="switch" checked={auto}
          onChange={e => void run('auto', { auto: e.target.checked })} /> {t('auto')}</label>
        <small>{t('sent')} {view.sent}</small>
        <span className="sv-spacer" />
        <button type="button" onClick={() => { setConfirm(false); setWeb(false); void run('stop') }}>{t('stop')}</button>
      </div>
      <div className="sv-row">
        <strong>{t('timeline')}</strong>
        <span className="sv-spacer" />
        <button type="button" onClick={() => void run('refresh')}>{t('checkNow')}</button>
        <button type="button" onClick={() => setConfirm(!confirm)}>{t('clearLog')}</button>
      </div>
      {confirm && <div className="sv-row sv-alert">
        {t('confirmClear')}
        <button type="button" onClick={() => { setConfirm(false); void run('clear') }}>{t('clearYes')}</button>
        <button type="button" onClick={() => setConfirm(false)}>{t('cancel')}</button>
      </div>}
    </div>}
    <div className="sv-body" ref={body} onScroll={e => {
      const el = e.currentTarget
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36
    }}>
      {!view && !failure && <small>{t('loading')}</small>}
      {view && !view.enabled && <div className="sv-intro">
        <strong>{t('scope')}</strong>
        <div>{t('terms')}</div>
        <label><input type="checkbox" checked={web} onChange={e => setWeb(e.target.checked)} /> {t('web')}</label>
        <button type="button" className="sv-primary" disabled={pending === 'start'} onClick={() => void run('start', { web })}>{t('start')}</button>
      </div>}
      {view?.enabled && <div role="log" aria-label={t('timeline')}>
        {!timeline.length && !sending && <small>{view.busy ? status : t('waiting')}</small>}
        {timeline.map((entry, i) => <article key={`${entry.at}-${i}`} data-kind={entry.kind}>
          <div className="sv-row"><strong>{t(labels.get(entry.kind) ?? 'action')}</strong>
            <time>{new Date(entry.at).toLocaleTimeString()}</time>
          </div>
          {entry === latest && view.suggestion && entry.text === view.suggestion
            ? <Suggestion key={view.updatedAt} props={props} view={view} />
            : <div className="sv-text">{entry.text}</div>}
        </article>)}
        {view.suggestion && latest?.text !== view.suggestion && <Suggestion key={view.updatedAt} props={props} view={view} />}
        {sending && <article data-kind="user"><strong>{t('you')}</strong><div className="sv-text">{sending}</div></article>}
      </div>}
    </div>
    {view?.enabled && <div className="sv-live">
      {view.waitingForUser && <div role="status" className="sv-alert">
        <strong>{t('decision')}</strong> · {view.waitingForUser}
      </div>}
      {view.quotaPause && <div className="sv-row sv-alert">
        <strong>{t(view.quotaPause === 'main' ? 'mainPause' : 'observerPause')}</strong>
        {view.retryAt > 0 && <span>{t('retryTime')} {new Date(view.retryAt).toLocaleTimeString()}</span>}
        <button type="button" onClick={() => void run('resume')}>{t('resume')}</button>
      </div>}
      <small>{status}{view.research ? ' · ' + t('investigating') + ' · ' + view.research : view.activity && ' · ' + view.activity}</small>
    </div>}
    {error && <div className="sv-row sv-error" role="alert">
      {error}
      {failure && <button type="button" onClick={() => void run('read')}>{t('retry')}</button>}
    </div>}
    {view?.enabled && <div className="sv-input">
      <textarea value={draft} rows={2} maxLength={SUPERVISOR_TEXT_LIMIT} placeholder={t('question')} aria-label={t('question')}
        onChange={e => setDraft(e.target.value)} onKeyDown={e => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
          e.preventDefault()
          e.stopPropagation()
          void ask()
        }} />
      <button type="button" className="sv-primary" disabled={!draft.trim()} onClick={ask}>{t('ask')}</button>
    </div>}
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
.dsh-mem-sv { display: flex; flex-direction: column; min-width: 0; min-height: 0; height: 100%; font-size: 13px; line-height: 1.55; overflow: auto; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); }
.dsh-mem-sv > * { flex: none; }
.dsh-mem-sv button { flex: none; font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; color: inherit; padding: 4px 8px; border: 0; border-radius: 7px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-sv button:not(.sv-primary):enabled:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-mem-sv button.sv-primary { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); font-weight: 500; padding: 6px 10px; }
.dsh-mem-sv button.sv-primary:enabled:hover { opacity: .86; }
.dsh-mem-sv button:disabled { opacity: .45; cursor: default; }
.dsh-mem-sv label { display: inline-flex; gap: 5px; align-items: center; cursor: pointer; }
.dsh-mem-sv label input { margin: 0; }
.dsh-mem-sv small, .dsh-mem-sv time { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-mem-sv strong { font-weight: 600; }
.dsh-mem-sv .sv-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.dsh-mem-sv .sv-spacer { flex: 1; }
.dsh-mem-sv .sv-controls, .dsh-mem-sv .sv-intro, .dsh-mem-sv .sv-live { display: flex; flex-direction: column; gap: 9px; padding: 10px 14px; }
.dsh-mem-sv .sv-intro { gap: 16px; padding: 0; }
.dsh-mem-sv .sv-controls { border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dsh-mem-sv .sv-body { min-height: 72px; flex: 1; padding: 14px; overflow: auto; overscroll-behavior: contain; user-select: text; }
.dsh-mem-sv article { position: relative; padding: 0 0 18px 14px; margin-left: 4px; border-left: 1px solid var(--dsw-alias-border-l2); }
.dsh-mem-sv article:last-child { border-color: transparent; padding-bottom: 0; }
.dsh-mem-sv article::before { content: ""; position: absolute; inset: 6px auto auto -4px; border-radius: 50%; width: 7px; height: 7px; background: var(--dsw-alias-label-tertiary); }
.dsh-mem-sv article:is([data-kind=suggestion],[data-kind=reply],[data-kind=action])::before { background: var(--dsw-alias-state-success-primary); }
.dsh-mem-sv article:is([data-kind=wait],[data-kind=pause])::before { background: var(--dsw-alias-state-warning-primary, #b87400); }
.dsh-mem-sv article[data-kind=error]::before { background: var(--dsw-alias-state-error-primary); }
.dsh-mem-sv .sv-text { white-space: pre-wrap; margin-top: 3px; }
.dsh-mem-sv .sv-suggestion, .dsh-mem-sv article[data-kind=user] .sv-text { padding: 9px 11px; margin-top: 5px; border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
.dsh-mem-sv .sv-suggestion .sv-row { margin-top: 10px; }
.dsh-mem-sv .sv-live { border-top: 1px solid var(--dsw-alias-border-l1); max-height: 30%; overflow: auto; user-select: text; }
.dsh-mem-sv .sv-alert { border-left: 3px solid var(--dsw-alias-state-warning-primary, #b87400); padding: 3px 8px; }
.dsh-mem-sv .sv-error { padding: 8px 14px; max-height: 20%; overflow: auto; color: var(--dsw-alias-state-error-primary); user-select: text; }
.dsh-mem-sv .sv-input { display: flex; align-items: center; gap: 8px; padding: 2px 12px 12px; }
.dsh-mem-sv textarea { flex: 1; min-width: 0; padding: 7px 9px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: inherit; font: inherit; resize: none; }
`

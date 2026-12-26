/** A Session-scoped header control. The only host operation here is supervise(). */
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type FC, type PointerEvent, type ReactNode } from 'react'
import { SUPERVISOR_AUTO_LIMIT, SUPERVISOR_TEXT_LIMIT } from '../contracts/remote-schema.ts'
import { typing, type SupervisorChannel, type UseInput } from './supervisor-channel.ts'

export const supervisorEn = {
  supervisor: 'Supervisor',
  scope: 'This session only',
  terms: 'Each check forks the full session in memory with the same model and tools. Read-only behavior is requested by prompt, not enforced. Extra usage applies. The next human reply is paired locally with the assessment. Private chat stays on this fork.',
  web: 'Allow public searches by prompt', investigating: 'Investigating',
  auto: 'Auto-send suggestions', rounds: 'Turn limit', driving: 'Auto-sending',
  autoHint: 'Starts with the current completed turn. Typing or stopping takes over. Sent as the supervisor, not you.',
  checking: 'Checking…', active: 'Active', start: 'Start for this session', stop: 'Stop',
  drag: 'Drag to move', fold: 'Collapse', retry: 'Retry', loading: 'Loading…',
  progress: 'Live progress', observation: 'Model observation', checkNow: 'Check now',
  waiting: 'Waiting for an observation.', suggestion: 'Suggestion', copy: 'Copy', copied: 'Copied',
  copyFailed: 'Select the suggestion to copy manually.',
  chat: 'Private chat', you: 'You', ask: 'Ask', question: 'Ask the supervisor privately…',
}

export const supervisorZh: typeof supervisorEn = {
  supervisor: '监督者',
  scope: '仅当前会话',
  terms: '每次查看都从完整主会话分叉，沿用模型和工具，另计用量。只读靠提示词约束，不是权限隔离。判断与下次真人回复在本地配对，私聊只留在本轮分叉。',
  web: '允许旁观搜索公开网页（提示词约束）', investigating: '正在查证',
  auto: '自动代发建议', rounds: '连续轮数上限', driving: '代发中',
  autoHint: '从当前已结束的回合开始，以监督者署名发送。主输入框打字或停止即可接管。',
  checking: '查看中…', active: '已开启', start: '为当前会话开启', stop: '停止',
  drag: '拖动浮窗', fold: '收起', retry: '重试', loading: '读取中…',
  progress: '即时进展', observation: '模型观察', checkNow: '看一眼',
  waiting: '等待模型观察。', suggestion: '建议', copy: '复制', copied: '已复制',
  copyFailed: '请选中建议后手动复制。',
  chat: '私聊', you: '你', ask: '提问', question: '私下问监督者…',
}

interface SupervisorProps extends SupervisorChannel {
  sessionId: string
  useInput: UseInput
  t: (key: keyof typeof supervisorEn) => string
  useDocumentPortal?: () => FC<{ children?: ReactNode }>
}


// Keep the whole panel reachable when its content grows or the window shrinks.
function useFloatingPanel(open: boolean) {
  const panel = useRef<HTMLDivElement>(null)
  const position = useRef<{ x: number; y: number } | null>(null)
  const offset = useRef({ x: 0, y: 0 })
  function place() {
    const el = panel.current
    if (!el) return
    const viewport = el.ownerDocument.documentElement
    const right = viewport.clientWidth - el.offsetWidth
    const bottom = viewport.clientHeight - el.offsetHeight
    el.style.left = `${Math.max(10, Math.min(position.current?.x ?? right - 20, right - 10))}px`
    el.style.top = `${Math.max(10, Math.min(position.current?.y ?? 60, bottom - 10))}px`
  }
  useLayoutEffect(() => {
    const el = panel.current
    if (!el || !open) return
    place()
    el.focus({ preventScroll: true })
    const observer = new ResizeObserver(place)
    observer.observe(el)
    observer.observe(el.ownerDocument.documentElement)
    return () => observer.disconnect()
  }, [open])
  const grip = {
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      if (!e.isPrimary || e.button !== 0 || !panel.current) return
      const box = panel.current.getBoundingClientRect()
      offset.current = { x: e.clientX - box.left, y: e.clientY - box.top }
      e.currentTarget.setPointerCapture(e.pointerId)
    },
    onPointerMove(e: PointerEvent<HTMLDivElement>) {
      if (!e.isPrimary || !e.currentTarget.hasPointerCapture(e.pointerId)) return
      position.current = { x: e.clientX - offset.current.x, y: e.clientY - offset.current.y }
      place()
    },
  }
  return { panel, grip }
}

function Suggestion({ text, t }: { text: string; t: SupervisorProps['t'] }) {
  const [status, setStatus] = useState<'copied' | 'copyFailed'>()
  useEffect(() => {
    if (!status) return
    const timer = setTimeout(() => setStatus(undefined), 2500)
    return () => clearTimeout(timer)
  }, [status])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setStatus('copied')
    } catch {
      setStatus('copyFailed')
    }
  }
  return (
    <div className="sv-suggestion">
      <div className="sv-row">
        <strong>{t('suggestion')}</strong>
        <button type="button" onClick={copy}>{t(status === 'copied' ? 'copied' : 'copy')}</button>
      </div>
      <div className="sv-text">{text}</div>
      {status === 'copyFailed' && <small role="status">{t(status)}</small>}
    </div>
  )
}

export function SupervisorEntry(props: SupervisorProps) {
  // A new session must not inherit any rendered content, pending request or private draft.
  return props.sessionId ? <SessionSupervisor key={props.sessionId} {...props} /> : null
}

function SessionSupervisor(props: SupervisorProps) {
  const { t, useDocumentPortal = () => Fragment } = props
  const Portal = useDocumentPortal()
  const [open, setOpen] = useState(false)
  const [web, setWeb] = useState(false)
  const [draft, setDraft] = useState('')
  const launcher = useRef<HTMLButtonElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const { panel, grip } = useFloatingPanel(open)
  const { run } = props
  const { view, failure, pending } = props.useSupervisor(s => s)
  const hasDraft = props.useInput(typing)
  const [limit, setLimit] = useState(SUPERVISOR_AUTO_LIMIT)
  const enabled = view?.enabled
  const busy = view?.busy || !!pending
  const status = view?.auto ? `${t('driving')} ${view.sent}/${view.limit}` : enabled ? t(busy ? 'checking' : 'active') : t('scope')
  const error = failure || view?.error
  const last = view?.history.at(-1)
  useLayoutEffect(() => {
    if (body.current && last) body.current.scrollTop = body.current.scrollHeight
  }, [open, last?.role, last?.text, view?.history.length])

  function fold() {
    setOpen(false)
    launcher.current?.focus({ preventScroll: true })
  }
  async function ask() {
    if (!view?.canAsk || busy || !draft.trim()) return
    const result = await run('ask', { text: draft.trim() })
    if (result && !result.error) setDraft(value => value === draft ? '' : value)
  }
  return (
    <>
      <style>{styles}</style>
      <button type="button" ref={launcher} className="dsh-mem-sv-launch" data-enabled={enabled}
        title={`${t('supervisor')} · ${status}`} aria-label={`${t('supervisor')} · ${status}`} aria-expanded={open}
        onClick={() => { if (open) fold(); else { setOpen(true); void run('read') } }}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
        <span>{view?.auto ? status : t('supervisor')}</span>
      </button>
      {open && <Portal>
        <div ref={panel} className="dsh-mem-sv" role="dialog" aria-label={t('supervisor')} tabIndex={-1}
          onKeyDown={e => {
            e.stopPropagation()
            if (e.key === 'Escape' && !e.nativeEvent.isComposing) fold()
          }}>
          <div className="sv-row sv-head">
            <div className="sv-grip" title={t('drag')} {...grip}>
              <strong>{t('supervisor')}</strong><small role="status">{status}</small>
            </div>
            {enabled && <button type="button" disabled={pending === 'stop'} onClick={() => { setWeb(false); setDraft(''); void run('stop') }}>{t('stop')}</button>}
            <button type="button" title={t('fold')} aria-label={t('fold')} onClick={fold}>−</button>
          </div>
          <div ref={body} className="sv-body">
            {!view && !failure && <small>{t('loading')}</small>}
            {view && !enabled && <>
              <div>{t('terms')}</div>
              <label><input type="checkbox" checked={web} onChange={e => setWeb(e.target.checked)} /> {t('web')}</label>
              <button type="button" className="sv-primary" disabled={!!pending} onClick={() => void run('start', { web })}>{t('start')}</button>
            </>}
            {view?.enabled && <>
              <div>
                <div className="sv-row">
                  <label><input type="checkbox" checked={view.auto} disabled={!!pending || (!view.auto && hasDraft)}
                    onChange={e => void run('auto', { auto: e.target.checked, limit })} /> {t('auto')}</label>
                  <label><small>{t('rounds')}</small>{' '}
                    <select disabled={view.auto || !!pending} value={view.auto ? view.limit : limit}
                      onChange={e => setLimit(Number(e.target.value))}>
                      {Array.from({ length: SUPERVISOR_AUTO_LIMIT }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
                    </select>
                  </label>
                </div>
                <small>{t('autoHint')}</small>
              </div>
              <div>
                <div className="sv-row">
                  <strong>{t('progress')}</strong>
                  {view.updatedAt > 0 && <small>{new Date(view.updatedAt).toLocaleTimeString()}</small>}
                </div>
                <div className="sv-text">{view.activity || status}</div>
              </div>
              <div>
                <div className="sv-row">
                  <strong>{t('observation')}</strong>
                  <button type="button" disabled={busy} onClick={() => void run('refresh')}>{t('checkNow')}</button>
                </div>
                {view.research && <small role="status">{t('investigating')} · {view.research}</small>}
                <div className="sv-text">{view.observation || <small>{busy ? status : t('waiting')}</small>}</div>
              </div>
              {view.suggestion && <Suggestion key={view.suggestion} text={view.suggestion} t={t} />}
              {view.history.length > 0 && <div role="log" aria-label={t('chat')}>
                {view.history.map((item, i) => (
                  <div key={i} className="sv-message" data-role={item.role}>
                    <small>{t(item.role === 'user' ? 'you' : 'supervisor')}</small>
                    <div className="sv-text">{item.text}</div>
                  </div>
                ))}
              </div>}
            </>}
            {error && <div className="sv-row sv-error" role="alert">
              {error}
              {failure && <button type="button" onClick={() => void run('read')}>{t('retry')}</button>}
            </div>}
          </div>
          {enabled && <div className="sv-row sv-input">
            <textarea value={draft} rows={2} maxLength={SUPERVISOR_TEXT_LIMIT} placeholder={t('question')} aria-label={t('question')}
              onChange={e => setDraft(e.target.value)} onKeyDown={e => {
                if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
                e.preventDefault()
                void ask()
              }} />
            <button type="button" className="sv-primary" disabled={!view.canAsk || busy || !draft.trim()} onClick={ask}>{t('ask')}</button>
          </div>}
        </div>
      </Portal>}
    </>
  )
}

const styles = `
.dsh-mem-sv-launch, .dsh-mem-sv button { font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; color: inherit; padding: 4px 9px; border: 0; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-sv-launch { display: inline-flex; align-items: center; gap: 5px; padding: 5px; color: var(--dsw-alias-label-secondary); background: transparent; white-space: nowrap; }
.dsh-mem-sv-launch[data-enabled=true] { color: var(--dsw-alias-state-success-primary); }
.dsh-mem-sv-launch:is(:hover,[aria-expanded=true]), .dsh-mem-sv button:not(.sv-primary):enabled:hover { background: var(--dsw-alias-interactive-bg-hover); }
@container (max-width: 520px) { .dsh-mem-sv-launch span { display: none; } }
.dsh-mem-sv { position: fixed; z-index: 60; display: flex; flex-direction: column; box-sizing: border-box; width: min(358px, 100vw - 20px); max-height: min(580px, 100dvh - 20px); overflow: hidden; font-size: 13px; line-height: 1.55; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l2); border-radius: 14px; box-shadow: 0 8px 30px #0002, 0 2px 5px #0001; outline: none; -webkit-app-region: no-drag; }
.dsh-mem-sv button { flex: none; white-space: nowrap; }
.dsh-mem-sv button.sv-primary { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); font-weight: 500; padding: 6px 12px; }
.dsh-mem-sv button.sv-primary:enabled:hover { opacity: .86; }
.dsh-mem-sv button:disabled { opacity: .45; cursor: default; }
.dsh-mem-sv small { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-mem-sv strong { font-weight: 600; }
.dsh-mem-sv select { color: inherit; font: inherit; border-radius: 6px; background: var(--dsw-alias-bg-layer-2); padding: 3px 7px; border: 0; }
.dsh-mem-sv .sv-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.dsh-mem-sv .sv-head { padding: 7px 10px 7px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dsh-mem-sv .sv-grip { display: flex; flex: 1; align-items: center; gap: 8px; min-height: 30px; cursor: grab; touch-action: none; user-select: none; }
.dsh-mem-sv .sv-grip:active { cursor: grabbing; }
.dsh-mem-sv .sv-grip::before { content: ''; width: 7px; height: 12px; background: radial-gradient(circle, currentColor 1px, transparent 1.2px) 0 0/4px 4px; opacity: .4; }
.dsh-mem-sv .sv-body { display: flex; flex-direction: column; gap: 14px; padding: 14px; overflow: auto; overscroll-behavior: contain; overflow-wrap: anywhere; user-select: text; }
.dsh-mem-sv .sv-body > * { flex: none; }
.dsh-mem-sv .sv-text { white-space: pre-wrap; margin-top: 3px; }
.dsh-mem-sv .sv-suggestion, .dsh-mem-sv .sv-message[data-role=user] { padding: 9px 11px; border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
.dsh-mem-sv .sv-message + .sv-message { margin-top: 10px; }
.dsh-mem-sv .sv-message[data-role=user] { margin-left: 24px; }
.dsh-mem-sv .sv-error { color: var(--dsw-alias-state-error-primary); }
.dsh-mem-sv .sv-input { padding: 10px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dsh-mem-sv textarea { flex: 1; min-width: 0; padding: 7px 9px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: inherit; font: inherit; resize: none; }
`
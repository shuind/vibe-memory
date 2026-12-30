import { useEffect, useState } from 'react'
import { QUESTIONS_PATH, type RunSummary } from '../../contracts/remote-schema.ts'
import {
  DEFAULT_MAINTAIN_TIMES,
  isValidMaintainTime,
  MAX_MAINTAIN_TIMES,
  nextScheduledSlot,
  normalizeMaintainTimes,
  type MaintainScheduleMode,
} from '../../contracts/schedule.ts'
import { unwrap, type MaintainerRole } from '../api.ts'
import type { Translate, TranslateFormat } from '../locales.ts'
import { Switch } from '../switch.tsx'
import { ConfirmButton, NumberField, useRead, type PageProps } from './shared.tsx'
import { WakeModelField } from './model.tsx'
import { MEMORY_PATH } from './workbench.tsx'

const SUGGESTED_TIMES = ['03:00', '23:00', '12:30', '18:00', '09:00', '00:00'] as const

function relativeDir(full: string, root: string): string {
  if (!full) return '-'
  if (!root) return full
  const cleanRoot = root.replace(/[\\/]+$/, '')
  if (full.startsWith(cleanRoot) && (full[cleanRoot.length] === '\\' || full[cleanRoot.length] === '/')) {
    return full.slice(cleanRoot.length + 1)
  }
  return full
}

function nextSuggestedTime(times: readonly string[]): string {
  return SUGGESTED_TIMES.find(candidate => !times.includes(candidate)) ?? '23:00'
}

function MaintainScheduleField({ page, disabled }: { page: PageProps; disabled: boolean }) {
  const { t, tf, settings, update } = page
  const mode: MaintainScheduleMode = settings.maintainSchedule ?? 'interval'
  const times = settings.maintainTimes?.length ? settings.maintainTimes : [...DEFAULT_MAINTAIN_TIMES]
  const [draftMinutes, setDraftMinutes] = useState<string>()
  const [draftTime, setDraftTime] = useState(() => nextSuggestedTime(times))
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    if (mode !== 'times') return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [mode])

  useEffect(() => {
    if (times.includes(draftTime)) setDraftTime(nextSuggestedTime(times))
  }, [times.join(',')])

  const min = 5
  const max = 10080
  const n = draftMinutes === undefined ? settings.maintainIntervalMinutes : Number(draftMinutes)
  const invalid = !Number.isInteger(n) || n < min || n > max
  function commitMinutes(next: number) {
    if (next !== settings.maintainIntervalMinutes) void update({ maintainIntervalMinutes: next })
    setDraftMinutes(undefined)
  }

  function addTime() {
    const trimmed = draftTime.trim()
    if (disabled || !isValidMaintainTime(trimmed) || times.includes(trimmed) || times.length >= MAX_MAINTAIN_TIMES) return
    const next = normalizeMaintainTimes([...times, trimmed])
    void update({ maintainTimes: next })
    setDraftTime(nextSuggestedTime(next))
  }

  function removeTime(target: string) {
    if (disabled || times.length <= 1) return
    void update({ maintainTimes: times.filter(item => item !== target) })
  }

  const upcoming = mode === 'times' ? nextScheduledSlot(now, times) : null
  const canAdd = !disabled && isValidMaintainTime(draftTime.trim()) && !times.includes(draftTime.trim()) && times.length < MAX_MAINTAIN_TIMES

  return <div className="dsh-mem-field" data-dim={disabled}>
    <div className="dsh-mem-field-label">
      <span>{t('maintainTiming')}</span>
      <div className="dsh-mem-seg dsh-mem-seg-sm" role="group" aria-label={t('maintainTiming')}>
        {(['interval', 'times'] as const).map(option => (
          <button key={option} type="button" aria-pressed={mode === option} disabled={disabled}
            onClick={() => { if (mode !== option) void update({ maintainSchedule: option }) }}>
            {t(option === 'interval' ? 'scheduleModeInterval' : 'scheduleModeTimes')}
          </button>
        ))}
      </div>
    </div>
    {mode === 'interval' ? <>
      <input className="dsh-mem-input" type="number" inputMode="numeric" step={1} min={min} max={max}
        aria-label={t('maintainInterval')} aria-invalid={invalid} disabled={disabled} value={draftMinutes ?? settings.maintainIntervalMinutes}
        onChange={e => setDraftMinutes(e.target.value)}
        onBlur={() => { if (draftMinutes !== undefined && !invalid) commitMinutes(n) }}
        onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setDraftMinutes(undefined) }} />
      <div className="dsh-mem-chips">
        {[360, 720, 1440].map(minutes => (
          <button key={minutes} type="button" className="dsh-mem-chip" aria-pressed={minutes === settings.maintainIntervalMinutes}
            disabled={disabled} onMouseDown={e => e.preventDefault()} onClick={() => commitMinutes(minutes)}>
            {minutes / 60}h
          </button>
        ))}
      </div>
      {invalid && <span className="dsh-mem-error-text" role="alert">{tf('rangeHint', { min, max })}</span>}
    </> : <>
      <div className="dsh-mem-chips">
        {times.map(item => (
          <span key={item} className="dsh-mem-time-chip">
            {item}
            {times.length > 1 && (
              <button type="button" disabled={disabled} aria-label={tf('removeTime', { time: item })}
                title={tf('removeTime', { time: item })} onClick={() => removeTime(item)}>×</button>
            )}
          </span>
        ))}
      </div>
      {times.length < MAX_MAINTAIN_TIMES ? (
        <div className="dsh-mem-time-add">
          <input className="dsh-mem-input" type="time" aria-label={t('maintainTimesLabel')} disabled={disabled}
            value={draftTime} onChange={e => setDraftTime(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addTime() } }} />
          <button type="button" className="dsh-mem-btn" disabled={!canAdd} onClick={addTime}>{t('addTime')}</button>
        </div>
      ) : (
        <span className="dsh-mem-faint">{tf('scheduleTimesMax', { n: MAX_MAINTAIN_TIMES })}</span>
      )}
      {upcoming && (
        <span className="dsh-mem-faint">
          {tf(upcoming.isToday ? 'nextRunToday' : 'nextRunTomorrow', { time: upcoming.time })}
        </span>
      )}
    </>}
  </div>
}

function shortSession(id: string, other: string | undefined) {
  const value = id.replace(/^session-/, '')
  const prefix = value.slice(0, 8)
  // Sessions created together can share the same first eight characters.
  return other?.replace(/^session-/, '').startsWith(prefix) ? value.slice(-8) : prefix
}

function ReplyBox({ info, t, tf }: { info: RunSummary; t: Translate; tf: TranslateFormat }) {
  const body = info.error
    ?? (info.reply?.trim() || t(info.ran ? 'replyEmpty' : 'replyNotRan'))
  return (
    <details className="dsh-mem-reply" data-kind={info.error ? 'error' : 'ok'}>
      <summary>
        <span>{t(info.error ? 'replyFailed' : 'replyTitle')}</span>
        <span className="dsh-mem-faint">
          {new Date(info.at).toLocaleString()}
          {info.syncedCount !== undefined && ` · ${tf('replySynced', { n: info.syncedCount })}`}
        </span>
      </summary>
      <div className="dsh-mem-reply-body">{body}</div>
    </details>
  )
}

export function Maintenance(page: PageProps & { openFile(path: string): void; showUnread(): void }) {
  const { t, tf, status, settings, openFile, showUnread, update, notify, bridge, run, busy, refresh, copyText, openSession } = page
  const [replies, setReplies] = useState<Partial<Record<MaintainerRole, RunSummary>>>({})
  const catalog = useRead('modelCatalog', async () => unwrap(await bridge.api().modelCatalog()))
  const saving = busy('settings')
  function card(role: MaintainerRole) {
    const memory = role === 'memory'
    const title = t(memory ? 'roleMemory' : 'roleSupervisor')
    const id = memory ? status.maintainerSessionId : status.supervisorMaintainerSessionId
    const otherId = memory ? status.supervisorMaintainerSessionId : status.maintainerSessionId
    const path = memory ? MEMORY_PATH : QUESTIONS_PATH
    const dir = memory ? status.memoryMaintainerDir : status.supervisorMaintainerDir
    const model = memory ? 'memoryWakeModel' : 'supervisorWakeModel'
    const choice = status[model] ?? 'session'
    const running = busy(role) || (status.runningRoles?.includes(role) ?? status.maintainerRunning)
    const locked = running || status.maintainerRunning || busy('memory') || busy('supervisor') || busy('rollback') || busy(`reset:${role}`) || saving
    const saved = memory ? status.lastMemoryRun : status.lastSupervisorRun
    const recent = replies[role]
    const result = recent && (!saved || saved.at <= recent.at) ? recent : saved
    function start() {
      void run(role, async () => {
        const api = bridge.api()
        try {
          const res = memory ? unwrap(await api.maintainNow()) : unwrap(await api.studyNow({}))
          setReplies(prev => ({ ...prev, [role]: { at: Date.now(), ...res } }))
        } finally { await refresh() }
      })
    }
    function reset() {
      void run(`reset:${role}`, async () => {
        unwrap(await bridge.api().resetSession({ role }))
        setReplies(prev => { const next = { ...prev }; delete next[role]; return next })
        await refresh()
        notify(tf('newSessionDone', { role: title }))
      })
    }
    return <article className="dsh-mem-card">
      <div className="dsh-mem-row">
        <h3 className="dsh-mem-title">{t(memory ? 'memoryMaintainer' : 'supervisorMaintainer')}</h3>
        <button type="button" className="dsh-mem-session" disabled={!id}
          title={id ? `${t('sessionJump')} · ${id}` : t('sessionPending')} onClick={() => {
            if (!id) return
            try { if (openSession?.(id)) return } catch { /* The session is not in the host catalog. */ }
            void copyText(id, t('copySession'))
          }}>
          <span className="dsh-mem-dot" data-state={running ? 'running' : id ? 'ok' : 'idle'} />
          {id ? `#${shortSession(id, otherId)} ↗` : t(running ? 'sessionRunning' : 'sessionPending')}
        </button>
      </div>
      <span className="dsh-mem-muted">{t(memory ? 'memoryMaintainerHint' : 'supervisorMaintainerHint')}</span>
      <div className="dsh-mem-row">
        <button type="button" className="dsh-mem-pill"
          data-tone={memory && status.unreviewedCount ? 'warn' : undefined}
          title={t(memory ? 'metricUnreviewedHint' : 'metricPicksHint')}
          onClick={memory ? showUnread : () => openFile(QUESTIONS_PATH)}>
          {tf(memory ? 'pendingCount' : 'leadsCount', { n: memory ? status.unreviewedCount : status.pendingPicksCount })}
        </button>
        <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" title={path} onClick={() => openFile(path)}>
          {t(memory ? 'goBrief' : 'viewQuestions')} ↗
        </button>
      </div>
      <div className="dsh-mem-dirline" title={dir}>
        <span className="dsh-mem-mono">{relativeDir(dir, status.dir)}</span>
        <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" disabled={!dir} onClick={() => void copyText(dir)}>{t('copyDir')}</button>
      </div>
      <details className="dsh-mem-reply">
        <summary>{t('modelLabel')}<span className="dsh-mem-ellipsis">· {typeof choice === 'string' ? t(choice === 'default' ? 'modelDefault' : 'modelSession') : `${choice.provider} / ${choice.model}`}</span></summary>
        <WakeModelField label={title} t={t} bridge={bridge} catalog={catalog.data ?? null} value={choice}
          disabled={locked} onChange={v => void update({ [model]: v })} />
        <div className="dsh-mem-reply-body">{catalog.error || t('wakeModelsHint')}
          <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" onClick={catalog.reload}>{t('modelRefresh')}</button>
        </div>
      </details>
      <div className="dsh-mem-card-foot">
        <ConfirmButton label={t('newSession')} title={t('resetHint')} confirm={t('confirmSession')} disabled={locked} onConfirm={reset} />
        <button type="button" className="dsh-mem-btn dsh-mem-btn-primary" title={memory ? undefined : t('studyHint')} disabled={locked} onClick={start}>
          {t(running ? 'sessionRunning' : memory ? 'runNow' : 'studyNow')}
        </button>
      </div>
      {result && <ReplyBox key={result.at} info={result} t={t} tf={tf} />}
    </article>
  }
  return <>
    <div className="dsh-mem-duo">{card('memory')}{card('supervisor')}</div>
    <article className="dsh-mem-card">
      <div className="dsh-mem-row">
        <h3 className="dsh-mem-title">{t('schedule')}</h3>
        <span className="dsh-mem-faint">{t(saving ? 'saving' : 'saveHint')}</span>
      </div>
      <div className="dsh-mem-inline" style={{ gap: 20 }}>
        <Switch label={t('syncEnabled')} disabled={saving} checked={settings.enabled} onChange={enabled => void update({ enabled })} />
        <Switch label={t('autoMaintain')} disabled={saving || !settings.enabled} checked={settings.autoMaintain} onChange={autoMaintain => void update({ autoMaintain })} />
        <span title={t('injectModeHint')}>
          <Switch label={t('injectModeLabel')} disabled={saving || !settings.enabled}
            checked={settings.injectMode === 'index'}
            onChange={checked => void update({ injectMode: checked ? 'index' : 'off' })} />
        </span>
      </div>
      <span className="dsh-mem-muted">{t('autoMaintainHint')}</span>
      <div className="dsh-mem-grid dsh-mem-schedule-grid">
        <NumberField tf={tf} label={t('syncInterval')} value={settings.syncIntervalMinutes} min={1} max={1440}
          disabled={!settings.enabled} save={syncIntervalMinutes => update({ syncIntervalMinutes })} />
        <MaintainScheduleField page={page} disabled={!settings.enabled || !settings.autoMaintain} />
        <NumberField tf={tf} label={t('idleThreshold')} value={settings.idleThresholdMinutes} min={1} max={1440}
          hint={t('idleThresholdHint')} disabled={!settings.enabled} save={idleThresholdMinutes => update({ idleThresholdMinutes })} />
      </div>
    </article>
  </>
}

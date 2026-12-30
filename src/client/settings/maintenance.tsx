import { useState } from 'react'
import { QUESTIONS_PATH, type RunSummary } from '../../contracts/remote-schema.ts'
import { unwrap, type MaintainerRole } from '../api.ts'
import type { Translate, TranslateFormat } from '../locales.ts'
import { Switch } from '../switch.tsx'
import { ConfirmButton, NumberField, useRead, type PageProps } from './shared.tsx'
import { WakeModelField } from './model.tsx'
import { MEMORY_PATH } from './workbench.tsx'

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

export function Maintenance(page: PageProps & { openFile(path: string): void }) {
  const { t, tf, space, settings, openFile, update, notify, bridge, run, busy, refresh, copyText, openSession } = page
  const [topic, setTopic] = useState('')
  const [replies, setReplies] = useState<Partial<Record<MaintainerRole, RunSummary>>>({})
  const catalog = useRead(space.id, async () => unwrap(await bridge.api().modelCatalog()))
  const spaceId = space.id
  const saving = busy('settings')
  function card(role: MaintainerRole) {
    const memory = role === 'memory'
    const title = t(memory ? 'roleMemory' : 'roleSupervisor')
    const id = memory ? space.maintainerSessionId : space.supervisorMaintainerSessionId
    const dir = memory ? space.memoryMaintainerDir : space.supervisorMaintainerDir
    const model = memory ? 'memoryWakeModel' : 'supervisorWakeModel'
    const choice = space[model] ?? 'session'
    const running = busy(role) || (space.runningRoles?.includes(role) ?? space.maintainerRunning)
    const locked = running || space.maintainerRunning || busy('memory') || busy('supervisor') || busy('rollback') || busy(`reset:${role}`) || saving
    const saved = memory ? space.lastMemoryRun : space.lastSupervisorRun
    const recent = replies[role]
    const result = recent && (!saved || saved.at <= recent.at) ? recent : saved
    function start() {
      void run(role, async () => {
        const api = bridge.api()
        try {
          const res = memory ? unwrap(await api.maintainNow({ spaceId }))
            : unwrap(await api.studyNow({ spaceId, ...(topic.trim() && { topic: topic.trim() }) }))
          setReplies(prev => ({ ...prev, [role]: { at: Date.now(), ...res } }))
        } finally { await refresh() }
      })
    }
    function reset() {
      void run(`reset:${role}`, async () => {
        unwrap(await bridge.api().resetSession({ spaceId, role }))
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
          {running ? t('sessionRunning') : id ? `#${id.slice(0, 8)}` : t('sessionPending')}
        </button>
      </div>
      <span className="dsh-mem-muted">{t(memory ? 'memoryMaintainerHint' : 'supervisorMaintainerHint')} {!memory && t('studyHint')}</span>
      <div className="dsh-mem-dirline" title={dir}>
        <span className="dsh-mem-mono">{dir}</span>
        <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" disabled={!dir} onClick={() => void copyText(dir)}>{t('copyDir')}</button>
      </div>
      <details className="dsh-mem-reply">
        <summary>{t('modelLabel')}<span className="dsh-mem-ellipsis">· {typeof choice === 'string' ? t(choice === 'default' ? 'modelDefault' : 'modelSession') : `${choice.provider} / ${choice.model}`}</span></summary>
        <WakeModelField label={title} t={t} bridge={bridge} catalog={catalog.data ?? null} value={choice}
          disabled={locked} onChange={v => void update({ spaceId, [model]: v })} />
        <div className="dsh-mem-reply-body">{catalog.error || t('wakeModelsHint')}
          <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" onClick={catalog.reload}>{t('modelRefresh')}</button>
        </div>
      </details>
      {!memory && <input className="dsh-mem-input" placeholder={t('studyTopic')} aria-label={t('studyTopic')} value={topic} maxLength={500} onChange={e => setTopic(e.target.value)} />}
      <div className="dsh-mem-card-foot">
        <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" style={{ marginRight: 'auto' }}
          title={t(memory ? 'briefMemoryTag' : 'studyHint')} onClick={() => openFile(memory ? MEMORY_PATH : QUESTIONS_PATH)}>
          {t(memory ? 'goBrief' : 'viewQuestions')} ↗
        </button>
        <ConfirmButton label={t('newSession')} title={t('resetHint')} confirm={t('confirmSession')} disabled={locked} onConfirm={reset} />
        <button type="button" className="dsh-mem-btn dsh-mem-btn-primary" disabled={locked} onClick={start}>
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
      </div>
      <span className="dsh-mem-muted">{t('autoMaintainHint')}</span>
      <div className="dsh-mem-grid">
        <NumberField tf={tf} label={t('syncInterval')} value={settings.syncIntervalMinutes} min={1} max={1440}
          disabled={!settings.enabled} save={syncIntervalMinutes => update({ syncIntervalMinutes })} />
        <NumberField tf={tf} label={t('maintainInterval')} value={settings.maintainIntervalMinutes} min={5} max={10080}
          disabled={!settings.enabled || !settings.autoMaintain} presets={[360, 720, 1440]} save={maintainIntervalMinutes => update({ maintainIntervalMinutes })} />
        <NumberField tf={tf} label={t('idleThreshold')} value={settings.idleThresholdMinutes} min={1} max={1440}
          hint={t('idleThresholdHint')} disabled={!settings.enabled} save={idleThresholdMinutes => update({ idleThresholdMinutes })} />
      </div>
    </article>
  </>
}

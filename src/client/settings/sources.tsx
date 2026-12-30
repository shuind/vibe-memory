import { unwrap } from '../api.ts'
import { ConfirmButton, fmtBytes, fmtTime, type PageProps } from './shared.tsx'

export function Sources({ t, tf, bridge, space, settings, run, busy, notify, refresh }: PageProps) {
  const spaceId = space.id
  function sourceAction(name: string, enabled?: boolean) {
    void run(`source:${name}`, async () => {
      const api = bridge.api()
      const res = enabled === undefined ? unwrap(await api.removeSource({ spaceId, name }))
        : unwrap(await api.toggleSource({ spaceId, name, enabled }))
      await refresh()
      if (!res.ok) notify(t('sourceUnavailable'), 'error')
    })
  }
  function rollback(snapshotId: number) {
    void run('rollback', async () => {
      unwrap(await bridge.api().rollback({ spaceId, snapshotId }))
      await refresh()
      notify(tf('rolledBack', { id: snapshotId }))
    })
  }
  return <>
    <article className="dsh-mem-card">
      <h3 className="dsh-mem-title">{t('sourcesTitle')}</h3>
      <span className="dsh-mem-muted">{t('sourcesHint')}</span>
      <div className="dsh-mem-list">
        <div className="dsh-mem-item">
          <div className="dsh-mem-inline">
            <span className="dsh-mem-dot" data-state={settings.enabled ? 'ok' : 'idle'} />
            <strong>DSH</strong><span className="dsh-mem-pill">{t(settings.enabled ? 'nativeSource' : 'syncOff')}</span>
          </div>
          {space.nativeCount !== undefined && <span className="dsh-mem-muted">{tf('sessionsCount', { n: space.nativeCount })}</span>}
        </div>
        {!space.sources.length && <div className="dsh-mem-empty">{t('sourcesEmpty')}</div>}
        {space.sources.map(src => {
          const locked = busy(`source:${src.name}`) || busy('sync')
          const state = !src.enabled ? 'idle' : src.lastError ? 'error' : src.lastRunAt ? 'ok' : 'idle'
          return <div key={src.name} className="dsh-mem-item">
            <div className="dsh-mem-item-main">
              <div className="dsh-mem-inline">
                <span className="dsh-mem-dot" data-state={state} />
                <strong>{src.name}</strong><span className="dsh-mem-pill">{tf('sessionsCount', { n: src.sessionCount })}</span>
              </div>
              {src.description && <span className="dsh-mem-muted">{src.description}</span>}
              <span className="dsh-mem-mono">{src.scriptPath}</span>
              <span className="dsh-mem-faint">
                {src.lastRunAt ? tf('lastSync', { time: fmtTime(src.lastRunAt) }) : t('neverSynced')}
                {src.lastDurationMs !== undefined && ` · ${tf('sourceDuration', { n: src.lastDurationMs })}`}
              </span>
              {src.lastError && <details className="dsh-mem-reply" data-kind="error">
                <summary>{t('sourceFailure')}</summary><div className="dsh-mem-reply-body">{src.lastError}</div>
              </details>}
            </div>
            <div className="dsh-mem-inline">
              <button type="button" className="dsh-mem-btn" disabled={locked} onClick={() => sourceAction(src.name, !src.enabled)}>
                {t(src.enabled ? 'disable' : 'enable')}
              </button>
              <ConfirmButton label={t('remove')} confirm={t('confirmRemove')} disabled={locked} onConfirm={() => sourceAction(src.name)} />
            </div>
          </div>
        })}
      </div>
    </article>
    <article className="dsh-mem-card">
      <div className="dsh-mem-row">
        <h3 className="dsh-mem-title">{t('snapshotsTitle')}</h3>
        <span className="dsh-mem-faint">{t('snapshotScope')}</span>
      </div>
      <div className="dsh-mem-list dsh-mem-scroll">
        {!space.snapshots.length && <div className="dsh-mem-empty">{t('snapshotsEmpty')}</div>}
        {space.snapshots.map(snap => <div key={snap.id} className="dsh-mem-item">
          <details className="dsh-mem-item-main">
            <summary><span className="dsh-mem-pill">#{snap.id}</span> {snap.reason}
              <div className="dsh-mem-faint">{tf('filesCount', { n: snap.files.length })} · {fmtBytes(snap.compressedBytes)} · {fmtTime(snap.createdAt)}</div>
            </summary>
            <div className="dsh-mem-mono">{snap.files.map(file => <div key={file}>{file}</div>)}</div>
          </details>
          <ConfirmButton label={t('rollback')} confirm={t('confirmRollback')} onConfirm={() => rollback(snap.id)}
            disabled={space.maintainerRunning || busy('memory') || busy('supervisor') || busy('rollback')} />
        </div>)}
      </div>
    </article>
  </>
}

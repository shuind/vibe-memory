import { useState, useEffect } from 'react'
import type { WakeModel } from '../../contracts/remote-schema.ts'
import { errorText, unwrap, type MemoryRemoteBridge, type ModelCatalog, type ModelEfforts } from '../api.ts'
import type { Translate } from '../locales.ts'

function modelKey(value: WakeModel): string {
  return typeof value === 'string' ? value : JSON.stringify([value.provider, value.model])
}

export function WakeModelField({ label, t, bridge, catalog, value, disabled, onChange }: {
  label: string; t: Translate; bridge: MemoryRemoteBridge; catalog: ModelCatalog | null
  value: WakeModel; disabled: boolean; onChange: (value: WakeModel) => void
}) {
  const [efforts, setEfforts] = useState<ModelEfforts>([])
  const [error, setError] = useState('')
  const fixed = typeof value === 'object' ? value : undefined
  const provider = fixed?.provider
  const model = fixed?.model
  const listed = catalog?.providers.some(p => p.id === provider && p.models.some(m => m.id === model))
  const fallback = catalog?.defaultModel
  useEffect(() => {
    setEfforts([])
    setError('')
    if (!provider || !model || !listed) return
    let active = true
    void bridge.ready.then(() => bridge.api().modelEfforts({ provider, model })).then(unwrap)
      .then(levels => { if (active) setEfforts(levels) })
      .catch(err => { if (active) setError(errorText(err)) })
    return () => { active = false }
  }, [bridge, provider, model, listed, catalog])

  return (
    <div className="dsh-mem-field">
      <select className="dsh-mem-select" aria-label={label} disabled={disabled}
        value={modelKey(value)} onChange={e => {
          const key = e.target.value
          if (key === 'session' || key === 'default') return onChange(key)
          const [provider, model] = JSON.parse(key) as [string, string]
          onChange({ provider, model })
        }}>
        <option value="session">{t('modelSession')}</option>
        <option value="default">{t('modelDefault')}{fallback ? ` · ${fallback.provider} / ${fallback.model}` : ''}</option>
        {fixed && !listed && <option value={modelKey(fixed)} disabled>{provider} / {model}{catalog ? ` · ${t('modelUnavailable')}` : ''}</option>}
        {catalog?.providers.map(p => p.models.length > 0 && (
          <optgroup key={p.id} label={p.name}>
            {p.models.map(m => <option key={m.id} value={modelKey({ provider: p.id, model: m.id })}
              title={`${p.id} / ${m.id}`}>{p.name} / {m.name}</option>)}
          </optgroup>
        ))}
      </select>
      {fixed && (efforts.length > 0 || fixed.reasoningEffort) && (
        <label className="dsh-mem-field-label">{t('modelEffort')}
          <select className="dsh-mem-select" aria-label={`${label} · ${t('modelEffort')}`} disabled={disabled}
            value={fixed.reasoningEffort ?? ''} onChange={e => {
              const level = e.target.value
              onChange({ provider: fixed.provider, model: fixed.model, ...(level ? { reasoningEffort: level } : {}) })
            }}>
            <option value="">{t('modelEffortDefault')}</option>
            {fixed.reasoningEffort && !efforts.some(l => l.id === fixed.reasoningEffort) &&
              <option value={fixed.reasoningEffort} disabled>{fixed.reasoningEffort}</option>}
            {efforts.map(level => <option key={level.id} value={level.id}>{level.name}</option>)}
          </select>
        </label>
      )}
      {error && <span className="dsh-mem-error-text">{error}</span>}
    </div>
  )
}

import { useEffect, useState, type ReactNode } from 'react'
import { errorText, type MemorySettingsInjected, type MemoryStatus, type Overview, type UpdateSettingsInput } from '../api.ts'
import type { Translate, TranslateFormat } from '../locales.ts'

export interface PageProps extends MemorySettingsInjected {
  status: MemoryStatus
  settings: Overview['settings']
  t: Translate
  tf: TranslateFormat
  busy(key: string): boolean
  run(key: string, action: () => Promise<void>): Promise<void>
  refresh(): Promise<void>
  update(patch: UpdateSettingsInput): Promise<void>
  copyText(value: string, message?: string): Promise<void>
  notify(message: string, kind?: 'info' | 'error'): void
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

export function fmtTime(ms: number | null | undefined): string {
  if (!ms) return '-'
  return new Date(ms).toLocaleString()
}

export function ConfirmButton({ label, confirm, title, disabled, onConfirm }: {
  label: string; confirm: string; title?: string; disabled: boolean; onConfirm: () => void
}) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => setArmed(false), 4000)
    return () => clearTimeout(timer)
  }, [armed])
  return <button type="button" className="dsh-mem-btn dsh-mem-btn-danger" title={title} disabled={disabled}
    data-confirm={armed} onBlur={() => setArmed(false)} onClick={() => {
      if (armed) onConfirm()
      setArmed(!armed)
    }}>{armed ? confirm : label}</button>
}

export function NumberField({ label, value, min, max, hint, disabled, save, tf, presets }: {
  label: string; value: number; min: number; max: number; hint?: string; disabled: boolean
  save: (value: number) => Promise<void>; tf: TranslateFormat; presets?: readonly number[]
}) {
  const [draft, setDraft] = useState<string>()
  const n = draft === undefined ? value : Number(draft)
  const invalid = !Number.isInteger(n) || n < min || n > max
  function commit(next: number) {
    if (next !== value) void save(next)
    setDraft(undefined)
  }
  return <div className="dsh-mem-field" data-dim={disabled}>
    <span className="dsh-mem-field-label">{label}</span>
    <input className="dsh-mem-input" type="number" inputMode="numeric" step={1} min={min} max={max}
      aria-label={label} aria-invalid={invalid} disabled={disabled} value={draft ?? value}
      onChange={e => setDraft(e.target.value)} onBlur={() => { if (draft !== undefined && !invalid) commit(n) }}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setDraft(undefined) }} />
    {presets && <div className="dsh-mem-chips">{presets.map(minutes => <button key={minutes} type="button"
      className="dsh-mem-chip" aria-pressed={minutes === value} disabled={disabled}
      onMouseDown={e => e.preventDefault()} onClick={() => commit(minutes)}>{minutes / 60}h</button>)}</div>}
    {invalid ? <span className="dsh-mem-error-text" role="alert">{tf('rangeHint', { min, max })}</span>
      : hint && <span className="dsh-mem-faint">{hint}</span>}
  </div>
}

/** Key each request by its full selection. Never display a previous document while loading the next. */
export function useRead<T>(key: string, load: () => Promise<T>) {
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>()
  const [revision, retry] = useState(0)
  useEffect(() => {
    let active = true
    setResult(undefined)
    void Promise.resolve().then(load).then(data => { if (active) setResult({ key, data }) })
      .catch(err => { if (active) setResult({ key, error: errorText(err) }) })
    return () => { active = false }
  }, [key, revision])
  const current = result?.key === key ? result : undefined
  return { data: current?.data, error: current?.error, reload: () => retry(r => r + 1) }
}

export function ReadState({ error, reload, t, children }: { error: string | undefined; reload: () => void; t: Translate; children?: ReactNode }) {
  if (error) return <div role="alert" className="dsh-mem-inline dsh-mem-error-text">{error}
    <button type="button" className="dsh-mem-btn" onClick={reload}>{t('retry')}</button></div>
  return children ?? <div role="status" className="dsh-mem-empty">{t('loading')}</div>
}

import { useMemo, useState, type ReactNode } from 'react'
import { QUESTIONS_PATH, type MemoryDocument } from '../../contracts/remote-schema.ts'
import { estimateTokens } from '../../storage/tokens.ts'
import { unwrap, type BriefTarget } from '../api.ts'
import { ReadState, fmtBytes, useRead, type PageProps } from './shared.tsx'

export const MEMORY_PATH = 'memory/MEMORY.md'
const SUPERVISOR_PATH = 'supervisor/SUPERVISOR.md'

function workspaceLabel(raw: string): string {
  return raw.split(/[\\/]/).filter(Boolean).at(-1) || raw
}

/** Render structural blocks as text only. Markdown cannot load URLs or inject HTML. */
function Markdown({ content, questions }: { content: string; questions: boolean }) {
  const blocks = useMemo(() => {
    const out: ReactNode[] = []
    const lines = content.split(/\r?\n/)
    let start = 0
    function flush(end: number) {
      if (end > start) out.push(<div key={start}>{lines.slice(start, end).join('\n')}</div>)
    }
    if (lines[0]?.trim() === '---') {
      const end = lines.indexOf('---', 1)
      if (end > 0) {
        out.push(<pre key="yaml" className="dsh-mem-yaml">{lines.slice(0, end + 1).join('\n')}</pre>)
        start = end + 1
      }
    }
    for (let i = start; i < lines.length; i++) {
      const line = lines[i]!
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
      const heading = /^(#{1,6})\s+(.+)$/.exec(line)
      if (!heading && !fence) continue
      flush(i)
      if (fence) {
        const begin = i
        while (++i < lines.length && !lines[i]!.trim().startsWith(fence)) { /* verbatim */ }
        out.push(<pre key={begin}><code>{lines.slice(begin, i + 1).join('\n')}</code></pre>)
      } else if (heading) {
        const level = heading[1]!.length
        out.push(<div key={i} role="heading" aria-level={level} data-question={questions && level === 2}>{heading[2]}</div>)
      }
      start = i + 1
    }
    flush(lines.length)
    return out
  }, [content, questions])
  return <div className="dsh-mem-md">{blocks}</div>
}

interface WorkbenchProps extends PageProps {
  file: string
  select(path: string): void
  setDirty(next: boolean): void
  leave(action: () => void): void
}

export function Workbench(page: WorkbenchProps) {
  const { status, t, bridge, file, select, leave } = page
  const [revision, bump] = useState(0)
  const runs = `${status.lastMemoryRun?.at}:${status.lastSupervisorRun?.at}`
  const tree = useRead(runs, async () => unwrap(await bridge.api().listDocuments()).items)
  // Refresh automatically after a maintenance run, but never remount an editable draft.
  const readOnly = file !== MEMORY_PATH && file !== SUPERVISOR_PATH
  const items = tree.data ?? []
  const activeDoc = items.find(d => d.path === file)
  const refresh = () => leave(() => { tree.reload(); bump(n => n + 1); void page.refresh() })
  function entry(path: string, detail?: MemoryDocument, usage?: number) {
    const label = path === QUESTIONS_PATH ? 'QUESTIONS.md' : path.slice(path.indexOf('/') + 1)
    const stem = label.split('/').at(-1)?.replace(/\.[^.]+$/, '').toLowerCase() ?? ''
    const names = detail?.workspaces.length
      ? [...new Set(detail.workspaces.map(workspaceLabel))].filter(name => name.toLowerCase() !== stem)
      : []
    return <button key={path} type="button" className="dsh-mem-entry" aria-pressed={file === path}
      title={detail ? `${path} · ${fmtBytes(detail.sizeBytes)}` : path} onClick={() => { if (path !== file) leave(() => select(path)) }}>
      <span>{label}</span>
      {usage !== undefined && <small>{usage} / {status.memoryTokenLimit}</small>}
      {names.length > 0 && <small className="dsh-mem-ellipsis" title={detail!.workspaces.join('\n')}>{names.join(' · ')}</small>}
    </button>
  }
  return <div className="dsh-mem-card">
    <div className="dsh-mem-split">
      <nav className="dsh-mem-tree" aria-label={t('workSections')}>
        <div className="dsh-mem-tree-head">
          <strong>{t('briefTitle')}</strong>
          <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" onClick={refresh}>{t('refresh')}</button>
        </div>
        {entry(MEMORY_PATH, undefined, status.memoryTokens)}
        {entry(SUPERVISOR_PATH, undefined, status.supervisorTokens)}
        <strong>{t('candidates')}</strong>
        {entry(QUESTIONS_PATH, items.find(d => d.scope === 'questions'))}
        <strong>{t('notes')}</strong>
        <ReadState {...tree} t={t}>{tree.data && <>
          {(['memory', 'supervisor', 'archive'] as const).map(scope => {
            const docs = items.filter(d => d.scope === scope)
            return <details key={scope} open>
              <summary>{scope}/ · {docs.length}</summary>
              {docs.map(d => entry(d.path, d))}
              {!docs.length && <span className="dsh-mem-faint">{t('noNotes')}</span>}
            </details>
          })}
        </>}</ReadState>
      </nav>
      <DocumentView key={`${file}:${revision}:${readOnly ? runs : ''}`} {...page} docMeta={activeDoc} />
    </div>
  </div>
}

function LimitInput({ value, disabled, label, hint, save }: {
  value: number; disabled: boolean; label: string; hint: string; save: (next: number) => Promise<void>
}) {
  const [draft, setDraft] = useState<string>()
  const n = draft === undefined ? value : Number(draft)
  const invalid = !Number.isInteger(n) || n < 100 || n > 16000
  function commit() {
    if (draft !== undefined && !invalid && n !== value) void save(n)
    if (!invalid) setDraft(undefined)
  }
  return <input className="dsh-mem-limit-input" type="number" inputMode="numeric" step={1} min={100} max={16000}
    aria-label={label} title={hint} aria-invalid={invalid} disabled={disabled} value={draft ?? value}
    onChange={e => setDraft(e.target.value)} onBlur={commit}
    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setDraft(undefined) }} />
}

function DocumentView({ status, file, t, tf, bridge, busy, setDirty, notify, run, refresh, update, copyText, docMeta }: WorkbenchProps & { docMeta?: MemoryDocument | undefined }) {
  const target: BriefTarget | undefined = file === MEMORY_PATH ? 'memory' : file === SUPERVISOR_PATH ? 'supervisor' : undefined
  const doc = useRead(file, async () => target
    ? unwrap(await bridge.api().readBrief({ target })).content
    : unwrap(await bridge.api().readDocument({ path: file })).content)
  const [preview, setPreview] = useState(!target)
  const [saved, setSaved] = useState<string>()
  const [draft, setDraft] = useState<string>()
  const original = saved ?? doc.data ?? ''
  const content = draft ?? original
  const dirty = content !== original
  const tokens = useMemo(() => target ? estimateTokens(content) : 0, [target, content])
  const ratio = tokens / status.memoryTokenLimit
  const saving = busy('saveBrief')
  function edit(value: string) {
    setDraft(value)
    setDirty(value !== original)
  }
  function save() {
    if (!target || !dirty || ratio > 1) return
    void run('saveBrief', async () => {
      const res = unwrap(await bridge.api().saveBrief({ target, content, expectedContent: original }))
      setSaved(content)
      setDirty(false)
      notify(tf('briefSaved', { tokens: res.tokens, limit: res.limit }))
      await refresh()
    })
  }
  return <article className="dsh-mem-document">
    <div className="dsh-mem-row">
      <code className="dsh-mem-mono">{file}</code>
      {target ? <div className="dsh-mem-seg">
        <button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>{t('editFile')}</button>
        <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>{t('preview')}</button>
      </div> : <span className="dsh-mem-pill">{t('readOnly')}</span>}
    </div>
    {docMeta && docMeta.workspaces.length > 0 && (
      <div className="dsh-mem-workspaces" aria-label={t('boundWorkspaces')}>
        <span className="dsh-mem-faint">{t('boundWorkspaces')}</span>
        {docMeta.workspaces.map(w => (
          <button key={w} type="button" className="dsh-mem-pill dsh-mem-ellipsis" title={w}
            onClick={() => void copyText(w)}>{w}</button>
        ))}
      </div>
    )}
    <ReadState {...doc} t={t}>{doc.data !== undefined ? <>
      {target && <div className="dsh-mem-meter" data-tone={ratio > 1 ? 'over' : ratio >= 0.85 ? 'warn' : 'ok'}>
        <div className="dsh-mem-bar"><span style={{ width: `${Math.min(100, ratio * 100)}%` }} /></div>
        <span className="dsh-mem-meter-text">
          {tokens} /
          <LimitInput value={status.memoryTokenLimit} disabled={saving} label={t('tokenLimit')} hint={t('tokenLimitHint')}
            save={memoryTokenLimit => update({ memoryTokenLimit })} />
          tokens
        </span>
      </div>}
      {preview ? content ? <Markdown content={content} questions={file === QUESTIONS_PATH} />
        : <div className="dsh-mem-empty">{t(file === QUESTIONS_PATH ? 'emptyQuestions' : 'briefPlaceholder')}</div>
        : <textarea className="dsh-mem-textarea" spellCheck={false} aria-label={file} placeholder={t('briefPlaceholder')}
            disabled={saving} value={content} onChange={e => edit(e.target.value)} />}
      {target && <div className="dsh-mem-card-foot">
        {ratio > 1 ? <span className="dsh-mem-error-text">{t('briefOver')}</span>
          : dirty && <span className="dsh-mem-muted">{t('unsaved')}</span>}
        <button type="button" className="dsh-mem-btn" disabled={!dirty || saving} onClick={() => edit(original)}>{t('revert')}</button>
        <button type="button" className="dsh-mem-btn dsh-mem-btn-primary"
          disabled={!dirty || saving || busy('settings') || status.maintainerRunning || busy('memory') || busy('supervisor') || busy('rollback') || ratio > 1}
          onClick={save}>{t(saving ? 'saving' : 'saveBrief')}</button>
      </div>}
    </> : null}</ReadState>
  </article>
}

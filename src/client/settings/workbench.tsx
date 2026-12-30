import { useMemo, useState, type ReactNode } from 'react'
import { QUESTIONS_PATH, type MemoryDocument } from '../../contracts/remote-schema.ts'
import { estimateTokens } from '../../storage/tokens.ts'
import { unwrap, type BriefTarget } from '../api.ts'
import { NumberField, ReadState, fmtBytes, useRead, type PageProps } from './shared.tsx'

export const MEMORY_PATH = 'memory/MEMORY.md'
const SUPERVISOR_PATH = 'supervisor/SUPERVISOR.md'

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
  const { space, t, tf, bridge, file, select, leave, update } = page
  const spaceId = space.id
  const [revision, bump] = useState(0)
  const runs = `${space.lastMemoryRun?.at}:${space.lastSupervisorRun?.at}`
  const tree = useRead(`${spaceId}:${runs}`, async () => unwrap(await bridge.api().listDocuments({ spaceId })).items)
  // Refresh automatically after a maintenance run, but never remount an editable draft.
  const readOnly = file !== MEMORY_PATH && file !== SUPERVISOR_PATH
  const items = tree.data ?? []
  const refresh = () => leave(() => { tree.reload(); bump(n => n + 1); void page.refresh() })
  function entry(path: string, detail?: MemoryDocument, usage?: number) {
    return <button key={path} type="button" className="dsh-mem-entry" aria-pressed={file === path}
      title={detail ? `${path} · ${fmtBytes(detail.sizeBytes)}` : path} onClick={() => { if (path !== file) leave(() => select(path)) }}>
      <span>{path === QUESTIONS_PATH ? 'QUESTIONS.md' : path.slice(path.indexOf('/') + 1)}</span>
      {usage !== undefined && <small>{usage} / {space.memoryTokenLimit}</small>}
      {detail?.workspaces.map(w => <small className="dsh-mem-ellipsis" key={w} title={w}>{w}</small>)}
    </button>
  }
  return <div className="dsh-mem-card">
    <div className="dsh-mem-row">
      <h3 className="dsh-mem-title">{t('workSections')}</h3>
      <button type="button" className="dsh-mem-btn" onClick={refresh}>{t('refresh')}</button>
    </div>
    <div className="dsh-mem-split">
      <nav className="dsh-mem-tree" aria-label={t('workSections')}>
        <strong>{t('briefTitle')}</strong>
        {entry(MEMORY_PATH, undefined, space.memoryTokens)}
        {entry(SUPERVISOR_PATH, undefined, space.supervisorTokens)}
        <NumberField label={t('tokenLimit')} hint={t('tokenLimitHint')} min={100} max={16000} value={space.memoryTokenLimit} tf={tf}
          disabled={page.busy('saveBrief')} save={memoryTokenLimit => update({ memoryTokenLimit, spaceId })} />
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
      <DocumentView key={`${file}:${revision}:${readOnly ? runs : ''}`} {...page} />
    </div>
  </div>
}

function DocumentView({ space, file, t, tf, bridge, busy, setDirty, notify, run, refresh }: WorkbenchProps) {
  const spaceId = space.id
  const target: BriefTarget | undefined = file === MEMORY_PATH ? 'memory' : file === SUPERVISOR_PATH ? 'supervisor' : undefined
  const doc = useRead(file, async () => target
    ? unwrap(await bridge.api().readBrief({ spaceId, target })).content
    : unwrap(await bridge.api().readDocument({ spaceId, path: file })).content)
  const [preview, setPreview] = useState(!target)
  const [saved, setSaved] = useState<string>()
  const [draft, setDraft] = useState<string>()
  const original = saved ?? doc.data ?? ''
  const content = draft ?? original
  const dirty = content !== original
  const tokens = useMemo(() => target ? estimateTokens(content) : 0, [target, content])
  const ratio = tokens / space.memoryTokenLimit
  const saving = busy('saveBrief')
  function edit(value: string) {
    setDraft(value)
    setDirty(value !== original)
  }
  function save() {
    if (!target || !dirty || ratio > 1) return
    void run('saveBrief', async () => {
      const res = unwrap(await bridge.api().saveBrief({ spaceId, target, content, expectedContent: original }))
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
    <ReadState {...doc} t={t}>{doc.data !== undefined ? <>
      {target && <div className="dsh-mem-meter" data-tone={ratio > 1 ? 'over' : ratio >= 0.85 ? 'warn' : 'ok'}>
        <div className="dsh-mem-bar"><span style={{ width: `${Math.min(100, ratio * 100)}%` }} /></div>
        <span className="dsh-mem-meter-text">{tokens} / {space.memoryTokenLimit} tokens</span>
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
          disabled={!dirty || saving || busy('settings') || space.maintainerRunning || busy('memory') || busy('supervisor') || busy('rollback') || ratio > 1}
          onClick={save}>{t(saving ? 'saving' : 'saveBrief')}</button>
      </div>}
    </> : null}</ReadState>
  </article>
}

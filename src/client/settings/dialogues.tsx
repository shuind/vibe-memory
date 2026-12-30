import { useLayoutEffect, useRef, useState } from 'react'
import type { DialogueHit, ReadDialogueOutput } from '../../contracts/remote-schema.ts'
import { unwrap } from '../api.ts'
import { fmtBytes, fmtTime, ReadState, useRead, type PageProps } from './shared.tsx'

const PAGE = 30
const TURNS = 20
interface Location { sourceKey: string; offset: number; target?: number }
function location(sourceKey: string, target?: number): Location {
  return target === undefined || target < 0 ? { sourceKey, offset: 0 }
    : { sourceKey, offset: Math.floor(target / TURNS) * TURNS, target }
}

function highlight(text: string, query: string) {
  if (!query) return text
  const terms = query.split(/\s+/).filter(Boolean).slice(0, 12)
  if (!terms.length) return text
  const pattern = new RegExp(terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu')
  let start = 0
  const parts = []
  for (const match of text.matchAll(pattern)) {
    parts.push(<span key={match.index}>{text.slice(start, match.index)}<mark>{match[0]}</mark></span>)
    start = match.index + match[0].length
    if (parts.length === 100) break
  }
  return parts.length ? <>{parts}{text.slice(start)}</> : text
}

function Export({ page, sourceKey }: { page: PageProps; sourceKey: string }) {
  const { space, t, tf, bridge, run, busy, copyText } = page
  const key = `export:${sourceKey}`
  function copy(path: boolean) {
    void run(key, async () => {
      const res = unwrap(await bridge.api().exportDialogue({ spaceId: space.id, sourceKey }))
      await copyText(path ? res.filePath : res.text, path ? t('copied') : tf('copiedText', { n: res.turnCount }))
    })
  }
  return <div className="dsh-mem-inline">
    <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" disabled={busy(key)} onClick={() => copy(false)}>{t('copyDialogue')}</button>
    <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" disabled={busy(key)} onClick={() => copy(true)}>{t('exportPath')}</button>
  </div>
}

function Hit({ item, query, page, select, compact, active }: {
  item: DialogueHit; query: string; page: PageProps; select(): void; compact: boolean; active: boolean
}) {
  const cwd = item.cwd?.split(/[\\/]/).filter(Boolean).slice(-2).join('/')
  const model = item.lastModel
  return <div className="dsh-mem-item">
    <button type="button" className="dsh-mem-entry dsh-mem-hit" aria-pressed={active} onClick={select}>
      <strong title={item.title || item.sessionId}>{highlight(item.title || item.sessionId, query)}</strong>
      <span className="dsh-mem-inline">
        <span className="dsh-mem-pill" data-tone="mono">{item.harness}</span>
        {model && <span className="dsh-mem-pill" title={model.provider}>{model.model}</span>}
        <span className="dsh-mem-pill" data-tone={item.reviewedTurns < item.turnCount ? 'warn' : undefined}>
          {page.tf('reviewed', { m: item.reviewedTurns, n: item.turnCount })}
        </span>
      </span>
      <span className="dsh-mem-faint" title={item.cwd}>{cwd && `${cwd} · `}{fmtTime(item.updatedAt)} · zstd {fmtBytes(item.compressedBytes)}</span>
      {query && item.snippet && item.snippet !== item.title && <span className="dsh-mem-snippet">{highlight(item.snippet, query)}</span>}
    </button>
    {!compact && <Export page={page} sourceKey={item.sourceKey} />}
  </div>
}

export function Dialogues(page: PageProps & { revision: number }) {
  const { t, tf, space, bridge } = page
  const [input, setInput] = useState('')
  const [filters, setFilters] = useState({ harness: '', model: '', query: '', unreviewedOnly: false })
  const [offset, setOffset] = useState(0)
  const [history, setHistory] = useState<Location[]>([])
  const current = history.at(-1)
  const { query, harness, model, unreviewedOnly } = filters
  const result = useRead(JSON.stringify([space.id, filters, offset, page.revision, space.lastMemoryRun?.at]), async () =>
    unwrap(await bridge.api().listDialogues({ spaceId: space.id, offset, limit: PAGE, unreviewedOnly,
      ...(query && { query }), ...(model && { model }), ...(harness && { harness }),
    })))
  const data = result.data
  const { models, harnesses } = data?.facets ?? { models: [], harnesses: [] }
  function change(patch: Partial<typeof filters>) {
    setFilters({ ...filters, ...patch })
    setOffset(0)
    setHistory([])
  }
  function turnPage(next: number) { setOffset(next); setHistory([]) }
  function search() {
    if (!offset && query === input.trim()) result.reload()
    change({ query: input.trim() })
  }
  return <article className="dsh-mem-card">
    <div className="dsh-mem-inline">
      <input type="search" className="dsh-mem-input" style={{ flex: '1 1 160px' }} value={input} maxLength={1024} placeholder={t('searchPlaceholder')}
        aria-label={t('searchPlaceholder')} onChange={e => setInput(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); search() } }} />
      <button type="button" className="dsh-mem-btn dsh-mem-btn-primary" onClick={search}>{t('searchBtn')}</button>
      <select className="dsh-mem-select" aria-label={t('modelFilter')} value={model} onChange={e => change({ model: e.target.value })}>
        <option value="">{t('allModels')}</option>
        {model && !models.includes(model) && <option>{model}</option>}
        {models.map(m => <option key={m}>{m}</option>)}
      </select>
      <div className="dsh-mem-seg" role="group" aria-label={t('readingState')}>
        {[false, true].map(v => <button key={String(v)} type="button" aria-pressed={v === unreviewedOnly}
          onClick={() => change({ unreviewedOnly: v })}>{t(v ? 'onlyUnread' : 'all')}</button>)}
      </div>
    </div>
    <div className="dsh-mem-chips" role="group" aria-label={t('allHarnesses')}>
      {['', ...harnesses].map(h => <button key={h} type="button" className="dsh-mem-chip" aria-pressed={h === harness}
        onClick={() => change({ harness: h })}>{h || t('allHarnesses')}</button>)}
    </div>
    <div className={current ? 'dsh-mem-split dsh-mem-reading' : undefined}>
      <div className="dsh-mem-results">
        <ReadState {...result} t={t}>{data && <>
          <div className="dsh-mem-list" key={offset}>
            {!data.items.length && <div className="dsh-mem-empty">{t('dialoguesEmpty')}</div>}
            {data.items.map(item => <Hit key={item.sourceKey} page={page} item={item} query={query} compact={!!current}
              active={current?.sourceKey === item.sourceKey} select={() => setHistory([location(item.sourceKey, item.matchedTurn)])} />)}
          </div>
          {(offset > 0 || data.hasMore) && <div className="dsh-mem-row">
            <button type="button" className="dsh-mem-btn" disabled={!offset} onClick={() => turnPage(offset - PAGE)}>{t('pagePrev')}</button>
            <span className="dsh-mem-faint">{tf('pageNumber', { n: 1 + offset / PAGE })}</span>
            <button type="button" className="dsh-mem-btn" disabled={!data.hasMore} onClick={() => turnPage(offset + PAGE)}>{t('pageNext')}</button>
          </div>}
        </>}</ReadState>
      </div>
      {current && <Reader page={page} current={current} query={history.length === 1 ? query : ''}
        close={() => setHistory([])} back={history.length > 1 ? () => setHistory(history.slice(0, -1)) : undefined}
        turnPage={offset => setHistory([...history.slice(0, -1), { sourceKey: current.sourceKey, offset }])}
        jump={loc => setHistory([...history.slice(-30), loc])} />}
    </div>
  </article>
}

interface ReaderProps {
  page: PageProps; current: Location; query: string; close(): void; back: (() => void) | undefined
  turnPage(offset: number): void; jump(loc: Location): void
}
function Reader({ page, current, query, close, back, turnPage, jump }: ReaderProps) {
  const { bridge, t, tf, space } = page
  const { sourceKey, offset, target } = current
  const result = useRead(JSON.stringify([sourceKey, offset]), async () =>
    unwrap(await bridge.api().readDialogue({ spaceId: space.id, sourceKey, offset, limit: TURNS })))
  const data = result.data
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = body.current
    if (!el) return
    el.scrollTop = el.querySelector<HTMLElement>('[data-target=true]')?.offsetTop ?? 0
  }, [data, target])
  return <section className="dsh-mem-document">
    <div className="dsh-mem-row">
      {back && <button type="button" className="dsh-mem-btn" onClick={back}>← {t('back')}</button>}
      <button type="button" className="dsh-mem-btn" onClick={close}>{t('closeReader')}</button>
      <Export page={page} sourceKey={sourceKey} />
    </div>
    <ReadState {...result} t={t}>{data && <>
      <div className="dsh-mem-stack"><strong>{data.dialogue.title || data.dialogue.sessionId}</strong>
        <span className="dsh-mem-mono">{data.dialogue.harness} · {data.dialogue.cwd}</span>
      </div>
      {!!data.related.length && <div className="dsh-mem-chips dsh-mem-related">
        <span className="dsh-mem-muted">{t('related')}</span>
        {data.related.map((link, i) => <button type="button" className="dsh-mem-chip dsh-mem-ellipsis" key={i} title={link.title || link.sourceKey}
          onClick={() => jump(location(link.sourceKey, link.direction === 'incoming' ? link.fromTurn : link.toTurn))}>
          {link.direction === 'incoming' ? '←' : '→'} {t(link.kind)} · {link.title || link.sourceKey}
        </button>)}
      </div>}
      <div className="dsh-mem-turns" ref={body} key={`${sourceKey}:${offset}`}>
        {data.turns.map((turn, i) => <Turn key={i} turn={turn} number={data.offset + i + 1} page={page} query={query}
          quoteTitle={data.related.find(link => link.sourceKey === turn.quoted?.sourceKey)?.title}
          target={target === data.offset + i} jump={jump} />)}
      </div>
      <div className="dsh-mem-row">
        <button type="button" className="dsh-mem-btn" disabled={!offset} onClick={() => turnPage(Math.max(0, offset - TURNS))}>{t('pagePrev')}</button>
        <span className="dsh-mem-faint">{tf('turnRange', { a: data.turns.length ? data.offset + 1 : 0, b: data.offset + data.turns.length, n: data.dialogue.turnCount })}</span>
        <button type="button" className="dsh-mem-btn" disabled={!data.hasMore} onClick={() => turnPage(offset + data.turns.length)}>{t('pageNext')}</button>
      </div>
    </>}</ReadState>
  </section>
}

function Turn({ turn, number, page, query, target, jump, quoteTitle }: Pick<ReaderProps, 'page' | 'query' | 'jump'> & {
  turn: ReadDialogueOutput['turns'][number]; number: number; target: boolean; quoteTitle: string | undefined
}) {
  const { t, tf } = page
  const { role, model, quoted, adoption, origin, text } = turn
  const key = quoted?.sourceKey
  const label = role === 'supervisor' ? 'delegated' : role === 'user' ? 'userTurn' : 'assistantTurn'
  const source = quoteTitle || key || quoted?.external
  const suffix = quoted?.turn !== undefined ? ` #${quoted.turn + 1}` : ''
  const quoteLabel = source ? tf('quoteFrom', { source }) + suffix : t('pasted')
  function content() {
    if (!quoted || quoted.chars < 350) return highlight(text, query)
    const lines = text.split(/\r?\n/)
    const range = quoted.lineRange ?? (quoted.ratio === 1 ? [0, lines.length - 1] as const : undefined)
    if (!range || range[0] < 0 || range[1] >= lines.length || range[1] < range[0]) return highlight(text, query)
    const [start, end] = range
    return <>{highlight(lines.slice(0, start).join('\n'), query)}
      <details><summary>{t('pasted')} · {quoted.chars}</summary>{highlight(lines.slice(start, end + 1).join('\n'), query)}</details>
      {highlight(lines.slice(end + 1).join('\n'), query)}</>
  }
  return <article className="dsh-mem-turn" data-role={role} data-target={target}>
    <div className="dsh-mem-inline">
      <strong>#{number} · {t(label)}</strong>
      {adoption && <span className="dsh-mem-pill">{t(adoption === 'tab' ? 'tabAdopted' : 'tabEdited')}</span>}
      {origin && origin !== 'manual' && <span className="dsh-mem-pill">{t(origin === 'automated' ? 'automatedTurn' : 'unknownOrigin')}</span>}
      {model && <span className="dsh-mem-pill" title={model.provider}>{model.model}</span>}
      {quoted && (key ? <button type="button" title={quoteLabel} className="dsh-mem-chip dsh-mem-ellipsis" onClick={() => jump(location(key, quoted.turn))}>{quoteLabel}</button>
        : <span className="dsh-mem-muted">{quoteLabel}</span>)}
      {turn.timestamp !== undefined && <time className="dsh-mem-faint">{fmtTime(turn.timestamp)}</time>}
    </div>
    <div className="dsh-mem-text">{content()}</div>
  </article>
}

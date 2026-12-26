import { useLayoutEffect, useRef, useState } from 'react'
import { draftStage, tabDraft, typing, type SupervisorChannel, type UseInput } from './supervisor-channel.ts'

interface Insertion { readonly start: number; readonly end: number; readonly draftRev: number }

interface OverlayProps extends SupervisorChannel {
  sessionId: string
  useInput: UseInput
  inputActions: {
    captureInsertion?(): Insertion
    insertText?(text: string, span: Insertion): boolean
    setDraft(text: string): void
  }
}

export function SupervisorOverlay(props: OverlayProps) {
  return <Composer key={props.sessionId} {...props} />
}

const menu = '[data-trigger-menu], [role="listbox"], [role="menu"]'

function Composer({ useSupervisor, useInput, inputActions, run }: OverlayProps) {
  const { view, pending } = useSupervisor(s => s)
  const hasDraft = useInput(typing)
  const stage = useInput(s => view?.enabled ? draftStage(s) : 'empty')
  const [tab] = useState(tabDraft)
  useLayoutEffect(() => tab.update(stage, run), [stage, run, tab])
  const queued = useInput(s => s.queue.length > 0)
  const anchor = useRef<HTMLSpanElement>(null)
  const [dismissed, dismiss] = useState<number>()
  const auto = !!view?.auto || pending === 'auto'
  const stamp = view?.updatedAt
  const text = view?.enabled && !auto && !hasDraft && !queued && stamp !== dismissed ? view.suggestion : ''

  useLayoutEffect(() => {
    if (hasDraft) {
      dismiss(stamp)
      if (auto) void run('auto', { auto: false })
    }
  }, [hasDraft, stamp, auto, run])

  useLayoutEffect(() => {
    const host = anchor.current
    const card = host?.closest<HTMLElement>('[data-composer-card]')
    const editor = card?.querySelector<HTMLElement>('[data-composer-input]')
    if (!host || !card || !editor || (!auto && !text)) return
    // Listen on this card, before Lexical handles Tab. Never intercept another composer or dialog.
    const takeOver = () => {
      dismiss(stamp)
      if (auto) void run('auto', { auto: false })
    }
    const key = (e: KeyboardEvent) => {
      if (!text || e.target !== editor || editor.ownerDocument.activeElement !== editor || e.defaultPrevented
        || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat
        || editor.hasAttribute('data-composer-composing') || editor.dataset.phase !== 'plain' || !editor.isContentEditable
        || editor.textContent || card.querySelector(menu) || !card.querySelector('[data-composer-placeholder]')) return
      if (e.key !== 'Tab' && e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      dismiss(stamp)
      if (e.key !== 'Tab' || stamp === undefined) return
      const span = inputActions.captureInsertion?.()
      if (!span || !inputActions.insertText?.(text, span)) {
        // A rejected insertion can mean the editor has changed. Never overwrite a newer draft.
        if (span && inputActions.captureInsertion?.().draftRev !== span.draftRev) return
        if (!editor.isContentEditable || editor.dataset.phase !== 'plain' || editor.textContent) return
        inputActions.setDraft(text)
      }
      tab.inserted(stamp, text)
    }
    card.addEventListener('keydown', key, true)
    editor.addEventListener('compositionstart', takeOver)
    editor.addEventListener('beforeinput', takeOver)
    const placeholder = card.querySelector<HTMLElement>('[data-composer-placeholder]')
    // The overlay is zero-height at the top of the card. Follow the real placeholder
    // rather than assuming fixed card padding or a particular accessory height.
    const ghost = host.firstElementChild as HTMLElement | null
    const place = () => {
      if (!ghost || !placeholder) return
      const origin = host!.getBoundingClientRect()
      const box = placeholder.getBoundingClientRect()
      ghost.style.top = `${box.top - origin.top}px`
      ghost.style.left = `${box.left - origin.left}px`
      ghost.style.width = `${box.width}px`
    }
    place()
    const resize = new ResizeObserver(place)
    resize.observe(card)
    if (placeholder) resize.observe(placeholder)
    return () => {
      resize.disconnect()
      card.removeEventListener('keydown', key, true)
      editor.removeEventListener('compositionstart', takeOver)
      editor.removeEventListener('beforeinput', takeOver)
    }
  }, [auto, inputActions, run, text, stamp, tab])

  return <span ref={anchor} aria-hidden="true" style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
    {text && <span className="dsh-mem-ghost"><span>{text}</span><kbd>Tab</kbd></span>}
    {text && <style>{styles}</style>}
  </span>
}

const styles = `
.dsh-mem-ghost { position: absolute; display: flex; align-items: center; gap: 8px; white-space: nowrap; user-select: none; color: var(--dsw-alias-label-caption); }
.dsh-mem-ghost > span { overflow: hidden; text-overflow: ellipsis; }
.dsh-mem-ghost kbd { font: inherit; font-size: 11px; line-height: 16px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 4px; padding: 0 4px; }
[data-composer-card]:has(.dsh-mem-ghost):not(:has(${menu})) [data-composer-placeholder] { visibility: hidden; }
[data-composer-card]:has(${menu}, [data-composer-composing], [data-composer-input][aria-disabled=true]) .dsh-mem-ghost,
[data-composer-card]:not(:has([data-composer-placeholder])) .dsh-mem-ghost { display: none; }
`

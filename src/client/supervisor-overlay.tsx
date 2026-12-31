import { useLayoutEffect, useRef, useState } from 'react'
import { draftStage, typing, type InsertionActions, type SupervisorChannel, type UseInput } from './supervisor-channel.ts'

interface OverlayProps extends SupervisorChannel {
  sessionId: string
  useInput: UseInput
  inputActions: InsertionActions
}

export function SupervisorOverlay(props: OverlayProps) {
  if (props.sessionId.startsWith('vibe-observer-')) return null
  return <Composer key={props.sessionId} {...props} />
}

const menu = '[data-trigger-menu], [role="listbox"], [role="menu"]'

function Composer({ useSupervisor, useInput, inputActions, mainDraft, stage, fill }: OverlayProps) {
  const { view, auto = view?.auto } = useSupervisor(s => s)
  const hasDraft = useInput(typing)
  const phase = useInput(draftStage)
  useLayoutEffect(() => stage(phase), [phase, stage])
  useLayoutEffect(() => mainDraft(hasDraft), [hasDraft, mainDraft])
  const queued = useInput(s => s.queue.length > 0)
  const anchor = useRef<HTMLSpanElement>(null)
  const [dismissed, dismiss] = useState<number>()
  const stamp = view?.updatedAt
  const text = view?.enabled && !auto && !hasDraft && !queued && stamp !== dismissed ? view.suggestion : ''

  useLayoutEffect(() => {
    if (hasDraft) dismiss(stamp)
  }, [hasDraft, stamp])

  useLayoutEffect(() => {
    const host = anchor.current
    const card = host?.closest<HTMLElement>('[data-composer-card]')
    const editor = card?.querySelector<HTMLElement>('[data-composer-input]')
    if (!editor) return
    // Yield on the first native event, before the editor's React projection catches up.
    // A cancelled composition or rejected edit may never change the projected draft.
    let frame = 0
    const reconcile = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (!editor.hasAttribute('data-composer-composing') && !editor.textContent && !hasDraft) mainDraft(false)
      })
    }
    const yieldToUser = () => {
      dismiss(stamp)
      mainDraft(true)
      reconcile()
    }
    editor.addEventListener('compositionstart', yieldToUser, true)
    editor.addEventListener('beforeinput', yieldToUser, true)
    editor.addEventListener('compositionend', reconcile)
    return () => {
      cancelAnimationFrame(frame)
      editor.removeEventListener('compositionstart', yieldToUser, true)
      editor.removeEventListener('beforeinput', yieldToUser, true)
      editor.removeEventListener('compositionend', reconcile)
    }
  }, [mainDraft, stamp, hasDraft])

  useLayoutEffect(() => {
    const host = anchor.current
    const card = host?.closest<HTMLElement>('[data-composer-card]')
    const editor = card?.querySelector<HTMLElement>('[data-composer-input]')
    if (!host || !card || !editor || !text) return
    // Only handle a visible ghost in this card. Never intercept Enter, host commands, or IME.
    const key = (e: KeyboardEvent) => {
      if (!text || e.target !== editor || editor.ownerDocument.activeElement !== editor || e.defaultPrevented
        || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat
        || editor.hasAttribute('data-composer-composing') || editor.dataset.phase !== 'plain' || !editor.isContentEditable
        || editor.textContent || card.querySelector(menu) || !card.querySelector('[data-composer-placeholder]')) return
      if (e.key !== 'Tab' && e.key !== 'Escape') return
      if (e.key === 'Tab' && (stamp === undefined || !fill(inputActions, stamp, text))) return
      e.preventDefault()
      e.stopPropagation()
      dismiss(stamp)
    }
    card.addEventListener('keydown', key, true)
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
    const resize = ghost && new ResizeObserver(place)
    if (resize && placeholder) {
      place()
      resize.observe(card)
      resize.observe(placeholder)
    }
    return () => {
      resize?.disconnect()
      card.removeEventListener('keydown', key, true)
    }
  }, [inputActions, fill, text, stamp])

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

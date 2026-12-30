import type { SupervisorInput, SupervisorView } from '../contracts/remote-schema.ts'

type Action = SupervisorInput['action']
type Fields = Omit<SupervisorInput, 'action' | 'sessionId'>
interface State {
  view?: SupervisorView
  failure?: string
  pending?: Action
  sending?: string
  auto?: boolean
  web?: boolean
}
const empty: State = {}

/** One session stream for the resident composer, header, and optional right sidebar. */
export function supervisorChannels(supervise: (input: SupervisorInput) => Promise<SupervisorView>) {
  function channel(sessionId: string) {
    const listeners = new Set<() => void>()
    const requests = new Map<number, SupervisorInput>()
    const tab = tabDraft()
    let state = empty
    let view: SupervisorView | undefined
    let failure: string | undefined
    let drafting: boolean | undefined
    let serial = 0
    let applied = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    function publish() {
      const next: State = {}
      if (view) next.view = view
      if (failure) next.failure = failure
      for (const [id, input] of requests) {
        if (id <= applied || input.action === 'read' || input.action === 'draft') continue
        next.pending = input.action
        if (input.action === 'auto' && input.auto !== undefined) next.auto = input.auto
        if (input.action === 'web' && input.web !== undefined) next.web = input.web
        if (input.action === 'ask' && input.text) {
          next.sending = next.sending ? `${next.sending}\n${input.text}` : input.text
        }
      }
      state = next
      for (const listener of listeners) listener()
    }

    function visibilityChanged() {
      clearTimeout(timer)
      if (document.hidden) {
        for (const [id, input] of requests) if (input.action === 'read') requests.delete(id)
      } else void run('read')
    }

    async function run(action: Action, fields: Fields = {}) {
      // Receipts report an ordinary submission, not edits. Never wait for a poll or a private reply.
      if (action === 'tab') {
        try { await supervise({ sessionId, action, ...fields }) }
        catch (error) { failure = String(error); publish() }
        return
      }
      if (action === 'read' && (document.hidden || requests.size)) return
      clearTimeout(timer)
      // Human commands and draft transitions go out immediately, even during another command.
      // Include an already-open draft before the host can resume or arm automatic delivery.
      const sync = !view || action === 'start' || action === 'auto' || action === 'resume'
      const input = { sessionId, action, ...(sync && drafting !== undefined ? { drafting } : {}), ...fields }
      const id = ++serial
      requests.set(id, input)
      if (action !== 'read' && action !== 'draft') {
        failure = undefined
        publish()
      }
      try {
        const result = await supervise(input)
        // An older acknowledgement must not undo a newer toggle, stop, or clear.
        if (id > applied && requests.has(id)) {
          applied = id
          view = result
          if (action === 'read') failure = undefined
          if (!view.enabled || action === 'clear') tab.update('empty', run)
        }
        return result
      } catch (error) {
        if (requests.has(id) && id > applied) failure = String(error)
      } finally {
        if (requests.delete(id)) {
          publish()
          if (!requests.size && listeners.size && !document.hidden) {
            const delay = view?.busy || view?.auto || view?.replying ? 900 : view?.enabled ? 2500 : 5000
            timer = setTimeout(() => void run('read'), delay)
          }
        }
      }
    }

    function mainDraft(value: boolean) {
      if (drafting === value) return
      drafting = value
      // No draft contents leave the editor. The first read carries its initial presence.
      if (serial && (view?.enabled !== false || state.pending === 'start')) void run('draft', { drafting })
    }

    return {
      getSnapshot: () => state, run, mainDraft,
      stage: (stage: ReturnType<typeof draftStage>) => tab.update(stage, run),
      fill(actions: InsertionActions, suggestionAt: number, text: string) {
        // Never replace selected text, chips or a newer draft. rc.1 checks the editor revision.
        const span = actions.captureInsertion()
        if (!actions.insertText(text, { ...span, start: span.end })) return false
        tab.inserted(suggestionAt, text)
        mainDraft(true)
        return true
      },
      subscribe(listener: () => void) {
        listeners.add(listener)
        if (listeners.size === 1) {
          document.addEventListener('visibilitychange', visibilityChanged)
          // Let the composer supply its initial state even when the header subscribes first.
          queueMicrotask(() => { if (listeners.size && !serial) void run('read') })
        }
        return () => {
          listeners.delete(listener)
          if (listeners.size) return
          document.removeEventListener('visibilitychange', visibilityChanged)
          requests.clear()
          clearTimeout(timer)
          mounted.delete(sessionId)
        }
      },
    }
  }
  const mounted = new Map<string, ReturnType<typeof channel>>()
  return (sessionId: string) => {
    let initialDraft: boolean | undefined
    return {
      hooks: { supervisor: {
        getSnapshot: () => mounted.get(sessionId)?.getSnapshot() ?? empty,
        subscribe(listener: () => void) {
          if (!mounted.has(sessionId)) mounted.set(sessionId, channel(sessionId))
          const stream = mounted.get(sessionId)!
          if (initialDraft !== undefined) stream.mainDraft(initialDraft)
          return stream.subscribe(listener)
        },
      } },
      run: (action: Action, fields?: Fields) => mounted.get(sessionId)?.run(action, fields),
      mainDraft(value: boolean) {
        initialDraft = value
        mounted.get(sessionId)?.mainDraft(value)
      },
      stage: (stage: ReturnType<typeof draftStage>) => mounted.get(sessionId)?.stage(stage),
      fill: (actions: InsertionActions, at: number, text: string) => mounted.get(sessionId)?.fill(actions, at, text) ?? false,
    }
  }
}

interface Insertion { readonly start: number; readonly end: number; readonly draftRev: number }
export interface InsertionActions {
  captureInsertion(): Insertion
  insertText(text: string, span: Insertion): boolean
}
type Channel = ReturnType<ReturnType<typeof supervisorChannels>>
export interface SupervisorChannel extends Omit<Channel, 'hooks'> {
  useSupervisor<T>(selector: (state: State) => T): T
}
export interface ComposerState { draft: string; phase: string; attachmentIds: readonly unknown[]; queue: readonly unknown[] }
export type UseInput = <T>(selector: (s: ComposerState) => T) => T
export const typing = (s: ComposerState) => s.draft !== '' || !!s.attachmentIds?.length || s.phase !== 'plain'

// Track the draft locally. Only an ordinary send carries a receipt, never an edit or undo.
export const draftStage = (s: ComposerState) => s.phase === 'sending' ? 'sending' : s.draft ? 'filled' : 'empty'

export function tabDraft() {
  let accepted: { suggestionAt: number; text: string } | undefined
  let sending = false
  return {
    inserted(suggestionAt: number, text: string) {
      accepted = { suggestionAt, text }
      sending = false
    },
    update(stage: ReturnType<typeof draftStage>, run: SupervisorChannel['run']) {
      if (!accepted) return
      if (stage === 'empty') {
        accepted = undefined
      } else if (stage === 'sending' && !sending) {
        sending = true
        // Only echo the original suggestion. The actual reply comes from the committed event.
        void run('tab', accepted)
      } else if (stage === 'filled' && sending) {
        // Host rejected the send and retained the draft. A retry creates a fresh receipt.
        sending = false
        void run('tab', { suggestionAt: accepted.suggestionAt })
      }
    },
  }
}

import type { SupervisorInput, SupervisorView } from '../contracts/remote-schema.ts'

type Action = SupervisorInput['action']
type Fields = Omit<SupervisorInput, 'action' | 'sessionId'>
interface State { view?: SupervisorView; failure?: string; pending?: Action }
const empty: State = {}

/** One poller per mounted session shared by the header and composer, including when folded. */
export function supervisorChannels(supervise: (input: SupervisorInput) => Promise<SupervisorView>) {
  function channel(sessionId: string) {
    const listeners = new Set<() => void>()
    let state = empty
    let current: SupervisorInput | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    function visibilityChanged() {
      clearTimeout(timer)
      if (document.hidden) {
        // Ignore a stale poll on return, but keep user actions (especially stop) in flight.
        if (current?.action === 'read') current = undefined
      } else if (state.view?.enabled !== false) void run('read')
    }
    function publish(next: State) {
      state = next
      for (const listener of listeners) listener()
    }
    async function run(action: Action, fields: Fields = {}) {
      // A submission receipt must neither wait for nor supersede a poll/private chat.
      if (action === 'tab') {
        try { await supervise({ sessionId, action, ...fields }) }
        catch (error) { publish({ ...state, failure: String(error) }) }
        return
      }
      if (action === 'read' && document.hidden) return
      const interrupt = action === 'stop' || (action === 'auto' && fields.auto === false)
      if (current?.action === 'auto' && current.auto === false && action === 'auto') return
      if (current && (action === 'read' || current.action !== 'read' && !interrupt || current.action === 'stop')) return
      clearTimeout(timer)
      const input = current = { sessionId, action, ...fields }
      if (action !== 'read') publish({ ...state, pending: action })
      try {
        const view = await supervise(input)
        if (current !== input) return
        publish({ view })
        return view
      } catch (error) {
        if (current === input) publish({ ...(state.view && { view: state.view }), failure: String(error) })
      } finally {
        if (current === input) {
          current = undefined
          if (state.view?.enabled && !document.hidden) {
            timer = setTimeout(() => void run('read'), state.view.busy || state.view.auto ? 900 : 2500)
          }
        }
      }
    }
    return {
      getSnapshot: () => state, run,
      subscribe(listener: () => void) {
        listeners.add(listener)
        if (listeners.size === 1) {
          document.addEventListener('visibilitychange', visibilityChanged)
          void run('read')
        }
        return () => {
          listeners.delete(listener)
          if (listeners.size) return
          document.removeEventListener('visibilitychange', visibilityChanged)
          current = undefined
          clearTimeout(timer)
          mounted.delete(sessionId)
        }
      },
    }
  }
  const mounted = new Map<string, ReturnType<typeof channel>>()
  return (sessionId: string) => ({
    hooks: { supervisor: {
      getSnapshot: () => mounted.get(sessionId)?.getSnapshot() ?? empty,
      subscribe(listener: () => void) {
        if (!mounted.has(sessionId)) mounted.set(sessionId, channel(sessionId))
        return mounted.get(sessionId)!.subscribe(listener)
      },
    } },
    run: (action: Action, fields?: Fields) => mounted.get(sessionId)?.run(action, fields),
  })
}

export interface SupervisorChannel {
  useSupervisor<T>(selector: (state: State) => T): T
  run: ReturnType<ReturnType<typeof supervisorChannels>>['run']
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

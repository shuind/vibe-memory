import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import type { Translate } from './locales.ts'

export const forkSlot = 'vibe-memory.supervisor.conversation'

// Only the public, session-scoped services used by the embedded conversation.
interface Reference {
  sessionId: string
  ready: Promise<{ session: { getSnapshot(): { openState: string; openError?: { message?: string } | null } } }>
  release(): void
}
interface Editor {
  state: { getSnapshot(): { phase: string; draft: string; attachmentIds: readonly string[] } }
  setDraft(text: string): void
  addAttachments(ids: readonly string[]): boolean
  removeAttachment(id: string): void
}
interface Sessions {
  list: { getSnapshot(): { byId: Record<string, unknown> } }
  refresh(): Promise<void>
  retain(id: string, options: { source: string; facets: { conversation: true }; signal: AbortSignal }): Reference
  scope(id: string): unknown
}
interface Conversation {
  input: { for(scope: unknown): Editor }
  rebindDraftFiles(id: string, attachments: readonly string[], uploadImages: boolean): void
}
interface Host {
  get?(key: 'sessions'): Sessions | undefined
  get?(key: 'conversation'): Conversation | undefined
  sessions?: Sessions
  conversation?: Conversation
}

export function forkBindings(host: Host) {
  const getSessions = () => typeof host.get === 'function' ? host.get('sessions') : host.sessions
  const getConversation = () => typeof host.get === 'function' ? host.get('conversation') : host.conversation
  return {
    async retainFork(id: string, signal: AbortSignal) {
      if (!id.startsWith('vibe-observer-')) throw new Error('Invalid observer session')
      const sessions = getSessions()
      if (!sessions) throw new Error('Session service is unavailable')
      // The memory RPC and the host's session/added event use independent channels.
      if (!sessions.list.getSnapshot().byId[id]) await sessions.refresh()
      signal.throwIfAborted()
      const ref = sessions.retain(id, { source: 'vibeMemorySupervisor', facets: { conversation: true }, signal })
      const close = () => ref.release()
      signal.addEventListener('abort', close, { once: true })
      try {
        const { session } = await ref.ready
        signal.throwIfAborted()
        const { openState, openError } = session.getSnapshot()
        if (openState !== 'open') throw new Error(openError?.message || openState)
        return ref
      } catch (error) {
        signal.removeEventListener('abort', close)
        if (!signal.aborted) close()
        throw error
      }
    },
    moveDraft(from: string, to: string) {
      const sessions = getSessions()
      const conversation = getConversation()
      const previous = sessions?.scope(from)
      const next = sessions?.scope(to)
      if (!conversation || !previous || !next || from === to) return
      const source = conversation.input.for(previous)
      const { phase, draft, attachmentIds } = source.state.getSnapshot()
      // A committed or in-flight send must not reappear as an unsent draft.
      if (phase !== 'plain' || (!draft && !attachmentIds.length)) return
      const target = conversation.input.for(next)
      if (attachmentIds.length) {
        if (!target.addAttachments(attachmentIds)) return
        conversation.rebindDraftFiles(to, attachmentIds, true)
        for (const id of attachmentIds) source.removeAttachment(id)
      }
      if (draft) { target.setDraft(draft); source.setDraft('') }
    },
  }
}

export interface ForkProps extends ReturnType<typeof forkBindings> {
  SessionProvider: ComponentType<{ session: Reference; children: ReactNode }>
  renderSlot(name: typeof forkSlot, props: Record<string, never>): ReactNode
  t: Translate
}

/** Invoked under the child's SessionProvider, not the main Session's slot scope. */
export function ForkConversation({ renderFactorySlot }: {
  renderFactorySlot(name: string, props: object): ReactNode
}) {
  return renderFactorySlot('conversation.content', {
    variant: 'embedded', phase: 'active', hero: false, onWorkspaceSelected: async () => {},
  })
}

export function ForkPane({ id, props }: { id: string; props: ForkProps }) {
  const { SessionProvider, renderSlot, retainFork, moveDraft, t } = props
  const [ref, bind] = useState<Reference>()
  const [error, fail] = useState('')
  const [retry, setRetry] = useState(0)
  const current = useRef<{ ref: Reference; controller: AbortController }>(undefined)
  useEffect(() => () => { current.current?.controller.abort(); current.current = undefined }, [])
  useEffect(() => {
    const controller = new AbortController()
    fail('')
    void retainFork(id, controller.signal).then(next => {
      if (controller.signal.aborted) return
      const previous = current.current
      if (previous) moveDraft(previous.ref.sessionId, next.sessionId)
      current.current = { ref: next, controller }
      bind(next)
      previous?.controller.abort()
    }).catch(e => {
      if (!controller.signal.aborted) {
        controller.abort()
        fail(String(e))
      }
    })
    return () => { if (controller !== current.current?.controller) controller.abort() }
  }, [id, retry, retainFork, moveDraft])
  if (error) return <div role="alert" className="sv-error">{error} <button onClick={() => setRetry(n => n + 1)}>{t('retry')}</button></div>
  if (!ref || ref.sessionId !== id) return <small className="sv-loading">{t('loading')}</small>
  return <SessionProvider key={id} session={ref}>{renderSlot(forkSlot, {})}</SessionProvider>
}

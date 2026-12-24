import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import type { FinishReason } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'memory-observer': true
  }
}

/** Run one tool-free request on the live conversation's model, outside its agent loop. */
export async function runObserverModel(
  ctx: Context,
  sessionId: string,
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted()
  const agent = ctx.get('agents')?.get(sessionId as SessionId)
  if (!agent) throw new Error('Memory observer requires a live DSH session.')
  const route = agent.model.current()
  if (!route) throw new Error('No model selected for the observed session.')
  const llm = ctx.get('llm')
  if (!llm) throw new Error('DSH llm service is unavailable.')

  // Keep the session ID out of the stream: session-bound middleware can checkpoint it.
  const stream = llm.stream({
    ...route,
    purpose: 'memory-observer',
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    signal,
  })
  const assembler = new BlockAssembler()
  // BlockAssembler.finish defaults to stop even if the stream ended prematurely.
  let finish: FinishReason | undefined
  for await (const chunk of stream) {
    signal.throwIfAborted()
    assembler.push(chunk)
    if (chunk.type === 'finish') finish = chunk.reason
  }
  signal.throwIfAborted()
  if (finish?.kind === 'error' || finish?.kind === 'aborted') throw LlmError.fromFailure(finish.failure)
  if (finish?.kind !== 'stop') throw new Error(`Incomplete observer response: ${finish?.kind ?? 'missing finish'}.`)

  const blocks = assembler.blocks()
  if (blocks.some(block => block.type === 'tool-call')) throw new Error('Observer unexpectedly requested a tool.')
  const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('')
  if (!text.trim()) throw new Error('Observer returned no text.')
  return text
}

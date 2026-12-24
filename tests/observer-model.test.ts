import { Context } from '@deepseek-ai/cordis'
import { AgentModel, type AgentRegistry, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { LlmAdapter, LlmRuntime, ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { runObserverModel } from '../src/agent/observer-model.ts'

const route = { provider: 'offline', model: 'selected', reasoningEffort: ReasoningEffortId('low') }
const stop: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const partial: StreamChunk = { type: 'text-delta', index: 0, text: 'partial' }

function liveContext() {
  const ctx = new Context()
  const append = vi.fn()
  const session = { append } as unknown as Session
  const state = { pending: route as ModelSelection | null, lastUsed: null }
  const model = new AgentModel(() => state, session, {})
  ctx.provide('agents')
  ctx.set('agents', {
    get: (id: string) => id === 'live' ? { model, session } : undefined,
  } as unknown as AgentRegistry)
  return { ctx, append, state }
}

// Exercise the installed runtime's adapter lookup, capability checks and failure handling offline.
async function host(...chunks: StreamChunk[]) {
  const live = liveContext()
  const fiber = live.ctx.plugin(LlmRuntime)
  await fiber
  const stream = vi.fn<(request: GenerateOptions) => AsyncIterable<StreamChunk>>(async function* () {
    yield* chunks
  })
  class OfflineAdapter extends LlmAdapter {
    override async resolveModel(provider: string, id: string) {
      return { provider, id, name: id, reasoning: { efforts: [{ id: route.reasoningEffort, name: 'Low' }] } }
    }
    override stream = stream
  }
  const unregister = live.ctx.get('llm')!.registerAdapter([route.provider], new OfflineAdapter())
  onTestFinished(async () => {
    unregister()
    await fiber.dispose()
  })
  return { ...live, stream, signal: new AbortController().signal }
}

describe('runObserverModel', () => {
  it('uses the live selection once without session state, tools or reasoning in the reply', async () => {
    const { ctx, stream, append, signal } = await host(
      { type: 'reasoning-delta', index: 0, text: 'private' },
      { type: 'text-delta', index: 1, text: '备' },
      { type: 'block-end', index: 1, block: { type: 'text', text: '备注：' } },
      { type: 'text-delta', index: 2, text: '检查' },
      { type: 'text-delta', index: 2, text: '配置' },
      stop,
    )
    const prompt = '历史、记忆与最新情境\n完整的输入'
    await expect(runObserverModel(ctx, 'live', prompt, signal)).resolves.toBe('备注：检查配置')
    expect(stream.mock.calls).toEqual([[{
      ...route,
      purpose: 'memory-observer',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal,
    }]])
    expect(stream.mock.calls[0]![0].signal).toBe(signal)
    expect(append).not.toHaveBeenCalled()
  })

  it('never resumes a session or substitutes a missing route or service', async () => {
    const { ctx, stream, state, signal } = await host()
    await expect(runObserverModel(ctx, 'closed', 'input', signal)).rejects.toThrow(/live DSH session/)
    state.pending = null
    await expect(runObserverModel(ctx, 'live', 'input', signal)).rejects.toThrow(/No model/)
    await expect(runObserverModel(liveContext().ctx, 'live', 'input', signal)).rejects.toThrow(/llm service/)
    expect(stream).not.toHaveBeenCalled()
  })

  it('honors cancellation before dispatch and while receiving text, preserving the reason', async () => {
    const { ctx, stream } = await host()
    const reason = new Error('observer stopped')
    await expect(runObserverModel(ctx, 'live', 'input', AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(stream).not.toHaveBeenCalled()
    const controller = new AbortController()
    stream.mockImplementationOnce(async function* () {
      yield partial
      controller.abort(reason)
      yield stop
    })
    await expect(runObserverModel(ctx, 'live', 'input', controller.signal)).rejects.toBe(reason)
  })

  it.each(['error', 'aborted'] as const)('propagates a provider %s instead of returning partial text', async kind => {
    const failure = { message: 'provider stopped', code: 'PROVIDER_STOP' }
    const { ctx, signal } = await host(partial, { type: 'finish', reason: { kind, failure } })
    await expect(runObserverModel(ctx, 'live', 'input', signal)).rejects.toMatchObject(failure)
  })

  it.each<[string, StreamChunk[]]>([
    ['missing finish', [partial]],
    ['max-tokens', [partial, { type: 'finish', reason: { kind: 'max-tokens' } }]],
    ['tool-calls', [partial, { type: 'finish', reason: { kind: 'tool-calls' } }]],
    ['requested a tool', [partial, { type: 'tool-call-delta', index: 1, id: ToolCallId('a'), argumentsDelta: '{}' }, stop]],
    ['no text', [{ type: 'reasoning-delta', index: 0, text: 'private' }, stop]],
  ])('rejects unusable output: %s', async (message, chunks) => {
    const { ctx, signal } = await host(...chunks)
    await expect(runObserverModel(ctx, 'live', 'input', signal)).rejects.toThrow(message)
  })
})

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { supervisorBody } from '../sync/dsh-dialogue.ts'

export const OBSERVER_ACTION = 'supervisor_action'
const simple = ['none', 'send', 'stop', 'stop_send', 'steer', 'compact'] as const
const queued = ['withdraw', 'replace'] as const
const id = z.string().refine(value => !!value.trim())
const action = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(simple) }),
  z.strictObject({ kind: z.enum(queued), id }),
  z.strictObject({ kind: z.literal('wait'), reason: z.string().trim().min(1).max(1000) }),
  z.strictObject({ kind: z.literal('answer'), id, basis: z.string().trim().min(1).max(1000),
    answers: z.record(id, z.array(z.string().trim().min(1).max(4000)).min(1)).refine(a => Object.keys(a).length > 0) }),
])
export type SupervisorAction = z.infer<typeof action>
export const observerDecision = z.strictObject({
  suggestion: z.string().trim().max(1500).nullish(), note: z.string().trim().max(3000).optional(),
  auto: z.boolean().nullish(), action: action.optional(),
})
type Decision = z.infer<typeof observerDecision>
export interface ObserverGeneration { text: string; decision: Decision }
export interface ObserverActions {
  reset(): void
  finish(text: string): ObserverGeneration
}

export function suggestionFor({ suggestion, action }: Decision, reply: string) {
  const clean = supervisorBody(suggestion ?? '')
  const body = clean === reply ? '' : clean
  if (action && ['send', 'stop_send', 'steer', 'replace'].includes(action.kind) && !body)
    throw new Error('请用 suggestion 单独提供给主会话的正文。')
  return body
}

// A same-named tool inherited from a preset is not a supervisor capability.
const localTools = new WeakSet<ToolDefinition>()
export function isObserverAction(tool: ToolDefinition | undefined) {
  return tool !== undefined && localTools.has(tool)
}

/** Register in the observer scope only. No access to the parent, its queue, or supervisor state. */
export function installObserverActions(child: Context): ObserverActions {
  let staged: Decision | undefined
  let waiting: symbol | undefined
  let failed = false
  const tool = defineTool({
    name: OBSERVER_ACTION,
    host: 'independent',
    description: '仅暂存本轮监督决定，成功作答后由副驾复核。每轮至多调用一次；无需变更时直接自然语言作答。',
    parameters: {
      action: { type: 'object', additionalProperties: false, properties: {
        kind: { type: 'string', required: true, enum: [...simple, ...queued, 'wait', 'answer'] },
        id: { type: 'string', description: 'withdraw / replace 的待发消息 id 或 answer 的问题组 id' },
        reason: { type: 'string', description: 'wait 待用户拍板的原因' },
        basis: { type: 'string', description: 'answer 的用户依据' },
        answers: { type: 'object', additionalProperties: true, description: 'answer 的问题 id 到字符串数组的映射' },
      } },
      suggestion: { type: 'string', description: '给主会话的正文，不含私聊或署名' },
      note: { type: 'string', description: '完整更新本场持续要求与待验处，省略则保留' },
      auto: { type: 'boolean', description: '仅本次私聊明确要求切换持续托管时填写' },
    },
    presentCall({ suggestion, action }) {
      const text = suggestion ?? action?.reason
      return { card: 'generic', title: '暂存监督决定', ...(text && { rawInput: text }) }
    },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute(args, exec) {
      if (staged || failed) throw new Error('本轮只能提交一次监督决定，重复提交不执行。')
      const decision = observerDecision.safeParse(args)
      if (!decision.success) throw new Error('监督动作或参数无效。本轮不执行操作，请直接用自然语言说明。')
      suggestionFor(decision.data, '')
      staged = decision.data
      waiting = exec.token
      return '已暂存，尚未执行。现在请用自然语言向用户简短作答。'
    },
  })
  localTools.add(tool)
  child.get('tools')!.register(tool)
  // Post-execute policy can still block the tool; under PTC/Hybrid the enclosing
  // run_code must also succeed. Only live execution tokens count, never replayed events.
  child.on('tools/result', (exec, result) => {
    if (exec.token !== waiting && exec.definition !== tool) return
    if (result.isError || exec.token !== waiting) failed = true
    waiting = exec.parent?.token
  })
  function reset() {
    staged = undefined
    waiting = undefined
    failed = false
  }
  return {
    reset,
    finish(text) {
      const decision = failed || waiting !== undefined ? {} : staged ?? {}
      reset()
      return { text, decision }
    },
  }
}

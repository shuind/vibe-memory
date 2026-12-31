import { parse, type AnyNode } from 'acorn'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-ptc-runtime'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { isObserverAction, OBSERVER_ACTION } from './observer-actions.ts'

const readers = new Set(['read', 'inspect', 'glob', 'grep', 'read_image', 'recall', 'deeprecall', 'activate_tools', 'web_search', 'web_fetch'])
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype', 'sandbox_permissions', 'justification'])
const allowed = (name: string) => readers.has(name)

// Literal arguments only: no getters, interpolations, shorthand, spreads or computed keys.
function data(node: AnyNode | null, depth = 0): boolean {
  if (!node || depth > 8) return false
  switch (node.type) {
    case 'Literal': return node.value === null || typeof node.value === 'boolean' || typeof node.value === 'string' || Number.isFinite(node.value)
    case 'ArrayExpression': return node.elements.every(item => data(item, depth + 1))
    case 'ObjectExpression': return node.properties.every(p => {
      if (p.type !== 'Property' || p.kind !== 'init' || p.method || p.shorthand || p.computed) return false
      const key = p.key.type === 'Identifier' ? p.key.name : p.key.type === 'Literal' ? p.key.value : undefined
      return typeof key === 'string' && !forbiddenKeys.has(key) && data(p.value, depth + 1)
    })
    default: return false
  }
}

function method(node: AnyNode, receiver: string) {
  return node.type === 'MemberExpression' && !node.computed && !node.optional
    && node.object.type === 'Identifier' && node.object.name === receiver && node.property.type === 'Identifier'
    ? node.property.name : undefined
}

/** Accept a complete, closed set of read expressions, not a substring or a general program.
 * The original PTC binding still resolves the tool, enforces its policies and logs each subcall. */
export function isReadProgram(code: string, functionBody = false): boolean {
  return observerProgram(code, functionBody, false)
}

function observerProgram(code: string, functionBody: boolean, allowAction: boolean): boolean {
  if (!code || code.length > 16_384) return false
  let count = 0
  function query(node: AnyNode | null): boolean {
    if (node?.type !== 'CallExpression' || node.optional || node.arguments.length !== 1) return false
    const name = method(node.callee, 'tools')
    const args = node.arguments[0]!
    return !!name && allowed(name) && args.type === 'ObjectExpression' && data(args) && ++count <= 16
  }
  function result(node: AnyNode): boolean {
    if (node.type === 'MemberExpression' && !node.computed && !node.optional
      && node.property.type === 'Identifier' && node.property.name === 'text') node = node.object
    if (node.type !== 'AwaitExpression') return false
    const call = node.argument
    if (call.type !== 'CallExpression' || method(call.callee, 'Promise') !== 'all') return query(call)
    const batch = call.arguments[0]
    return !call.optional && call.arguments.length === 1 && batch?.type === 'ArrayExpression'
      && batch.elements.length > 0 && batch.elements.every(query)
  }
  try {
    const { body } = parse(code, { ecmaVersion: 2024, sourceType: 'module', allowReturnOutsideFunction: functionBody })
    // The private tool has its own single-call form. Never mix it into a read
    // batch or permit additional expressions after staging the decision.
    if (allowAction && body.length === 1) {
      const s = body[0]!
      let expr: AnyNode | null | undefined = s.type === 'ExpressionStatement' ? s.expression : s.type === 'ReturnStatement' ? s.argument : null
      if (expr?.type === 'CallExpression' && !expr.optional && expr.callee.type === 'Identifier'
        && expr.callee.name === 'inspect' && expr.arguments.length === 1) expr = expr.arguments[0]!
      const call = expr?.type === 'AwaitExpression' ? expr.argument : null
      if (call?.type === 'CallExpression' && !call.optional && method(call.callee, 'tools') === OBSERVER_ACTION)
        return call.arguments.length === 1 && call.arguments[0]?.type === 'ObjectExpression' && data(call.arguments[0])
    }
    return body.length > 0 && body.every((s, i) => {
      if (s.type === 'ReturnStatement') return functionBody && i === body.length - 1 && !!s.argument && result(s.argument)
      if (s.type !== 'ExpressionStatement') return false
      const call = s.expression
      return call.type === 'CallExpression' && !call.optional && call.callee.type === 'Identifier' && call.callee.name === 'inspect'
        && call.arguments.length > 0 && call.arguments.every(result)
    })
  } catch { return false }
}

const example = 'SDK 只读查询用 run_code，code 示例：inspect(await tools.deeprecall({query:"关键词"}))。参数只用字面量；多项可写多条 inspect，或 inspect(await Promise.all([tools.recall({}), tools.deeprecall({query:"关键词"})]))。不用变量或其他代码。'

/** The preset chooses direct vs SDK-only. Do not replace its root or add a wire tool in SDK mode. */
export function sdkHint(agent: Agent): string {
  const tools = agent.ctx.get('tools')
  const sdk = agent.ctx.get('ptcRuntime')?.language === 'typescript' && tools?.get('run_code', agent)
  if (!isObserverAction(tools?.getRegistration(OBSERVER_ACTION, agent))) return sdk ? `${example}\n` : ''
  const hint = tools?.get(OBSERVER_ACTION, agent) ? `监督决定直接调用 ${OBSERVER_ACTION}。`
    : sdk ? `监督决定单独用 run_code，例：inspect(await tools.${OBSERVER_ACTION}({action:{kind:"none"},suggestion:"先核对原件"}))。`
    : '本轮无可用监督动作工具，仅作答。'
  return (sdk ? `${example}\n` : '') + hint + '\n'
}

export function restrictObserverTools(child: Context) {
  function denial(exec: ToolExecution) {
    const args = exec.arguments
    if (!args || typeof args !== 'object' || 'sandbox_permissions' in args || 'justification' in args) return '旁观分叉不申请额外权限。'
    if (allowed(exec.name) || isObserverAction(exec.definition)) return
    if (exec.name === 'run_code' && !exec.parent) {
      const runtime = child.get('ptcRuntime')
      const allowAction = isObserverAction(child.get('tools')?.getRegistration(OBSERVER_ACTION, exec.agent))
      if (runtime?.language === 'typescript' && 'code' in args && typeof args.code === 'string'
        && Object.keys(args).every(k => k === 'code' || k === 'description' || k === 'timeoutMs')
        && observerProgram(args.code, (runtime.programFormat ?? 'function-body') === 'function-body', allowAction)) return
      return `旁观分叉仅允许只读检索。${example}`
    }
    return '旁观分叉仅允许只读检索。'
  }
  // Early refusal avoids approval prompts. The monotonic guard also covers nested calls and short-circuiting policies.
  child.on('tools/pre-execute', async (exec, next) => {
    const reason = denial(exec)
    return reason ? { kind: 'deny' as const, reason } : next()
  }, { prepend: true })
  child.get('tools')!.guard(denial)
}

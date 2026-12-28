import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement as h, useSyncExternalStore } from 'react'
import ts from 'typescript'
import { supervisorChannels } from '../src/client/supervisor-channel.ts'
import type { SupervisorInput, SupervisorView } from '../src/contracts/remote-schema.ts'

// Exercise the real client without a prior build. Node strips .ts types but does not parse JSX.
const loader = registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context)
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    })
    return { format: 'module', shortCircuit: true, source: outputText }
  },
})
const client = await import('../src/entries/client.tsx')
loader.deregister()

function view(): SupervisorView {
  return {
    enabled: true, auto: true, busy: true, standby: false, sent: 1, web: false,
    quotaPause: null, retryAt: 0, replying: true, canAsk: false, waitingForUser: '', drafting: false,
    research: '', activity: '', observation: '', suggestion: '', error: '', updatedAt: 0, timeline: [], history: [],
  }
}

function globals(overrides: Record<string, unknown>) {
  const restorers: Array<() => void> = []
  for (const [name, value] of Object.entries(overrides)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    restorers.push(() => {
      if (original) Object.defineProperty(globalThis, name, original)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  return () => restorers.forEach(fn => fn())
}

test('draft, auto and multiple human messages bypass in-flight RPCs; stale replies cannot roll back a switch', async t => {
  const restore = globals({ document: new EventTarget() })
  const requests: SupervisorInput[] = []
  const pending = Promise.withResolvers<SupervisorView>()
  const channels = supervisorChannels(async input => {
    requests.push(input)
    if (input.action === 'ask' || input.auto === true) return pending.promise
    return { ...view(), auto: input.auto ?? false }
  })
  const header = channels('a'), editor = channels('a'), sidebar = channels('a')
  editor.mainDraft(true)
  for (const part of [header, editor, sidebar]) t.after(part.hooks.supervisor.subscribe(() => {}))
  t.after(restore)
  await Promise.resolve()
  assert.deepEqual(requests, [{ sessionId: 'a', action: 'read', drafting: true }])
  const first = sidebar.run('ask', { text: '任务一' })
  const second = sidebar.run('ask', { text: '任务二' })
  assert.equal(header.hooks.supervisor.getSnapshot().sending, '任务一\n任务二')
  const on = sidebar.run('auto', { auto: true })
  assert.equal(header.hooks.supervisor.getSnapshot().auto, true)
  editor.mainDraft(false)
  editor.mainDraft(true)
  editor.mainDraft(true)
  const off = sidebar.run('auto', { auto: false })
  assert.equal(header.hooks.supervisor.getSnapshot().auto, false)
  assert.deepEqual(requests.map(r => r.action), ['read', 'ask', 'ask', 'auto', 'draft', 'draft', 'auto'])
  assert.deepEqual(requests.slice(3).map(r => r.drafting), [true, false, true, true])
  await off
  pending.resolve(view())
  await Promise.all([first, second, on])
  assert.equal(header.hooks.supervisor.getSnapshot().view?.auto, false)
  assert.equal(sidebar.hooks.supervisor.getSnapshot().sending, undefined)
  assert.equal(channels('b').hooks.supervisor.getSnapshot().view, undefined)
})

test('sidebar fill is revision guarded, preserves selection and pairs only the committed draft', async t => {
  const restore = globals({ document: new EventTarget() })
  const requests: SupervisorInput[] = []
  const channels = supervisorChannels(async input => { requests.push(input); return view() })
  const editor = channels('chat'), sidebar = channels('chat')
  t.after(editor.hooks.supervisor.subscribe(() => {}))
  t.after(restore)
  await editor.run('read')
  const captureInsertion = () => ({ start: 2, end: 5, draftRev: 7 })
  assert.equal(sidebar.fill({ captureInsertion, insertText: () => false }, 10, '过期'), false)
  editor.stage('sending')
  assert.equal(requests.length, 1)
  assert.equal(sidebar.fill({ captureInsertion, insertText(text, span) {
    assert.equal(text, '原建议')
    assert.deepEqual(span, { start: 5, end: 5, draftRev: 7 })
    return true
  } }, 12, '原建议'), true)
  editor.stage('filled')
  editor.stage('sending')
  editor.stage('sending')
  editor.stage('empty')
  editor.stage('sending')
  assert.deepEqual(requests.slice(1), [
    { sessionId: 'chat', action: 'draft', drafting: true },
    { sessionId: 'chat', action: 'tab', suggestionAt: 12, text: '原建议' },
  ])
})

test('rc.1 session slots: dock, live human decision, chat while busy, draft yield, Tab and suggestion actions', async t => {
  const dom = new JSDOM('<main></main>', { pretendToBeVisual: true })
  const { window } = dom
  const { document } = window
  const restore = globals({ window, document, IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  const cleanup: Array<() => void> = []
  t.after(async () => {
    await act(async () => root.unmount())
    cleanup.reverse().forEach(dispose => dispose())
    dom.window.close()
    restore()
  })
  const calls: SupervisorInput[] = []
  const snapshot = { ...view(),
    waitingForUser: '请确认是否批准', quotaPause: 'main', retryAt: 2000, suggestion: '补一条例子', updatedAt: 12,
    timeline: [
      { kind: 'observation', text: '首次观察', at: 9 }, { kind: 'suggestion', text: '旧建议', at: 10 },
      { kind: 'suggestion', text: '补一条例子', at: 12 }, { kind: 'wait', text: '请确认是否批准', at: 13 },
    ],
  }
  const api = { async supervise(input: SupervisorInput) {
    calls.push(input)
    if (input.drafting !== undefined) snapshot.drafting = input.drafting
    if (input.auto !== undefined) snapshot.auto = input.auto
    if (input.action === 'clear') snapshot.timeline = []
    return { ok: true, value: structuredClone(snapshot) }
  } }
  const slots = new Map()
  const tabs: { id: string; kind: string }[] = []
  let type, shown = false
  const sid = 'test-session'
  const remote = { dshMemoryRemote: api, $mount: async () => () => {} }
  client.apply({
    remote, inject: (_, fn) => fn({ remote }), effect: fn => { cleanup.push(fn()) },
    slots: { inject: (_, fn) => fn(), register(meta, component) {
      slots.set(meta.name, { ...meta, component })
      return () => slots.delete(meta.name)
    } },
    sidebarRightTabs: { register(definition) { type = definition; return () => {} } },
    sidebarRight: {
      tabsIn: () => tabs, isShowingIn: () => shown,
      openTabIn(session, kind) { assert.equal(session, sid); tabs.push({ id: 'tab', kind }); shown = true },
      dockIn(session, id, expanded) { assert.equal(session, sid); assert.equal(id, 'tab'); shown = expanded },
    },
  })
  const page = slots.get('sidebar.right.pane.tab')
  assert.equal(page.key, type.id)
  assert.equal(slots.has('rightbar'), false)
  const input = { draft: '', phase: 'plain', attachmentIds: [], queue: [] }
  function fixture(slot) {
    const { hooks: { supervisor }, ...props } = slot.inject(sid)
    return { ...props, component: slot.component, sessionId: sid, t: key => key,
      useSupervisor: selector => selector(useSyncExternalStore(supervisor.subscribe, supervisor.getSnapshot)),
      useInput: selector => selector(input),
      inputActions: { captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }),
        insertText(text) { input.draft += text; return true },
      },
    }
  }
  const header = fixture(slots.get('conversation.session.header.utilities'))
  const overlay = fixture(slots.get('conversation.input.overlay'))
  const panel = fixture(page)
  async function render() {
    await act(async () => root.render(h('div', {}, h(header.component, header),
      h('div', { 'data-composer-card': '' }, h(overlay.component, overlay),
        h('div', { 'data-composer-input': '', 'data-phase': 'plain', tabIndex: 0 }),
        h('div', { 'data-composer-placeholder': '' })), shown && h(page.component, panel))))
  }
  await render()
  const toggle = document.querySelector('button')!
  assert.equal(toggle.dataset.status, 'decision')
  assert.match(toggle.title, /请确认是否批准/)
  assert.equal(document.querySelector('section'), null)
  toggle.click(); toggle.click(); toggle.click()
  assert.equal(tabs.length, 1)
  assert.equal(tabs[0].kind, type.kind)
  await render()
  assert.equal(document.querySelector('[role=log] article')!.dataset.kind, 'observation')
  assert.equal(document.querySelectorAll('.sv-suggestion').length, 1)
  assert.equal(document.querySelector('.dsh-mem-ghost'), null)
  const click = (label: string) => act(async () => [...document.querySelectorAll('button')].find(b => b.textContent === label)!.click())
  await click('resume')
  await click('sendMain')
  assert.equal(calls.at(-2)?.action, 'resume')
  assert.deepEqual(calls.at(-1), { sessionId: sid, action: 'send', suggestionAt: 12 })
  const editor = document.querySelector('[data-composer-input]')!
  Object.defineProperty(editor, 'isContentEditable', { value: true })
  await act(async () => {
    editor.dispatchEvent(new window.Event('compositionstart'))
    editor.dispatchEvent(new window.Event('beforeinput'))
    await Promise.resolve() // the mounted Typert bridge awaits its ready promise
    assert.deepEqual(calls.at(-1), { sessionId: sid, action: 'draft', drafting: true })
    input.draft = '真人在写'
  })
  await render()
  assert.equal(calls.filter(c => c.action === 'draft').length, 1)
  assert.equal(calls.some(c => c.action === 'auto'), false)
  const box = document.querySelector('textarea')!
  assert.equal(box.disabled, false)
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(box, '直接说')
    box.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await click('ask')
  assert.deepEqual(calls.at(-1), { sessionId: sid, action: 'ask', text: '直接说' })
  await act(async () => document.querySelector('[role=switch]')!.click())
  assert.equal(snapshot.auto, false)
  input.draft = ''
  snapshot.updatedAt = 30
  snapshot.waitingForUser = ''
  await render()
  await act(async () => { await panel.run('read') })
  assert.match(document.querySelector('.dsh-mem-ghost')!.textContent!, /补一条例子/)
  editor.focus()
  const key = (key: string) => editor.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  assert.equal(key('Enter'), true)
  await act(async () => { assert.equal(key('Tab'), false) })
  assert.equal(input.draft, snapshot.suggestion)
  input.draft += '并验证'
  await render()
  input.phase = 'sending'
  await render()
  assert.deepEqual(calls.at(-1), { sessionId: sid, action: 'tab', suggestionAt: 30, text: snapshot.suggestion })
  input.phase = 'plain'; input.draft = ''
  await render()
  await click('edit')
  assert.equal(input.draft, snapshot.suggestion)
  await click('clearLog')
  assert.notEqual(calls.at(-1)?.action, 'clear')
  await click('clearYes')
  assert.equal(calls.at(-1)?.action, 'clear')
  assert.equal(input.draft, snapshot.suggestion)
})

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test, type TestContext } from 'node:test'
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
const { MemorySettingsTab, MemoryBundleCard } = await import('../src/client/index.tsx')
const { zh, en, formatter } = await import('../src/client/locales.ts')
loader.deregister()

function view(): SupervisorView {
  return {
    enabled: true, auto: true, busy: true, standby: false, sent: 1,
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

test('maintenance model selectors save independent routes and discard the previous model effort', async t => {
  const dom = new JSDOM('<main></main>', { pretendToBeVisual: true })
  const { window } = dom
  const { document } = window
  const restore = globals({ window, document, IS_REACT_ACT_ENVIRONMENT: true })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  t.after(async () => { await act(async () => root.unmount()); window.close(); restore() })
  const saved: unknown[] = []
  const overview = {
    settings: { enabled: true, autoMaintain: false, syncIntervalMinutes: 5, maintainIntervalMinutes: 720, idleThresholdMinutes: 20 },
    status: { dir: 'C:\\data\\memory', memoryTokenLimit: 300, totalCompressedBytes: 0, dbBytes: 0 },
  }
  const ok = (value: unknown) => ({ ok: true, value })
  const api = {
    overview: async () => ok(overview),
    readBrief: async () => ok({ content: '', limit: 300 }), listDialogues: async () => ok({ items: [] }),
    modelCatalog: async () => ok({ providers: [{ id: 'offline', name: 'Offline', models: [
      { id: 'first', name: 'First' }, { id: 'second', name: 'Second' },
    ] }] }),
    modelEfforts: async ({ model }: { model: string }) => ok(model === 'first' ? [{ id: 'high', name: 'High' }] : []),
    updateSettings: async (input: object) => { saved.push(input); Object.assign(overview.status, input); return ok(overview) },
  }
  await act(async () => root.render(h(MemorySettingsTab, { t: (s: string) => s, bridge: { ready: Promise.resolve(), api: () => api } })))
  assert.equal(document.querySelector('header select'), null)
  const select = async (label: string, value: string) => act(async () => {
    const el = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
    el.value = value
    el.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await select('roleMemory', 'default')
  await select('roleSupervisor', '["offline","first"]')
  await select('roleSupervisor · modelEffort', 'high')
  await select('roleSupervisor', '["offline","second"]')
  assert.equal(document.querySelector('select[aria-label="roleSupervisor · modelEffort"]'), null)
  assert.deepEqual(saved, [
    { memoryWakeModel: 'default' },
    { supervisorWakeModel: { provider: 'offline', model: 'first' } },
    { supervisorWakeModel: { provider: 'offline', model: 'first', reasoningEffort: 'high' } },
    { supervisorWakeModel: { provider: 'offline', model: 'second' } },
  ])
})

async function settingsPage(t: TestContext, handlers: object, bundle = false, statusOverrides: object = {}) {
  const { window } = new JSDOM('<main></main>', { pretendToBeVisual: true })
  const { document } = window
  const restore = globals({ window, document, IS_REACT_ACT_ENVIRONMENT: true })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  t.after(async () => { await act(async () => root.unmount()); window.close(); restore() })
  const status = {
    dir: 'C:\\data\\memory',
    memoryMaintainerDir: 'C:\\data\\memory\\maintainer\\memory',
    supervisorMaintainerDir: 'C:\\data\\memory\\maintainer\\supervisor',
    memoryTokenLimit: 300, totalCompressedBytes: 100, dbBytes: 100,
    dialogueCount: 81, unreviewedCount: 14, pendingPicksCount: 2,
    maintainerSessionId: '12345678-exact', supervisorMaintainerSessionId: 'session-a1b2c3d4-exact',
    sources: [{ name: 'external', enabled: true, sessionCount: 3, lastDurationMs: 53, lastError: 'not installed' }],
    snapshots: [{ id: 1, files: ['archive/example.md'], reason: 'test', compressedBytes: 123 }],
    ...statusOverrides,
  }
  const overview = {
    settings: {
      enabled: true, autoMaintain: false,
      syncIntervalMinutes: 5, maintainIntervalMinutes: 720,
      maintainSchedule: 'interval' as const, maintainTimes: ['03:00'],
      idleThresholdMinutes: 20,
    },
    status,
  }
  const saved: Record<string, unknown>[] = []
  const jumps: string[] = []
  const api = {
    overview: async () => ({ ok: true, value: overview }),
    modelCatalog: async () => ({ ok: true, value: { providers: [] } }),
    updateSettings: async (input: Record<string, unknown>) => {
      saved.push(input)
      for (const [key, value] of Object.entries(input)) {
        Object.assign(key in status ? status : overview.settings, { [key]: value })
      }
      return { ok: true, value: overview }
    },
    ...handlers,
  }
  await act(async () => root.render(h(bundle ? MemoryBundleCard : MemorySettingsTab, {
    t: (key: keyof typeof zh) => zh[key], bridge: { ready: Promise.resolve(), api: () => api },
    openSession: (id: string) => { jumps.push(id); return true },
  })))
  const button = (label: string) => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes(label))
    assert.ok(btn, `missing button ${label}`)
    return btn
  }
  const click = (name: string) => act(async () => button(name).click())
  const input = (el: HTMLElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value)
    el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
  return { document, window, click, button, saved, input, jumps }
}

test('bundle card shows the library path, count and background state, and dictionaries agree', async t => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  assert.equal(formatter(key => en[key])('turnRange', { a: 1, b: 8, n: 32 }), 'Turns 1–8 of 32')
  const { document } = await settingsPage(t, {}, true)
  assert.equal(document.querySelector('strong')?.textContent, zh.memoryLibrary)
  assert.equal(document.querySelector('strong')?.title, 'C:\\data\\memory')
  assert.equal(document.querySelector('.dsh-mem-pill')?.textContent, '81 场对话')
  assert.equal(document.querySelector('.dsh-mem-pill.dsh-mem-inline')?.textContent, zh.autoOff)
})

test('maintenance shows distinct short IDs but opens the full sessions; only the library tab counts dialogues', async t => {
  const { document, jumps, click, button } = await settingsPage(t, {})
  assert.deepEqual([...document.querySelectorAll('.dsh-mem-session')].map(el => el.textContent), ['#12345678 ↗', '#a1b2c3d4 ↗'])
  assert.match(button('#a1b2c3d4').title, /session-a1b2c3d4-exact/)
  await click('#12345678')
  await click('#a1b2c3d4')
  assert.deepEqual(jumps, ['12345678-exact', 'session-a1b2c3d4-exact'])
  assert.equal(document.querySelectorAll('.dsh-mem-duo .dsh-mem-muted')[1]?.textContent, zh.supervisorMaintainerHint)
  assert.doesNotMatch(document.querySelector('header')!.textContent!, /81 场对话/)
  assert.equal(button(zh.tabLibrary).querySelector('.dsh-mem-pill')?.textContent, '81')
  assert.equal(document.querySelector('header.dsh-mem-topbar nav.dsh-mem-nav') !== null, true)
  assert.equal(document.querySelector('.dsh-mem-status'), null)
  assert.match(document.querySelectorAll('.dsh-mem-duo .dsh-mem-card')[0]!.textContent!, /14 场待阅/)
  assert.match(document.querySelectorAll('.dsh-mem-duo .dsh-mem-card')[1]!.textContent!, /2 条待研/)
  assert.deepEqual([...document.querySelectorAll('.dsh-mem-duo .dsh-mem-dirline .dsh-mem-mono')].map(el => el.textContent), [
    'maintainer\\memory', 'maintainer\\supervisor',
  ])
  await click(zh.tabSources)
  assert.equal(document.querySelector('.dsh-mem-card h3')?.textContent, zh.memoryLibrary)
  assert.equal(document.querySelector('.dsh-mem-dirline .dsh-mem-mono')?.textContent, 'C:\\data\\memory')
  assert.match(document.querySelector('.dsh-mem-card')!.textContent!, /zstd 100 B/)
})

test('background schedule toggles to daily times, adds/removes times and shows skip-missed next run', async t => {
  const { document, click, input, saved } = await settingsPage(t, {})
  await click(zh.autoMaintain)
  await click(zh.scheduleModeTimes)
  assert.deepEqual(saved.at(-1), { maintainSchedule: 'times' })
  assert.match(document.body.textContent!, /03:00/)
  assert.match(document.body.textContent!, /错过将跳过/)
  assert.equal(document.querySelectorAll('.dsh-mem-time-chip button').length, 0, 'cannot delete the last time')
  const picker = document.querySelector<HTMLInputElement>(`input[aria-label="${zh.maintainTimesLabel}"]`)!
  await input(picker, '23:15')
  await click(zh.addTime)
  assert.deepEqual(saved.at(-1), { maintainTimes: ['03:00', '23:15'] })
  assert.equal(document.querySelectorAll('.dsh-mem-time-chip button').length, 2)
  await act(async () => document.querySelector<HTMLButtonElement>(`button[aria-label="${formatter(key => zh[key])('removeTime', { time: '03:00' })}"]`)!.click())
  assert.deepEqual(saved.at(-1), { maintainTimes: ['23:15'] })
  await click(zh.injectModeLabel)
  assert.deepEqual(saved.at(-1), { injectMode: 'index' })
  await click(zh.injectModeLabel)
  assert.deepEqual(saved.at(-1), { injectMode: 'off' })
})

test('sessions sharing a timestamp still have distinct jump buttons during maintenance', async t => {
  const ids = ['session-12345678-11111111', 'session-12345678-22222222']
  const { click, jumps } = await settingsPage(t, {}, false, {
    runningRoles: ['memory'], maintainerSessionId: ids[0], supervisorMaintainerSessionId: ids[1],
  })
  await click('#11111111')
  await click('#22222222')
  assert.deepEqual(jumps, ids)
})

test('manual maintenance and supervisor research run without extra card inputs', async t => {
  const calls: unknown[][] = []
  const { document, click } = await settingsPage(t, {
    maintainNow: async (...args: unknown[]) => {
      calls.push(args)
      return { ok: true, value: { ran: true, syncedCount: 2, reply: 'maintenance done' } }
    },
    studyNow: async (...args: unknown[]) => {
      calls.push(args)
      return { ok: true, value: { ran: true, reply: 'study done' } }
    },
  })
  assert.equal(document.querySelector('.dsh-mem-duo input'), null)
  await click(zh.runNow)
  await click(zh.studyNow)
  assert.deepEqual(calls, [[], [{}]])
  assert.match(document.body.textContent!, /maintenance done.*study done/s)
})

test('topbar navigation guards unsaved briefs and card shortcuts open questions cleanly', async t => {
  const reads: unknown[] = []
  const { document, click, input, button } = await settingsPage(t, {
    listDocuments: async () => ({ ok: true, value: { items: [] } }),
    readBrief: async () => ({ ok: true, value: { content: 'original' } }),
    readDocument: async req => { reads.push(req); return { ok: true, value: { content: '## Review' } } },
  })
  await click(zh.tabWorkbench)
  const box = document.querySelector('textarea')!
  await input(box, 'keep my draft')
  await click(zh.tabLibrary)
  assert.ok(document.querySelector('[role=alertdialog]'))
  await click(zh.cancel)
  assert.equal(document.querySelector('textarea')?.value, 'keep my draft')
  await click('QUESTIONS.md')
  assert.ok(document.querySelector('[role=alertdialog]'))
  await click(zh.cancel)
  assert.equal(document.querySelector('textarea')?.value, 'keep my draft')
  assert.equal(reads.length, 0)
  await click(zh.tabMaintenance)
  await click(zh.discard)
  await click('2 条待研')
  assert.deepEqual(reads, [{ path: 'maintainer/supervisor/QUESTIONS.md' }])
  assert.equal(button(zh.tabWorkbench).getAttribute('aria-pressed'), 'true')
  assert.equal(document.querySelector('[data-question=true]')?.textContent, 'Review')
  assert.equal(document.querySelector('textarea'), null)
})

test('unread shortcut starts at the first page, including after returning from a filtered reader, without changing normal tab defaults', async t => {
  const lists: unknown[] = []
  const hit = { title: 'Example', harness: 'dsh', sourceKey: 'dsh:1', turnCount: 4, reviewedTurns: 2, compressedBytes: 8 }
  const { document, click, input, button } = await settingsPage(t, {
    listDialogues: async req => {
      lists.push(req)
      return { ok: true, value: { items: [hit], hasMore: true } }
    },
    readDialogue: async () => ({ ok: true, value: { dialogue: hit, offset: 0, turns: [], related: [] } }),
  })
  const unread = { limit: 30, offset: 0, unreviewedOnly: true }
  await click('14 场待阅')
  assert.deepEqual(lists, [unread])
  assert.equal(button(zh.onlyUnread).getAttribute('aria-pressed'), 'true')
  await click(zh.all)
  await input(document.querySelector('input[type=search]')!, 'filter')
  await click(zh.searchBtn)
  await click(zh.pageNext)
  await click('Example')
  assert.ok(document.querySelector('.dsh-mem-reading'))
  await click(zh.tabMaintenance)
  await click('14 场待阅')
  assert.equal(document.querySelector('.dsh-mem-reading'), null)
  assert.equal(document.querySelector<HTMLInputElement>('input[type=search]')?.value, '')
  assert.deepEqual(lists.at(-1), unread)
  await click(zh.tabMaintenance)
  await click(zh.tabLibrary)
  assert.deepEqual(lists.at(-1), { ...unread, unreviewedOnly: false })
})

test('settings save valid numbers and switches immediately; reset, removal and rollback require confirmation', async t => {
  const actions: unknown[] = []
  const record = async (input: object) => { actions.push(input); return { ok: true, value: { ok: true } } }
  const { document, window, click, input, saved, jumps } = await settingsPage(t, {
    resetSession: record, removeSource: record, rollback: record,
    sync: async (...args: unknown[]) => {
      assert.deepEqual(args, [])
      return { ok: true, value: { ok: false, errors: ['external: not installed'] } }
    },
  })
  await click(zh.syncNow)
  assert.match(document.querySelector('[role=alert]')!.textContent!, /external: not installed/)
  await click('#12345678')
  assert.deepEqual(jumps, ['12345678-exact'])
  await click(zh.newSession)
  assert.equal(actions.length, 0)
  await click(zh.confirmSession)
  assert.deepEqual(actions, [{ role: 'memory' }])
  await click(zh.autoMaintain)
  await click('6h')
  const field = document.querySelector<HTMLInputElement>(`input[aria-label="${zh.syncInterval}"]`)!
  const blur = () => act(async () => { field.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })) })
  await input(field, '0'); await blur()
  assert.equal(field.getAttribute('aria-invalid'), 'true')
  await input(field, '20'); await blur()
  await click(zh.syncEnabled)
  assert.deepEqual(saved, [{ autoMaintain: true }, { maintainIntervalMinutes: 360 }, { syncIntervalMinutes: 20 }, { enabled: false }])
  await click(zh.tabSources)
  const details = document.querySelector('details.dsh-mem-item-main')!
  assert.match(details.textContent!, /archive\/example.md/)
  assert.match(document.querySelector('.dsh-mem-item-main')!.textContent!, /53 毫秒/)
  await click(zh.remove)
  assert.equal(actions.length, 1)
  await click(zh.confirmRemove)
  await click(zh.rollback)
  assert.equal(actions.length, 2)
  await click(zh.confirmRollback)
  assert.deepEqual(actions.slice(1), [{ name: 'external' }, { snapshotId: 1 }])
})

test('workbench reads real documents as text, guards dirty drafts and saves against the original brief', async t => {
  const saves: unknown[] = []
  const { document, window, click, input, button, saved } = await settingsPage(t, {
    listDocuments: async (...args: unknown[]) => {
      assert.deepEqual(args, [])
      return { ok: true, value: { items: [{ path: 'memory/notes.md', scope: 'memory', workspaces: ['/dev/code'], sizeBytes: 42 }] } }
    },
    readDocument: async ({ path }) => ({ ok: true, value: { path, content: path.startsWith('memory/') ? '---\nx: y\n---\n```\n## code\n```' : '## Check\n<img src="data:,x">' } }),
    readBrief: async () => ({ ok: true, value: { content: 'original' } }),
    saveBrief: async input => { saves.push(input); return { ok: true, value: { tokens: 2, limit: 250 } } },
  })
  await click(zh.viewQuestions)
  assert.equal(document.querySelector('[data-question=true]')?.textContent, 'Check')
  assert.equal(document.querySelector('img,textarea'), null)
  assert.match(button('notes.md').textContent!, /code/)
  assert.doesNotMatch(button('notes.md').textContent!, /\/dev\/code/)
  await click('notes.md')
  assert.match(document.querySelector('.dsh-mem-workspaces')!.textContent!, /\/dev\/code/)
  assert.match(document.querySelector('.dsh-mem-md pre code')!.textContent!, /## code/)
  await click('MEMORY.md')
  assert.equal(document.querySelector('.dsh-mem-tree input'), null, 'token limit moved beside meter')
  const limitBox = document.querySelector<HTMLInputElement>(`.dsh-mem-meter input[aria-label="${zh.tokenLimit}"]`)!
  assert.equal(limitBox.value, '300')
  await input(limitBox, '250')
  await act(async () => { limitBox.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })) })
  assert.deepEqual(saved, [{ memoryTokenLimit: 250 }])
  assert.equal(limitBox.value, '250')
  const box = document.querySelector('textarea')!
  await input(box, '你'.repeat(500))
  assert.equal(button(zh.saveBrief).disabled, true)
  await input(box, 'draft')
  await click(zh.tabSources)
  assert.ok(document.querySelector('[role=alertdialog]'))
  await click(zh.cancel)
  assert.equal(box.value, 'draft')
  await click(zh.saveBrief)
  assert.deepEqual(saves, [{ target: 'memory', content: 'draft', expectedContent: 'original' }])
  await input(box, 'discarded')
  await click('SUPERVISOR.md')
  await click(zh.discard)
  assert.equal(document.querySelector('textarea')?.value, 'original')
  assert.equal(document.querySelector('textarea')?.getAttribute('aria-label'), 'supervisor/SUPERVISOR.md')
})

test('dialogue reader passes filters through, highlights hits, folds quotes and jumps without exporting', async t => {
  const lists: unknown[] = [], reads: unknown[] = []
  const hit = { title: 'One', harness: 'dsh', cwd: 'C:/dev/code', sourceKey: 'dsh:1', turnCount: 24, reviewedTurns: 3,
    snippet: 'find Needle here', lastModel: { model: 'route' }, matchedTurn: 22, compressedBytes: 100 }
  const { document, click, input } = await settingsPage(t, {
    listDialogues: async req => {
      lists.push(req)
      return { ok: true, value: { items: [hit], facets: { models: ['route'], harnesses: ['dsh', 'codex'] }, hasMore: false } }
    },
    readDialogue: async req => {
      reads.push(req)
      return { ok: true, value: { offset: req.offset, dialogue: { ...hit, title: req.sourceKey }, hasMore: false,
        related: [{ sourceKey: 'dsh:2', title: 'Two', direction: 'outgoing', kind: 'quote', toTurn: 41 }],
        turns: [{ role: 'user', adoption: 'tab', text: 'before\n' + 'x'.repeat(400) + '\nafter', quoted: { sourceKey: 'dsh:2', chars: 400, turn: 41, lineRange: [1, 1] } },
          { role: 'supervisor', text: 'sent' }, { role: 'assistant', text: 'needle' }] } }
    },
  })
  await click(zh.tabLibrary)
  await click('dsh')
  await click(zh.onlyUnread)
  await input(document.querySelector(`select[aria-label="${zh.modelFilter}"]`)!, 'route')
  await input(document.querySelector('input[type=search]')!, 'needle')
  await click(zh.searchBtn)
  assert.deepEqual(lists.at(-1), { offset: 0, limit: 30, model: 'route', harness: 'dsh', query: 'needle', unreviewedOnly: true })
  assert.equal(document.querySelector('.dsh-mem-snippet mark')?.textContent, 'Needle')
  await click('One')
  assert.deepEqual(reads[0], { sourceKey: 'dsh:1', offset: 20, limit: 20 })
  assert.equal(document.querySelector('[data-target=true] mark')?.textContent, 'needle')
  assert.equal(document.querySelector('details')?.open, false)
  assert.match(document.querySelector('.dsh-mem-turns')!.textContent!, /Tab 采纳.*监督者代发/s)
  await click('Two')
  assert.deepEqual(reads[1], { sourceKey: 'dsh:2', offset: 40, limit: 20 })
  await click(zh.back)
  assert.deepEqual(reads[2], reads[0])
  await click(zh.closeReader)
  assert.equal(document.querySelector('.dsh-mem-turns'), null)
})

test('a late brief reply cannot replace the newly selected file or its draft', async t => {
  const pending = Promise.withResolvers<unknown>()
  const reads: unknown[] = []
  const { document, click, input } = await settingsPage(t, {
    listDocuments: async () => ({ ok: true, value: { items: [] } }),
    readBrief: async req => {
      reads.push(req)
      return req.target === 'memory' ? pending.promise : { ok: true, value: { content: 'supervisor brief' } }
    },
  })
  await click(zh.tabWorkbench)
  assert.equal(document.querySelector('textarea'), null)
  await click('SUPERVISOR.md')
  assert.deepEqual(reads, [{ target: 'memory' }, { target: 'supervisor' }])
  assert.equal(document.querySelector('textarea')?.value, 'supervisor brief')
  await input(document.querySelector('textarea')!, 'supervisor draft')
  await act(async () => pending.resolve({ ok: true, value: { content: 'memory brief' } }))
  assert.equal(document.querySelector('textarea')?.getAttribute('aria-label'), 'supervisor/SUPERVISOR.md')
  assert.equal(document.querySelector('textarea')?.value, 'supervisor draft')
  await click(zh.revert)
  assert.equal(document.querySelector('textarea')?.value, 'supervisor brief')
})

test('embedded fork retains one real Session target, switches on refresh and keeps parent controls separate', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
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
  const released: string[] = []
  const snapshot = { ...view(), forkId: 'vibe-observer-1',
    waitingForUser: '请确认是否批准', quotaPause: 'main', retryAt: Date.now() + 65_000, suggestion: '补一条例子', updatedAt: 12,
    timeline: [
      { kind: 'observation', text: '首次观察\n二\n三\n四', at: 5 }, { kind: 'user', text: '私下问问', at: 6 },
      { kind: 'reply', text: '私下回复', at: 7 }, { kind: 'error', text: '工具出错', at: 8 },
      { kind: 'observation', text: '最近观察', at: 9 }, { kind: 'suggestion', text: '旧建议', at: 10 },
      { kind: 'suggestion', text: '补一条例子', at: 12 }, { kind: 'wait', text: '请确认是否批准', at: 13 },
    ],
  }
  const api = { async supervise(input: SupervisorInput) {
    calls.push(input)
    if (input.drafting !== undefined) snapshot.drafting = input.drafting
    if (input.auto !== undefined) snapshot.auto = input.auto
    if (input.action === 'stop' || input.action === 'start') snapshot.enabled = input.action === 'start'
    if (input.action === 'refresh') snapshot.forkId = 'vibe-observer-2'
    if (input.action === 'clear') snapshot.timeline = []
    return { ok: true, value: structuredClone(snapshot) }
  } }
  const slots = new Map()
  const tabs: { id: string; kind: string }[] = []
  let type, shown = false
  const sid = 'test-session'
  const remote = { dshMemoryRemote: api, $mount: async () => () => {} }
  const drafts = new Map([['vibe-observer-1', '私聊草稿']])
  assert.ok(client.inject.includes('sessions'))
  const sessions = {
    list: { getSnapshot: () => ({ byId: { [snapshot.forkId]: {} } }) },
    retain(id, options) {
      assert.equal(options.facets.conversation, true)
      assert.equal(id, snapshot.forkId)
      return { sessionId: id, release: () => released.push(id),
        ready: Promise.resolve({ session: { getSnapshot: () => ({ openState: 'open' }) } }) }
    },
    scope: id => id,
  }
  const conversation = { input: { for: id => ({
    state: { getSnapshot: () => ({ phase: 'plain', draft: drafts.get(id), attachmentIds: [] }) },
    setDraft: text => drafts.set(id, text),
  }) } }
  client.apply({
    remote, inject: (_, fn) => fn({ remote }), effect: fn => { cleanup.push(fn()) },
    get: key => key === 'sessions' ? sessions : key === 'conversation' ? conversation : undefined,
    get sessions() { throw new Error('use get() or declare in client.inject') },
    get conversation() { throw new Error('cannot get property "conversation" without inject') },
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
  panel.SessionProvider = ({ session, children }) => h('div', { 'data-fork': session.sessionId }, children)
  panel.renderSlot = name => {
    assert.equal(page.children[name].scope, 'session')
    return h(slots.get(name).component, { renderFactorySlot(factory, options) {
      assert.equal(factory, 'conversation.content')
      assert.equal(options.hero, false)
      assert.equal(options.variant, 'embedded')
      return h('div', { 'data-native': factory })
    } })
  }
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
  assert.ok(document.querySelector('[data-fork="vibe-observer-1"] [data-native]'))
  assert.doesNotMatch(document.querySelector('section')!.textContent!, /首次观察|私下回复|旧建议/)
  assert.equal(document.querySelector('textarea'), null)
  assert.equal(document.querySelectorAll('.sv-suggestion').length, 1)
  assert.equal(document.querySelector('.dsh-mem-ghost'), null)
  const click = (label: string) => act(async () => [...document.querySelectorAll('button')].find(b => b.textContent === label)!.click())
  assert.equal(document.querySelectorAll('[role=switch]').length, 1)
  await click('checkNow')
  assert.equal(document.querySelectorAll('[data-fork]').length, 1)
  assert.ok(document.querySelector('[data-fork="vibe-observer-2"] [data-native]'))
  assert.deepEqual(released, ['vibe-observer-1'])
  assert.equal(drafts.get('vibe-observer-2'), '私聊草稿')
  assert.equal(input.draft, '')
  assert.equal(document.querySelector('[role=timer]')!.textContent, 'retryTime 01:05')
  await act(async () => t.mock.timers.tick(1000))
  assert.equal(document.querySelector('[role=timer]')!.textContent, 'retryTime 01:04')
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
  assert.equal(calls.some(c => c.action === 'ask'), false)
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
  await click('stop')
  assert.deepEqual(released, ['vibe-observer-1', 'vibe-observer-2'])
  assert.equal(document.querySelectorAll('.sv-intro li').length, 3)
  assert.equal(document.querySelector('.sv-intro [role=switch]'), null)
  await click('start')
  assert.equal(calls.at(-1)?.action, 'start')
  assert.ok(document.querySelector('[data-fork="vibe-observer-2"] [data-native]'))
})

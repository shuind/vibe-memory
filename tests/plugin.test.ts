import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import pluginDefault, { apply, inject } from '../src/entries/index.ts'
import MemoryPreferences from '../src/entries/preferences.ts'
import { registerMemoryCommand } from '../src/runtime/commands.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mem-plugin-'))
  tempDirs.push(dir)
  return dir
}

let prevDshHome: string | undefined
let prevVibeConfig: string | undefined
afterEach(() => {
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
  if (prevVibeConfig === undefined) delete process.env.VIBE_MEMORY_CONFIG
  else process.env.VIBE_MEMORY_CONFIG = prevVibeConfig
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('DSH plugin wiring (zero prompt injection, 2 foreground tools, /memory command)', () => {
  it('registers ONLY recall and deeprecall and never touches systemPrompt', async () => {
    const root = makeTempDir()
    prevDshHome = process.env.DSH_HOME
    prevVibeConfig = process.env.VIBE_MEMORY_CONFIG
    process.env.DSH_HOME = path.join(root, 'empty-dsh')
    process.env.VIBE_MEMORY_CONFIG = path.join(root, 'nonexistent-config.json')
    const registeredTools: ToolDefinition[] = []
    const registeredCommands: string[] = []
    let promptSectionCalls = 0
    const cleanups: Array<() => void | Promise<void>> = []

    const fakeCtx = {
      get(key: string) {
        if (key === 'tools') {
          return {
            register(tool: ToolDefinition) {
              registeredTools.push(tool)
              return () => {}
            },
          }
        }
        if (key === 'commands') {
          return {
            register(def: { name: string }) {
              registeredCommands.push(def.name)
              return () => {}
            },
          }
        }
        if (key === 'systemPrompt') {
          return {
            section() {
              promptSectionCalls++
              return () => {}
            },
          }
        }
        if (key === 'dshMemoryPreferences') {
          return {
            current: () => normalizeMemorySettings({ rootDir: root, autoMaintain: false }),
          }
        }
        return undefined
      },
      effect(fn: () => () => void | Promise<void>) {
        cleanups.push(fn())
      },
      logger: { warn() {} },
    } as unknown as Context

    apply(fakeCtx)
    try {
      expect(Array.isArray(inject)).toBe(true)
      expect(inject).toEqual(['tools'])
      expect(registeredTools.map(t => t.name).sort()).toEqual(['deeprecall', 'recall'])
      expect(registeredCommands).toEqual(['memory'])
      expect(promptSectionCalls).toBe(0)
    } finally {
      for (const cleanup of cleanups) await cleanup()
    }
  })

  it('supports /memory status and /memory export for clean pure-dialogue sharing', async () => {
    const root = makeTempDir()
    const settings = normalizeMemorySettings({ rootDir: root, autoMaintain: false })
    const header = { id: 'live-1' as SessionId, createdAt: 1_700_000_000_000, cwd: root, isSeeded: false } as SessionHeader
    const events = [
      {
        seq: 0,
        type: 'user/message',
        time: 1_700_000_001_000,
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '把刚才的讨论整理发给 Gemini' }] },
      },
      {
        seq: 1,
        type: 'assistant/message',
        time: 1_700_000_002_000,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'internal thoughts' },
              { type: 'text', text: '好的，已经导出纯净对话原文。' },
            ],
          },
        },
      },
    ] as unknown as SessionEvent[]

    const runtime = new MemoryRuntime({
      getSettings: () => settings,
      getSessionQuery: () => ({
        async listSessions() {
          return [{ header, live: true, persisted: true }]
        },
        async readSession() {
          return { session: header, inheritedEventCount: 0 as never, events }
        },
        async readTitle() {
          return { title: '架构讨论' }
        },
      }),
    })

    let handler: ((inv: {
      commandId: string
      agent: Agent
      rawInput: string
      signal: AbortSignal
    }) => Promise<{ kind: string; text?: string }>) | undefined

    const cmdCtx = {
      get(key: string) {
        if (key === 'commands') {
          return {
            register(def: { handler: typeof handler }) {
              handler = def.handler
              return () => {}
            },
          }
        }
        return undefined
      },
    } as unknown as Context

    const disposeCmd = registerMemoryCommand(cmdCtx, runtime)
    try {
      const fakeAgent = { id: 'live-1', session: { header } } as unknown as Agent
      const statusRes = await handler!({
        commandId: 'c1',
        agent: fakeAgent,
        rawInput: 'status',
        signal: new AbortController().signal,
      })
      expect(statusRes.kind).toBe('success')
      expect(statusRes.text).toContain('MEMORY.md')

      const exportRes = await handler!({
        commandId: 'c2',
        agent: fakeAgent,
        rawInput: 'export',
        signal: new AbortController().signal,
      })
      expect(exportRes.kind).toBe('success')
      const exportedPath = exportRes.text!.split(/\r?\n/).pop()!.trim()
      expect(fs.existsSync(exportedPath)).toBe(true)
      const content = fs.readFileSync(exportedPath, 'utf8')
      expect(content).toContain('【用户 · 1】')
      expect(content).toContain('把刚才的讨论整理发给 Gemini')
      expect(content).not.toContain('internal thoughts')
    } finally {
      disposeCmd()
      await runtime.dispose()
    }
  })

  it('registers space workspace in DSH sidebar and auto-adopts any session opened in that space directory', async () => {
    const root = makeTempDir()
    prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = path.join(root, 'empty-dsh')
    const createdWorkspaces: Array<{ path: string; title?: string }> = []
    let adoptedId: string | undefined

    const fakeCtx = {
      get(key: string) {
        if (key === 'workspaceRegistry') {
          return {
            async create(p: string, title?: string) {
              createdWorkspaces.push({ path: p, ...(title !== undefined ? { title } : {}) })
            },
          }
        }
        return undefined
      },
    } as unknown as Context

    const settings = normalizeMemorySettings({ rootDir: root, autoMaintain: false })
    const runtime = new MemoryRuntime({
      ctx: fakeCtx,
      getSettings: () => settings,
      createMaintainer: ({ paths }) => ({
        spaceId: paths.id,
        getSessionId: () => adoptedId,
        isRunning: () => false,
        adoptAgent(agent) {
          adoptedId = String(agent.id)
        },
        async runTurn() {
          return { sessionId: adoptedId ?? 's', reply: '' }
        },
        async resetSession() {},
        async dispose() {},
      }),
    })

    try {
      await runtime.ensureWorkspacesRegistered()
      expect(createdWorkspaces).toHaveLength(1)
      expect(createdWorkspaces[0]!.title).toBe('记忆 · 默认')

      const spaceDir = createdWorkspaces[0]!.path
      const adopted = runtime.adoptIfMaintainerAgent({
        id: 'user-clicked-session-1',
        session: { header: { cwd: spaceDir } },
      } as unknown as Agent)
      expect(adopted).toBe(true)
      expect(adoptedId).toBe('user-clicked-session-1')

      // Unrelated workspace session is NOT adopted.
      const unrelated = runtime.adoptIfMaintainerAgent({
        id: 'normal-code-session',
        session: { header: { cwd: 'C:/work/unrelated' } },
      } as unknown as Agent)
      expect(unrelated).toBe(false)
    } finally {
      await runtime.dispose()
    }
  })

  it('activates cleanly inside a real Cordis Context with preferences, DshMemoryRemote, and agent/created adoption', async () => {
    const root = makeTempDir()
    prevDshHome = process.env.DSH_HOME
    prevVibeConfig = process.env.VIBE_MEMORY_CONFIG
    process.env.DSH_HOME = path.join(root, 'empty-dsh')
    process.env.VIBE_MEMORY_CONFIG = path.join(root, 'nonexistent-config.json')
    const ctx = new Context()
    const registeredTools: string[] = []
    ctx.provide('tools' as never)
    ctx.set('tools' as never, {
      register(tool: ToolDefinition) {
        registeredTools.push(tool.name)
        return () => {}
      },
    } as never)
    ctx.provide('agents' as never)
    ctx.set('agents' as never, {
      list: () => [],
      get: () => undefined,
    } as never)
    const prefsFiber = ctx.plugin(MemoryPreferences, { rootDir: root, autoMaintain: false } as never)
    const mainFiber = ctx.plugin(pluginDefault)
    await prefsFiber
    await mainFiber
    await new Promise(resolve => setTimeout(resolve, 20))
    try {
      expect(registeredTools.sort()).toEqual(['deeprecall', 'recall'])
      expect(ctx.get('dshMemoryRemote' as never)).toBeDefined()
      const defaultDir = path.join(root, 'default')
      expect(fs.existsSync(path.join(defaultDir, 'MEMORY.md'))).toBe(true)

      // Emit a real Cordis `agent/created` event for a session opened inside `defaultDir`
      // and verify the maintainer prompt section + 3 tools + deny=['recall','deeprecall'] attach!
      const attachedSections: Array<{ name: string; text: string }> = []
      const attachedTools: string[] = []
      const restrictedDeny: string[] = []
      const fakeAgentCtx = {
        get(key: string) {
          if (key === 'systemPrompt') {
            return {
              section(sec: { name: string; text: string | (() => string) }) {
                attachedSections.push({
                  name: sec.name,
                  text: typeof sec.text === 'function' ? sec.text() : sec.text,
                })
                return () => {}
              },
            }
          }
          if (key === 'tools') {
            return {
              restrict(r: { deny?: string[] }) {
                if (r.deny) restrictedDeny.push(...r.deny)
                return () => {}
              },
              register(tool: ToolDefinition) {
                attachedTools.push(tool.name)
                return () => {}
              },
            }
          }
          return undefined
        },
      }
      const fakeAgent = {
        id: 'interactive-maintainer-1' as SessionId,
        session: { header: { cwd: defaultDir } },
        ctx: fakeAgentCtx,
      } as unknown as Agent

      await ctx.serial('agent/created' as never, { agent: fakeAgent, source: 'startup' } as never)
      // Zero system-prompt injection anywhere: every harness (including DSH) reads <space>/AGENTS.md natively!
      expect(attachedSections).toEqual([])
      expect(fs.existsSync(path.join(defaultDir, 'AGENTS.md'))).toBe(true)
      const agentsGuide = fs.readFileSync(path.join(defaultDir, 'AGENTS.md'), 'utf8')
      expect(agentsGuide).toContain('vibe-memory write-brief')
      expect(agentsGuide).toContain('memory_write_brief')
      expect(attachedTools.sort()).toEqual(['memory_dialogues', 'memory_sources', 'memory_write_brief'])
      expect(restrictedDeny.sort()).toEqual(['deeprecall', 'recall'])
    } finally {
      await mainFiber.dispose()
      await prefsFiber.dispose()
    }
  })
})

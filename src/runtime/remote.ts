/** Authenticated Host TypertRemoteService for @shuind/vibe-memory UI. */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { MEMORY_REMOTE_SERVICE, type SupervisorInput, type SupervisorView, type ListDialoguesInput, type ReadDialogueInput } from '../contracts/remote-schema.ts'
import type { MemorySettingsPatch } from '../contracts/types.ts'
import type { BriefTarget, MaintainerRole } from '../storage/space-fs.ts'
import type { MemoryRuntime } from './manager.ts'

export interface DshMemoryRemoteConfig {
  readonly runtime: MemoryRuntime
}

export class DshMemoryRemote extends TypertRemoteService {
  private readonly runtime: MemoryRuntime

  constructor(ctx: Context, config: DshMemoryRemoteConfig) {
    super(ctx, MEMORY_REMOTE_SERVICE)
    this.runtime = config.runtime
  }

  private snapshotOverview() {
    const s = this.runtime.getEffectiveSettings()
    return {
      settings: {
        enabled: s.enabled,
        autoMaintain: s.autoMaintain,
        injectMode: s.injectMode,
        syncIntervalMinutes: s.syncIntervalMinutes,
        maintainIntervalMinutes: s.maintainIntervalMinutes,
        maintainSchedule: s.maintainSchedule,
        maintainTimes: [...s.maintainTimes],
        idleThresholdMinutes: s.idleThresholdMinutes,
      },
      status: this.runtime.getStatus(),
    }
  }

  async overview() {
    return this.snapshotOverview()
  }

  async modelCatalog() {
    return this.runtime.modelCatalog()
  }

  async modelEfforts(input: { provider: string; model: string }) {
    return this.runtime.modelEfforts(input)
  }

  async updateSettings(input: MemorySettingsPatch) {
    await this.runtime.updateSettings(input)
    return this.snapshotOverview()
  }

  async readMemory() {
    const res = this.runtime.recall()
    return {
      memory: res.memory,
      tokens: res.tokens,
      limit: res.limit,
    }
  }

  async saveMemory(input: { content: string }) {
    return this.runtime.saveMemoryManual(input.content)
  }

  async readBrief(input: { target: BriefTarget }) {
    return this.runtime.readBrief(input.target)
  }

  async listDocuments() {
    return { items: this.runtime.listDocuments() }
  }

  async readDocument(input: { path: string }) {
    return this.runtime.readDocument(input.path)
  }

  async saveBrief(input: { target: BriefTarget; content: string; expectedContent?: string }) {
    return this.runtime.saveBrief(input.target, input.content, input.expectedContent)
  }

  async sync() {
    const { errors } = await this.runtime.sync()
    return errors.length ? { ok: false, errors: errors.slice(0, 5).map(error => error.slice(0, 300)) } : { ok: true }
  }

  async maintainNow() {
    const res = await this.runtime.maintain({ manual: true })
    return {
      ran: res.ran,
      ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
      ...(res.reply !== undefined ? { reply: res.reply } : {}),
      syncedCount: res.sync.totalIngested,
    }
  }

  async studyNow(input: { topic?: string }) {
    const trimmedTopic = input.topic?.trim()
    const res = await this.runtime.study({
      manual: true,
      ...(trimmedTopic ? { topic: trimmedTopic } : {}),
    })
    return {
      ran: res.ran,
      ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
      ...(res.reply !== undefined ? { reply: res.reply } : {}),
    }
  }

  async resetSession(input: { role?: MaintainerRole }) {
    await this.runtime.resetMaintainerSession(input.role)
    return { ok: true }
  }

  async rollback(input: { snapshotId: number }) {
    const res = this.runtime.rollbackSnapshot(input.snapshotId)
    return { restoredId: res.restoredId, files: [...res.files] }
  }

  async toggleSource(input: { name: string; enabled: boolean }) {
    return { ok: this.runtime.setSourceEnabled(input.name, input.enabled) }
  }

  async removeSource(input: { name: string }) {
    return { ok: this.runtime.removeSource(input.name) }
  }

  async listDialogues(options: ListDialoguesInput) {
    return this.runtime.listDialoguePage(options)
  }

  async readDialogue({ sourceKey, ...options }: ReadDialogueInput) {
    return this.runtime.readDialogue(sourceKey, options)
  }

  async exportDialogue(input: { sourceKey: string }) {
    return this.runtime.exportDialogue(input.sourceKey)
  }

  async supervise(input: SupervisorInput): Promise<SupervisorView> {
    // The embedded Conversation subscribes to the actual fork. History stays on the host.
    const view = await this.runtime.supervise(input)
    return { ...view, history: [], timeline: [] }
  }
}

const REMOTE_METHODS = [
  'overview',
  'modelCatalog',
  'modelEfforts',
  'updateSettings',
  'readMemory',
  'saveMemory',
  'readBrief',
  'saveBrief',
  'listDocuments',
  'readDocument',
  'sync',
  'maintainNow',
  'studyNow',
  'resetSession',
  'rollback',
  'toggleSource',
  'removeSource',
  'listDialogues',
  'readDialogue',
  'exportDialogue',
  'supervise',
] as const

for (const methodName of REMOTE_METHODS) {
  const descriptor = Object.getOwnPropertyDescriptor(DshMemoryRemote.prototype, methodName)!
  const initializers: Array<(this: object) => void> = []
  const decorator = Remote(methodName) as unknown as (method: unknown, context: {
    kind: 'method'; name: string; static: false; private: false; addInitializer(initializer: (this: object) => void): void
  }) => void
  decorator(descriptor.value, {
    kind: 'method',
    name: methodName,
    static: false,
    private: false,
    addInitializer: fn => { initializers.push(fn) },
  })
  const receiver = Object.create(DshMemoryRemote.prototype) as object
  for (const fn of initializers) fn.call(receiver)
}

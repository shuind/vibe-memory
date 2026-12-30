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
        defaultSpace: s.defaultSpace,
        enabled: s.enabled,
        autoMaintain: s.autoMaintain,
        syncIntervalMinutes: s.syncIntervalMinutes,
        maintainIntervalMinutes: s.maintainIntervalMinutes,
        idleThresholdMinutes: s.idleThresholdMinutes,
      },
      spaces: this.runtime.listSpacesStatus(),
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

  async readMemory(input: { spaceId: string }) {
    const res = this.runtime.recall(undefined, input.spaceId)
    return {
      space: res.space,
      memory: res.memory,
      tokens: res.tokens,
      limit: res.limit,
    }
  }

  async saveMemory(input: { spaceId: string; content: string }) {
    return this.runtime.saveMemoryManual(input.spaceId, input.content)
  }

  async readBrief(input: { spaceId: string; target: BriefTarget }) {
    return this.runtime.readBrief(input.spaceId, input.target)
  }

  async listDocuments(input: { spaceId: string }) {
    return { items: this.runtime.listDocuments(input.spaceId) }
  }

  async readDocument(input: { spaceId: string; path: string }) {
    return this.runtime.readDocument(input.spaceId, input.path)
  }

  async saveBrief(input: { spaceId: string; target: BriefTarget; content: string; expectedContent?: string }) {
    return this.runtime.saveBrief(input.spaceId, input.target, input.content, input.expectedContent)
  }

  async syncSpace(input: { spaceId: string }) {
    const { errors } = await this.runtime.syncSpace(input.spaceId)
    return errors.length ? { ok: false, errors: errors.slice(0, 5).map(error => error.slice(0, 300)) } : { ok: true }
  }

  async maintainNow(input: { spaceId: string }) {
    const res = await this.runtime.maintainSpace(input.spaceId, { manual: true })
    return {
      space: res.space,
      ran: res.ran,
      ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
      ...(res.reply !== undefined ? { reply: res.reply } : {}),
      syncedCount: res.sync.totalIngested,
    }
  }

  async studyNow(input: { spaceId: string; topic?: string }) {
    const trimmedTopic = input.topic?.trim()
    const res = await this.runtime.studySpace(input.spaceId, {
      manual: true,
      ...(trimmedTopic ? { topic: trimmedTopic } : {}),
    })
    return {
      space: res.space,
      ran: res.ran,
      ...(res.sessionId !== undefined ? { sessionId: res.sessionId } : {}),
      ...(res.reply !== undefined ? { reply: res.reply } : {}),
    }
  }

  async resetSession(input: { spaceId: string; role?: MaintainerRole }) {
    await this.runtime.resetMaintainerSession(input.spaceId, input.role)
    return { ok: true }
  }

  async rollback(input: { spaceId: string; snapshotId: number }) {
    const res = this.runtime.rollbackSnapshot(input.spaceId, input.snapshotId)
    return { restoredId: res.restoredId, files: [...res.files] }
  }

  async toggleSource(input: { spaceId: string; name: string; enabled: boolean }) {
    return { ok: this.runtime.setSourceEnabled(input.spaceId, input.name, input.enabled) }
  }

  async removeSource(input: { spaceId: string; name: string }) {
    return { ok: this.runtime.removeSource(input.spaceId, input.name) }
  }

  async listDialogues({ spaceId, ...options }: ListDialoguesInput) {
    return this.runtime.listDialoguePage(spaceId, options)
  }

  async readDialogue({ spaceId, sourceKey, ...options }: ReadDialogueInput) {
    return this.runtime.readDialogue(spaceId, sourceKey, options)
  }

  async exportDialogue(input: { spaceId: string; sourceKey: string }) {
    return this.runtime.exportDialogue(input.spaceId, input.sourceKey)
  }

  async supervise(input: SupervisorInput): Promise<SupervisorView> {
    return this.runtime.supervise(input)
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
  'syncSpace',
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

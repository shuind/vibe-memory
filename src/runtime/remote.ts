/** Authenticated Host TypertRemoteService for @shuind/dsh-memory UI. */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { MEMORY_REMOTE_SERVICE, type SupervisorInput, type SupervisorView } from '../contracts/remote-schema.ts'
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

  async overview() {
    return { spaces: this.runtime.listSpacesStatus() }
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

  async syncSpace(input: { spaceId: string }) {
    await this.runtime.syncSpace(input.spaceId)
    return { ok: true }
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

  async resetSession(input: { spaceId: string }) {
    await this.runtime.resetMaintainerSession(input.spaceId)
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

  async listDialogues(input: { spaceId: string; harness?: string; query?: string; limit?: number }) {
    const items = this.runtime.listDialogues(input.spaceId, {
      ...(input.harness !== undefined ? { harness: input.harness } : {}),
      ...(input.query !== undefined ? { query: input.query } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    })
    return { items }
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
  'readMemory',
  'saveMemory',
  'syncSpace',
  'maintainNow',
  'resetSession',
  'rollback',
  'toggleSource',
  'removeSource',
  'listDialogues',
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

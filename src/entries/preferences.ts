/** Live profile-backed preferences service for @shuind/dsh-memory. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type z from '@deepseek-ai/schemastery'
import {
  MEMORY_SETTINGS_DEFAULTS,
  MEMORY_SETTINGS_SCHEMA,
  normalizeMemorySettings,
} from '../contracts/settings.ts'
import type { MemorySettings } from '../contracts/types.ts'

export const Config: z<MemorySettings, MemorySettings, 'volatile-defined'> =
  MEMORY_SETTINGS_SCHEMA.default(MEMORY_SETTINGS_DEFAULTS).volatile()

export default class MemoryPreferences extends Service {
  static Config = Config
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context, private readonly value: ReturnType<typeof Config>) {
    super(ctx, 'dshMemoryPreferences')
    ;(ctx as unknown as { on?: (event: string, listener: () => void) => void }).on?.('loader/volatile-update', () => {
      for (const listener of [...this.listeners]) listener()
    })
  }

  current(): MemorySettings {
    return normalizeMemorySettings(this.value.get())
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

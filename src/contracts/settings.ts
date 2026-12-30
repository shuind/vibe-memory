/** Configuration schema and defaults for @shuind/dsh-memory. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { MemoryInjectMode, MemorySettings } from './types.ts'
import { wakeModelSchema, type WakeModel } from './remote-schema.ts'
import {
  DEFAULT_MAINTAIN_SCHEDULE,
  DEFAULT_MAINTAIN_TIMES,
  normalizeMaintainSchedule,
  normalizeMaintainTimes,
  type MaintainScheduleMode,
} from './schedule.ts'

export const MEMORY_SETTINGS_NAMESPACE = 'dsh-memory' as const

export const MEMORY_SETTINGS_DEFAULTS: MemorySettings = {
  enabled: true,
  memoryTokenLimit: 300,
  autoMaintain: true,
  injectMode: 'off',
  syncIntervalMinutes: 5,
  idleThresholdMinutes: 20,
  maintainIntervalMinutes: 720,
  maintainSchedule: DEFAULT_MAINTAIN_SCHEDULE,
  maintainTimes: [...DEFAULT_MAINTAIN_TIMES],
  maxExportCacheBytes: 20 * 1024 * 1024,
}

const wakeModelSetting = z.union([z.const('session'), z.const('default'), z.object({
  provider: z.string().required(), model: z.string().required(), reasoningEffort: z.string(),
})]) as z<WakeModel>

const fields = {
  enabled: z.boolean().default(true),
  dir: z.string(),
  memoryTokenLimit: z.number().min(100).max(16000).default(MEMORY_SETTINGS_DEFAULTS.memoryTokenLimit),
  maintainerSessionId: z.string(),
  maintainerPreset: z.string(),
  maintainerProvider: z.string(),
  maintainerModel: z.string(),
  maintainerEffort: z.string(),
  memoryWakeModel: wakeModelSetting,
  supervisorWakeModel: wakeModelSetting,
  autoMaintain: z.boolean().default(true),
  injectMode: z.union([z.const('off'), z.const('index')]).default('off') as z<MemoryInjectMode>,
  syncIntervalMinutes: z.number().min(1).max(1440).default(5),
  idleThresholdMinutes: z.number().min(1).max(1440).default(20),
  maintainIntervalMinutes: z.number().min(5).max(10080).default(MEMORY_SETTINGS_DEFAULTS.maintainIntervalMinutes),
  maintainSchedule: z.union([z.const('interval'), z.const('times')]).default(DEFAULT_MAINTAIN_SCHEDULE) as z<MaintainScheduleMode>,
  maintainTimes: z.array(z.string()).default([...DEFAULT_MAINTAIN_TIMES]),
  maxExportCacheBytes: z.number().min(1024 * 1024).max(512 * 1024 * 1024).default(20 * 1024 * 1024),
}

export const MEMORY_SETTINGS_SCHEMA: z<MemorySettings> = z.object(fields)

/** Reject an unrecognized config rather than silently opening a different library. */
export function assertMemoryConfig(raw: unknown): asserts raw is Partial<MemorySettings> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Vibe Memory 配置必须是一个 JSON 对象。')
  }
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(fields, key)) throw new Error(`Vibe Memory 配置中存在未知字段：${key}`)
  }
  if ('dir' in raw && raw.dir !== undefined && (typeof raw.dir !== 'string' || !raw.dir.trim())) {
    throw new Error('Vibe Memory 配置中的 dir 必须为非空目录路径，使用默认目录请省略该字段。')
  }
}

export function normalizeMemorySettings(raw?: unknown): MemorySettings {
  const merged = raw ?? {}
  assertMemoryConfig(merged)
  const result: MemorySettings = {
    enabled: typeof merged.enabled === 'boolean' ? merged.enabled : true,
    memoryTokenLimit: clampInt(merged.memoryTokenLimit, 100, 16000, MEMORY_SETTINGS_DEFAULTS.memoryTokenLimit),
    autoMaintain: typeof merged.autoMaintain === 'boolean' ? merged.autoMaintain : true,
    injectMode: merged.injectMode === 'index' ? 'index' : 'off',
    syncIntervalMinutes: clampInt(merged.syncIntervalMinutes, 1, 1440, 5),
    idleThresholdMinutes: clampInt(merged.idleThresholdMinutes, 1, 1440, 20),
    maintainIntervalMinutes: clampInt(merged.maintainIntervalMinutes, 5, 10080, MEMORY_SETTINGS_DEFAULTS.maintainIntervalMinutes),
    maintainSchedule: normalizeMaintainSchedule(merged.maintainSchedule),
    maintainTimes: normalizeMaintainTimes(merged.maintainTimes),
    maxExportCacheBytes: clampInt(merged.maxExportCacheBytes, 1024 * 1024, 512 * 1024 * 1024, 20 * 1024 * 1024),
  }
  for (const key of ['dir', 'maintainerSessionId', 'maintainerPreset', 'maintainerProvider', 'maintainerModel', 'maintainerEffort'] as const) {
    const value = merged[key]
    if (typeof value === 'string' && value.trim()) result[key] = value.trim()
  }
  for (const key of ['memoryWakeModel', 'supervisorWakeModel'] as const) {
    if (merged[key] !== undefined) result[key] = wakeModelSchema.parse(merged[key])
  }
  return result
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

export function readHostSettings<T>(ctx: Context, ns: string): Partial<T> | undefined {
  const settings = ctx.get('settings') as {
    describe?: () => Array<{ ns: string; value?: unknown }> | { namespaces?: Array<{ ns: string; value?: unknown }> }
  } | undefined
  if (settings === undefined || typeof settings.describe !== 'function') return undefined
  try {
    const raw = settings.describe()
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.namespaces) ? raw.namespaces : []
    const entry = list.find(item => item.ns === ns)
    return entry?.value as Partial<T> | undefined
  } catch {
    return undefined
  }
}

/**
 * Read ONLY the explicit user-overridden fields of a host settings namespace (excluding Schema defaults).
 * `found: true` means `dsh-settings` owns the namespace, so `user === undefined` indicates zero user overrides.
 */
export function readHostUserSettings<T>(ctx: Context, ns: string): { found: boolean; user: Partial<T> | undefined } {
  const settings = ctx.get('settings') as {
    describe?: () => Array<{ ns: string; user?: unknown }> | { namespaces?: Array<{ ns: string; user?: unknown }> }
  } | undefined
  if (settings === undefined || typeof settings.describe !== 'function') return { found: false, user: undefined }
  try {
    const raw = settings.describe()
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.namespaces) ? raw.namespaces : []
    const entry = list.find(item => item.ns === ns)
    if (entry === undefined) return { found: false, user: undefined }
    const user = entry.user !== null && typeof entry.user === 'object' ? (entry.user as Partial<T>) : undefined
    return { found: true, user }
  } catch {
    return { found: false, user: undefined }
  }
}

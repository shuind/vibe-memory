/** Configuration schema and defaults for @shuind/dsh-memory. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { MemorySettings, MemorySpaceConfig } from './types.ts'
import { wakeModelSchema, type WakeModel } from './remote-schema.ts'

export const MEMORY_SETTINGS_NAMESPACE = 'dsh-memory' as const

export const DEFAULT_SPACE_CONFIG: MemorySpaceConfig = {
  id: 'default',
  label: '默认',
  workspacePrefixes: [],
  memoryTokenLimit: 300,
}

export const MEMORY_SETTINGS_DEFAULTS: MemorySettings = {
  enabled: true,
  rootDir: '',
  defaultSpace: 'default',
  autoMaintain: true,
  syncIntervalMinutes: 5,
  idleThresholdMinutes: 20,
  maintainIntervalMinutes: 720,
  maxExportCacheBytes: 20 * 1024 * 1024,
  spaces: [DEFAULT_SPACE_CONFIG],
}

const wakeModelSetting = z.union([z.const('session'), z.const('default'), z.object({
  provider: z.string().required(), model: z.string().required(), reasoningEffort: z.string(),
})]) as z<WakeModel>

export const MEMORY_SPACE_SCHEMA: z<MemorySpaceConfig> = z.object({
  id: z.string().default('default'),
  label: z.string().default('默认'),
  path: z.string().default(''),
  workspacePrefixes: z.array(z.string()).default([]),
  memoryTokenLimit: z.number().min(100).max(16000).default(300),
  maintainerSessionId: z.string().default(''),
  maintainerPreset: z.string().default(''),
  maintainerProvider: z.string().default(''),
  maintainerModel: z.string().default(''),
  maintainerEffort: z.string().default(''),
  memoryWakeModel: wakeModelSetting,
  supervisorWakeModel: wakeModelSetting,
})

export const MEMORY_SETTINGS_SCHEMA: z<MemorySettings> = z.object({
  enabled: z.boolean().default(true),
  rootDir: z.string().default(''),
  defaultSpace: z.string().default('default'),
  autoMaintain: z.boolean().default(true),
  syncIntervalMinutes: z.number().min(1).max(1440).default(5),
  idleThresholdMinutes: z.number().min(1).max(1440).default(20),
  maintainIntervalMinutes: z.number().min(5).max(10080).default(MEMORY_SETTINGS_DEFAULTS.maintainIntervalMinutes),
  maxExportCacheBytes: z.number().min(1024 * 1024).max(512 * 1024 * 1024).default(20 * 1024 * 1024),
  spaces: z.array(MEMORY_SPACE_SCHEMA).default([DEFAULT_SPACE_CONFIG]),
})

export function normalizeMemorySettings(raw?: unknown): MemorySettings {
  const obj = (raw !== null && typeof raw === 'object' ? raw : {}) as Partial<MemorySettings>
  const merged = {
    ...MEMORY_SETTINGS_DEFAULTS,
    ...obj,
  }
  const rawSpaces = Array.isArray(merged.spaces) && merged.spaces.length > 0
    ? merged.spaces
    : [DEFAULT_SPACE_CONFIG]
  const seen = new Set<string>()
  const spaces: MemorySpaceConfig[] = []
  for (const item of rawSpaces) {
    const id = sanitizeSpaceId(item?.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    spaces.push({
      id,
      label: typeof item?.label === 'string' && item.label.trim().length > 0 ? item.label.trim() : id,
      ...(typeof item?.path === 'string' && item.path.trim().length > 0 ? { path: item.path.trim() } : {}),
      workspacePrefixes: Array.isArray(item?.workspacePrefixes)
        ? (item.workspacePrefixes as unknown[])
            .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
            .map(p => p.trim())
        : [],
      memoryTokenLimit: clampInt(item?.memoryTokenLimit, 100, 16000, 300),
      ...(item?.memoryWakeModel !== undefined ? { memoryWakeModel: wakeModelSchema.parse(item.memoryWakeModel) } : {}),
      ...(item?.supervisorWakeModel !== undefined ? { supervisorWakeModel: wakeModelSchema.parse(item.supervisorWakeModel) } : {}),
      ...(typeof item?.maintainerSessionId === 'string' && item.maintainerSessionId.trim().length > 0
        ? { maintainerSessionId: item.maintainerSessionId.trim() }
        : {}),
      ...(typeof item?.maintainerPreset === 'string' && item.maintainerPreset.trim().length > 0
        ? { maintainerPreset: item.maintainerPreset.trim() }
        : {}),
      ...(typeof item?.maintainerProvider === 'string' && item.maintainerProvider.trim().length > 0
        ? { maintainerProvider: item.maintainerProvider.trim() }
        : {}),
      ...(typeof item?.maintainerModel === 'string' && item.maintainerModel.trim().length > 0
        ? { maintainerModel: item.maintainerModel.trim() }
        : {}),
      ...(typeof item?.maintainerEffort === 'string' && item.maintainerEffort.trim().length > 0
        ? { maintainerEffort: item.maintainerEffort.trim() }
        : {}),
    })
  }
  if (spaces.length === 0) spaces.push(DEFAULT_SPACE_CONFIG)
  const defaultSpace = spaces.some(s => s.id === merged.defaultSpace)
    ? merged.defaultSpace
    : spaces[0]!.id
  return {
    enabled: typeof merged.enabled === 'boolean' ? merged.enabled : true,
    rootDir: typeof merged.rootDir === 'string' ? merged.rootDir.trim() : '',
    defaultSpace,
    autoMaintain: typeof merged.autoMaintain === 'boolean' ? merged.autoMaintain : true,
    syncIntervalMinutes: clampInt(merged.syncIntervalMinutes, 1, 1440, 5),
    idleThresholdMinutes: clampInt(merged.idleThresholdMinutes, 1, 1440, 20),
    maintainIntervalMinutes: clampInt(merged.maintainIntervalMinutes, 5, 10080, MEMORY_SETTINGS_DEFAULTS.maintainIntervalMinutes),
    maxExportCacheBytes: clampInt(merged.maxExportCacheBytes, 1024 * 1024, 512 * 1024 * 1024, 20 * 1024 * 1024),
    spaces,
  }
}

export function sanitizeSpaceId(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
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

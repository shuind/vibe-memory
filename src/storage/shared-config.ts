/** One shared library configuration for the DSH host and standalone CLI. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assertMemoryConfig, MEMORY_SETTINGS_DEFAULTS, normalizeMemorySettings } from '../contracts/settings.ts'
import type { MemorySettings, MemorySettingsPatch } from '../contracts/types.ts'

export function expandHome(input: string): string {
  if (input === '~') return os.homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2))
  }
  return input
}

export function resolveDshHomeDir(): string {
  const fromEnv = process.env.DSH_HOME?.trim()
  if (fromEnv) return path.resolve(expandHome(fromEnv))
  return path.join(os.homedir(), '.dsh')
}

export function resolveVibeMemoryHomeDir(): string {
  const fromEnv = process.env.VIBE_MEMORY_HOME?.trim()
  if (fromEnv) return path.resolve(expandHome(fromEnv))
  return path.join(os.homedir(), '.vibe-memory')
}

export function resolveSharedConfigPath(): string {
  const fromEnv = process.env.VIBE_MEMORY_CONFIG?.trim()
  if (fromEnv) return path.resolve(expandHome(fromEnv))
  return path.join(resolveVibeMemoryHomeDir(), 'config.json')
}

export function resolveDefaultMemoriesRoot(): string {
  const envRoot = process.env.VIBE_MEMORY_ROOT?.trim()
  return envRoot ? path.resolve(expandHome(envRoot)) : path.join(resolveVibeMemoryHomeDir(), 'memory')
}

export function readSharedConfigRaw(configPath = resolveSharedConfigPath()): Partial<MemorySettings> | undefined {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    assertMemoryConfig(raw)
    return raw
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`无法读取 ${configPath}：${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

export function loadStandaloneSettings(configPath = resolveSharedConfigPath()): MemorySettings {
  return normalizeMemorySettings(readSharedConfigRaw(configPath))
}

function sameSettingValue(a: unknown, b: unknown): boolean {
  return a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]))
}

export function mergeWithSharedConfig(
  hostSettings: Partial<MemorySettings> | undefined,
  options?: { explicitHost?: boolean; configPath?: string },
): MemorySettings {
  const shared = readSharedConfigRaw(options?.configPath)
  if (!hostSettings) return normalizeMemorySettings(shared)
  assertMemoryConfig(hostSettings)
  const merged: Record<string, unknown> = { ...shared }
  for (const key of Object.keys(hostSettings) as (keyof MemorySettings)[]) {
    const value = hostSettings[key]
    if (value === undefined || (typeof value === 'string' && !value.trim())) continue
    // A materialized schema default is not a profile override, even for array-valued settings.
    if (!options?.explicitHost && sameSettingValue(value, MEMORY_SETTINGS_DEFAULTS[key])) continue
    merged[key] = value
  }
  return normalizeMemorySettings(merged)
}

export function writeSharedConfigIfMissing(settings?: MemorySettings, configPath = resolveSharedConfigPath()): boolean {
  if (readSharedConfigRaw(configPath) !== undefined) return false
  const normalized = normalizeMemorySettings(settings)
  // Keep init small and never pin a temporary VIBE_MEMORY_ROOT override in the shared file.
  const payload: Record<string, unknown> = { memoryTokenLimit: normalized.memoryTokenLimit }
  for (const key of Object.keys(normalized) as (keyof MemorySettings)[]) {
    if (!sameSettingValue(normalized[key], MEMORY_SETTINGS_DEFAULTS[key])) payload[key] = normalized[key]
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, { flag: 'wx' })
  return true
}

const PATCH_KEYS = [
  'enabled', 'autoMaintain', 'injectMode', 'syncIntervalMinutes', 'maintainIntervalMinutes',
  'maintainSchedule', 'maintainTimes', 'idleThresholdMinutes', 'memoryTokenLimit', 'memoryWakeModel', 'supervisorWakeModel',
] as const

/** Persist only changed settings, not the rest of the current host profile. */
export function writeSharedConfigPatch(
  patch: MemorySettingsPatch,
  current: MemorySettings,
  configPath = resolveSharedConfigPath(),
): void {
  const next: Record<string, unknown> = { ...readSharedConfigRaw(configPath) }
  const normalized = normalizeMemorySettings({ ...current, ...patch })
  for (const key of PATCH_KEYS) if (patch[key] !== undefined) next[key] = normalized[key]
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const tmp = `${configPath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`)
  try {
    fs.renameSync(tmp, configPath)
  } catch (error) {
    fs.rmSync(tmp, { force: true })
    throw error
  }
}

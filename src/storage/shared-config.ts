/**
 * Cross-harness shared configuration (`~/.vibe-memory/config.json`) with seamless
 * fallback to existing `~/.dsh/memories` so DSH, Codex, Claude Code, Antigravity,
 * Pi, and standalone CLI all operate on the exact same memory spaces.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_SPACE_CONFIG,
  MEMORY_SETTINGS_DEFAULTS,
  normalizeMemorySettings,
  sanitizeSpaceId,
} from '../contracts/settings.ts'
import type { MemorySettings, MemorySettingsPatch, MemorySpaceConfig } from '../contracts/types.ts'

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

/**
 * Default memories root when neither `VIBE_MEMORY_ROOT` nor `config.rootDir` is set:
 * reuse `~/.dsh/memories` automatically if it already exists on disk (zero migration
 * for existing DSH users), otherwise use `~/.vibe-memory/memories`.
 */
export function resolveDefaultMemoriesRoot(): string {
  const envRoot = process.env.VIBE_MEMORY_ROOT?.trim()
  if (envRoot) return path.resolve(expandHome(envRoot))
  const dshMemories = path.join(resolveDshHomeDir(), 'memories')
  if (fs.existsSync(dshMemories)) return dshMemories
  return path.join(resolveVibeMemoryHomeDir(), 'memories')
}

export function readSharedConfigRaw(configPath = resolveSharedConfigPath()): Partial<MemorySettings> | undefined {
  if (!fs.existsSync(configPath)) return undefined
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as unknown
    if (parsed !== null && typeof parsed === 'object') {
      return parsed as Partial<MemorySettings>
    }
  } catch {
    // Ignore malformed external config and fall back to defaults.
  }
  return undefined
}

export function loadStandaloneSettings(configPath = resolveSharedConfigPath()): MemorySettings {
  return normalizeMemorySettings(readSharedConfigRaw(configPath))
}

function isUntouchedDefaultSpaces(spaces: MemorySettings['spaces'] | undefined): boolean {
  if (!Array.isArray(spaces) || spaces.length !== 1) return false
  const only = spaces[0]!
  return only.id === 'default'
    && !only.path
    && (only.workspacePrefixes?.length ?? 0) === 0
    && ((only.memoryTokenLimit ?? 300) === 300 || only.memoryTokenLimit === 1000)
    && !only.maintainerSessionId
    && !only.maintainerModel
    && !only.memoryWakeModel && !only.supervisorWakeModel
}

const MERGE_SCALAR_KEYS = [
  'enabled',
  'defaultSpace',
  'autoMaintain',
  'syncIntervalMinutes',
  'idleThresholdMinutes',
  'maintainIntervalMinutes',
  'maxExportCacheBytes',
] as const

function mergeSpacesWithShared(
  sharedSpaces: readonly Partial<MemorySpaceConfig>[] | undefined,
  hostSpaces: readonly Partial<MemorySpaceConfig>[] | undefined,
  explicitHost: boolean,
): Partial<MemorySpaceConfig>[] | undefined {
  if (!Array.isArray(sharedSpaces) || sharedSpaces.length === 0) {
    return Array.isArray(hostSpaces) ? [...hostSpaces] : undefined
  }
  if (!Array.isArray(hostSpaces) || hostSpaces.length === 0 || (!explicitHost && isUntouchedDefaultSpaces(hostSpaces as MemorySpaceConfig[]))) {
    return [...sharedSpaces]
  }
  const sharedById = new Map<string, Partial<MemorySpaceConfig>>()
  for (const item of sharedSpaces) {
    const id = sanitizeSpaceId(item?.id)
    if (id) sharedById.set(id, item)
  }
  return hostSpaces.map(hs => {
    const id = sanitizeSpaceId(hs?.id)
    const ss = id ? sharedById.get(id) : undefined
    if (!ss) return hs
    const hostLimit = hs?.memoryTokenLimit
    const sharedLimit = ss.memoryTokenLimit
    const pickSharedLimit = sharedLimit !== undefined
      && (hostLimit === undefined || (!explicitHost && hostLimit === DEFAULT_SPACE_CONFIG.memoryTokenLimit))
    return {
      ...ss,
      ...hs,
      ...(!hs?.path && ss.path ? { path: ss.path } : {}),
      ...((!hs?.workspacePrefixes || hs.workspacePrefixes.length === 0) && ss.workspacePrefixes?.length
        ? { workspacePrefixes: ss.workspacePrefixes }
        : {}),
      ...(pickSharedLimit ? { memoryTokenLimit: sharedLimit } : {}),
    }
  })
}

export function mergeWithSharedConfig(
  hostSettings: Partial<MemorySettings> | undefined,
  options?: { explicitHost?: boolean; configPath?: string },
): MemorySettings {
  const shared = readSharedConfigRaw(options?.configPath)
  if (shared === undefined) return normalizeMemorySettings(hostSettings)
  if (hostSettings === undefined) return normalizeMemorySettings(shared)
  const explicitHost = options?.explicitHost === true
  const mergedScalars: Record<string, unknown> = {}
  for (const key of MERGE_SCALAR_KEYS) {
    const hVal = hostSettings[key]
    const sVal = shared[key]
    if (hVal === undefined) {
      if (sVal !== undefined) mergedScalars[key] = sVal
    } else if (sVal !== undefined && !explicitHost && hVal === MEMORY_SETTINGS_DEFAULTS[key]) {
      // Schema-filled default on a normalized host object must never clobber an explicit shared config value.
      mergedScalars[key] = sVal
    } else {
      mergedScalars[key] = hVal
    }
  }
  const hostRoot = typeof hostSettings.rootDir === 'string' && hostSettings.rootDir.trim().length > 0
    ? hostSettings.rootDir
    : undefined
  const mergedSpaces = mergeSpacesWithShared(shared.spaces, hostSettings.spaces, explicitHost)
  return normalizeMemorySettings({
    ...shared,
    ...hostSettings,
    ...mergedScalars,
    ...(hostRoot !== undefined ? { rootDir: hostRoot } : shared.rootDir ? { rootDir: shared.rootDir } : {}),
    ...(mergedSpaces !== undefined ? { spaces: mergedSpaces } : {}),
  })
}

export function writeSharedConfigIfMissing(settings?: MemorySettings, configPath = resolveSharedConfigPath()): boolean {
  if (fs.existsSync(configPath)) return false
  const resolved = settings ?? loadStandaloneSettings(configPath)
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const payload = {
    rootDir: resolved.rootDir || resolveDefaultMemoriesRoot(),
    defaultSpace: resolved.defaultSpace,
    spaces: resolved.spaces,
  }
  fs.writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return true
}

const SCALAR_KEYS = ['enabled', 'autoMaintain', 'syncIntervalMinutes', 'maintainIntervalMinutes', 'idleThresholdMinutes'] as const

export function spaceSettingsPatch(patch: MemorySettingsPatch) {
  return {
    ...(patch.memoryTokenLimit !== undefined ? { memoryTokenLimit: patch.memoryTokenLimit } : {}),
    ...(patch.memoryWakeModel !== undefined ? { memoryWakeModel: patch.memoryWakeModel } : {}),
    ...(patch.supervisorWakeModel !== undefined ? { supervisorWakeModel: patch.supervisorWakeModel } : {}),
  }
}

/**
 * Merge runtime-tunable settings into the shared config (`VIBE_MEMORY_CONFIG` or `~/.vibe-memory/config.json`).
 * Unrelated keys in the file are kept; model and token changes patch only the named space.
 */
export function writeSharedConfigPatch(
  patch: MemorySettingsPatch,
  current: MemorySettings,
  configPath = resolveSharedConfigPath(),
): void {
  const raw = (readSharedConfigRaw(configPath) ?? {}) as Record<string, unknown>
  const next: Record<string, unknown> = { ...raw }
  for (const key of SCALAR_KEYS) if (patch[key] !== undefined) next[key] = patch[key]
  const fields = spaceSettingsPatch(patch)
  if (Object.keys(fields).length) {
    const target = patch.spaceId ?? current.defaultSpace
    const spaces = Array.isArray(raw.spaces) && raw.spaces.length > 0
      ? (raw.spaces as Array<Record<string, unknown>>)
      : current.spaces.map(s => ({ ...s }) as Record<string, unknown>)
    if (!spaces.some(s => s.id === target)) {
      const known = current.spaces.find(s => s.id === target)
      if (known) spaces.push({ ...known })
    }
    next.spaces = spaces.map(s => s.id === target ? { ...s, ...fields } : s)
    if (!next.rootDir && current.rootDir) next.rootDir = current.rootDir
    if (!next.defaultSpace) next.defaultSpace = current.defaultSpace
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const tmp = `${configPath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, configPath)
}

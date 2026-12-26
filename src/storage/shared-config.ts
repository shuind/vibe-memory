/**
 * Cross-harness shared configuration (`~/.vibe-memory/config.json`) with seamless
 * fallback to existing `~/.dsh/memories` so DSH, Codex, Claude Code, Antigravity,
 * Pi, and standalone CLI all operate on the exact same memory spaces.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizeMemorySettings } from '../contracts/settings.ts'
import type { MemorySettings } from '../contracts/types.ts'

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
}

export function mergeWithSharedConfig(hostSettings: Partial<MemorySettings> | undefined): MemorySettings {
  const shared = readSharedConfigRaw()
  if (shared === undefined) return normalizeMemorySettings(hostSettings)
  if (hostSettings === undefined) return normalizeMemorySettings(shared)
  const hostRoot = typeof hostSettings.rootDir === 'string' && hostSettings.rootDir.trim().length > 0
    ? hostSettings.rootDir
    : undefined
  const useSharedSpaces = Array.isArray(shared.spaces) && shared.spaces.length > 0
    && (hostSettings.spaces === undefined || isUntouchedDefaultSpaces(hostSettings.spaces))
  return normalizeMemorySettings({
    ...shared,
    ...hostSettings,
    ...(hostRoot !== undefined ? { rootDir: hostRoot } : shared.rootDir ? { rootDir: shared.rootDir } : {}),
    ...(useSharedSpaces ? { spaces: shared.spaces } : {}),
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

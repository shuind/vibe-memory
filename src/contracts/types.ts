/** Core domain types for @shuind/dsh-memory. */

export type TabAdoption = 'tab' | 'tab-edited'

export interface DialogueTurn {
  readonly role: 'user' | 'assistant' | 'supervisor'
  readonly text: string
  /** The user sent this message, but the supervisor supplied its initial wording. */
  readonly adoption?: TabAdoption
  readonly timestamp?: number
}

export interface PureDialogueDocument {
  readonly sourceKey: string
  readonly harness: string
  readonly sessionId: string
  readonly title?: string
  readonly cwd?: string
  readonly rawPath?: string
  readonly startedAt?: number
  readonly updatedAt: number
  readonly turns: readonly DialogueTurn[]
}

export interface StoredDialogueMeta {
  readonly sourceKey: string
  readonly harness: string
  readonly sessionId: string
  readonly title: string
  readonly cwd: string
  readonly rawPath: string
  readonly startedAt: number
  readonly updatedAt: number
  readonly turnCount: number
  readonly rawChars: number
  readonly compressedBytes: number
  readonly watermark: string
  readonly ingestedAt: number
  readonly reviewedAt: number | null
  /** Contiguous reviewed prefix, also the zero-based offset of the next unread turn. */
  readonly reviewedTurns: number
}

export interface StoredDialogue extends StoredDialogueMeta {
  readonly turns: readonly DialogueTurn[]
}

export interface RegisteredSource {
  readonly name: string
  readonly scriptPath: string
  readonly command?: string
  readonly enabled: boolean
  readonly description?: string
  readonly registeredAt: number
  readonly lastRunAt: number | null
  readonly lastError: string | null
  readonly sessionCount: number
}

export interface SnapshotRecord {
  readonly id: number
  readonly reason: string
  readonly createdAt: number
  readonly files: readonly string[]
  readonly compressedBytes: number
}

export interface MemorySpaceConfig {
  id: string
  label: string
  path?: string
  workspacePrefixes: string[]
  memoryTokenLimit: number
  maintainerSessionId?: string
  maintainerPreset?: string
  maintainerProvider?: string
  maintainerModel?: string
  maintainerEffort?: string
}

export interface MemorySettings {
  enabled: boolean
  rootDir: string
  defaultSpace: string
  autoMaintain: boolean
  syncIntervalMinutes: number
  idleThresholdMinutes: number
  maintainIntervalMinutes: number
  maxExportCacheBytes: number
  spaces: MemorySpaceConfig[]
}

export interface MemorySpaceStatus {
  readonly id: string
  readonly label: string
  readonly dir: string
  readonly memoryPath: string
  readonly libraryDir: string
  readonly archiveDir: string
  readonly memoryTokens: number
  readonly memoryTokenLimit: number
  readonly memoryBytes: number
  readonly dialogueCount: number
  readonly unreviewedCount: number
  readonly dbBytes: number
  readonly totalCompressedBytes: number
  readonly totalRawChars: number
  readonly maintainerSessionId?: string
  readonly supervisorMaintainerSessionId?: string
  readonly maintainerRunning: boolean
  readonly memoryMaintainerDir: string
  readonly supervisorMaintainerDir: string
  readonly supervisorTokens: number
  readonly pendingPicksCount: number
  readonly sources: readonly RegisteredSource[]
  readonly snapshots: readonly SnapshotRecord[]
}

/** Runtime-tunable settings, editable from the settings page and persisted to the shared config. */
export interface MemorySettingsPatch {
  enabled?: boolean
  autoMaintain?: boolean
  syncIntervalMinutes?: number
  maintainIntervalMinutes?: number
  idleThresholdMinutes?: number
  /** With memoryTokenLimit: which space's index budget to change (defaults to defaultSpace). */
  spaceId?: string
  memoryTokenLimit?: number
}

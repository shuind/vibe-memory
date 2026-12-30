/** Core domain types for @shuind/dsh-memory. */
import type { RunSummary, WakeModel } from './remote-schema.ts'
import type { MaintainScheduleMode } from './schedule.ts'

export type TabAdoption = 'tab' | 'tab-edited'

export interface DialogueModel {
  readonly model: string
  readonly provider?: string
}

export interface DialogueQuote {
  /** Matched local dialogue sourceKey when pasted text came from an indexed assistant turn. */
  readonly sourceKey?: string
  /** 0-based turn index in the source dialogue. */
  readonly turn?: number
  /** Deterministic external wrapper label when not matched locally (e.g. 'chatgpt', 'agent-log'). */
  readonly external?: string
  /** Character count of the quoted block. */
  readonly chars: number
  /** Fraction of the user turn occupied by quoted content (0..1). */
  readonly ratio: number
  /** 0-based inclusive [startLine, endLine] range inside turn.text suitable for display folding. */
  readonly lineRange?: readonly [number, number]
}

export interface DialogueReference {
  readonly sourceKey: string
  readonly title?: string
  readonly turn?: number
}

export interface DialogueLink {
  readonly sourceKey: string
  readonly direction: 'incoming' | 'outgoing'
  readonly kind: 'quote' | 'reference' | 'continuation'
  readonly hops: 1 | 2
  readonly viaSourceKey?: string
  readonly fromTurn?: number
  readonly toTurn?: number
  readonly chars?: number
  readonly harness: string
  readonly title: string
  readonly updatedAt: number
  readonly lastModel?: DialogueModel
}

/** Bounds apply to the dialogue's updatedAt in milliseconds: [since, until). */
export interface DialogueFilters {
  model?: string
  provider?: string
  excludeSourceKeys?: readonly string[]
  since?: number
  until?: number
}

/** All indexed harnesses and model IDs, independent of the current page or filters. */
export interface DialogueFacets {
  readonly harnesses: readonly string[]
  readonly models: readonly string[]
}

export interface DialogueTurn {
  readonly role: 'user' | 'assistant' | 'supervisor'
  readonly text: string
  readonly model?: DialogueModel
  /** External input channel; missing on native DSH and older projections. */
  readonly origin?: 'manual' | 'automated' | 'unknown'
  /** The user sent this message, but the supervisor supplied its initial wording. */
  readonly adoption?: TabAdoption
  /** Detected pasted model output inside a user turn (in-DB match or known external wrapper). */
  readonly quoted?: DialogueQuote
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
  readonly lastModel?: DialogueModel
  readonly models?: readonly DialogueModel[]
  /** Explicit cross-conversation references emitted by an extractor (e.g. Antigravity @[conversation]). */
  readonly references?: readonly DialogueReference[]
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
  readonly lastModel?: DialogueModel
  readonly models?: readonly DialogueModel[]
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
  readonly lastDurationMs?: number
  readonly lastError: string | null
  readonly sessionCount: number
}

export type SnapshotFiles = Record<string, string | { base64: string }>

export interface SnapshotRecord {
  readonly id: number
  readonly reason: string
  readonly createdAt: number
  readonly files: readonly string[]
  readonly compressedBytes: number
}

export interface WakeModelSettings {
  memoryWakeModel?: WakeModel
  supervisorWakeModel?: WakeModel
}

export type MemoryInjectMode = 'off' | 'index'

export interface MemorySettings extends WakeModelSettings {
  enabled: boolean
  /** The library itself. Omit to use VIBE_MEMORY_ROOT or the default directory. */
  dir?: string
  memoryTokenLimit: number
  maintainerSessionId?: string
  maintainerPreset?: string
  maintainerProvider?: string
  maintainerModel?: string
  maintainerEffort?: string
  autoMaintain: boolean
  injectMode: MemoryInjectMode
  syncIntervalMinutes: number
  idleThresholdMinutes: number
  maintainIntervalMinutes: number
  maintainSchedule: MaintainScheduleMode
  maintainTimes: string[]
  maxExportCacheBytes: number
}

export interface MemoryStatus extends WakeModelSettings {
  readonly nativeCount?: number
  readonly runningRoles?: readonly ('memory' | 'supervisor')[]
  readonly lastMemoryRun?: RunSummary
  readonly lastSupervisorRun?: RunSummary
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
export interface MemorySettingsPatch extends WakeModelSettings {
  enabled?: boolean
  autoMaintain?: boolean
  injectMode?: MemoryInjectMode
  syncIntervalMinutes?: number
  maintainIntervalMinutes?: number
  maintainSchedule?: MaintainScheduleMode
  maintainTimes?: string[]
  idleThresholdMinutes?: number
  memoryTokenLimit?: number
}

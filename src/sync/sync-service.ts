/** Coordinates DSH native pure-dialogue sync + agent-registered external source scripts. */
import type { MemorySettings, MemorySpaceConfig } from '../contracts/types.ts'
import { resolveSpaceForCwd } from '../storage/space-fs.ts'
import type { MemorySqliteStore } from '../storage/sqlite-store.ts'
import { syncDshSessions, type SessionQueryLike } from './dsh-dialogue.ts'
import { syncDshSessionsFromDisk } from './dsh-disk.ts'
import { runRegisteredSourceScript, type ScriptRunResult } from './script-runner.ts'

export interface SpaceSyncSummary {
  readonly spaceId: string
  readonly dshIngested: number
  readonly dshSkipped: number
  readonly externalResults: readonly ScriptRunResult[]
  readonly totalIngested: number
  readonly errors: readonly string[]
}

export async function syncSpaceDialogues(options: {
  settings: MemorySettings
  space: MemorySpaceConfig
  spaceDir: string
  store: MemorySqliteStore
  sessionQuery?: SessionQueryLike
  signal?: AbortSignal
}): Promise<SpaceSyncSummary> {
  const { settings, space, spaceDir, store, sessionQuery, signal } = options
  const errors: string[] = []
  let dshIngested = 0
  let dshSkipped = 0

  if (sessionQuery !== undefined) {
    const res = await syncDshSessions(sessionQuery, store, {
      spaceCwdMatcher: cwd => resolveSpaceForCwd(settings, cwd).id === space.id,
      ...(signal !== undefined ? { signal } : {}),
    })
    dshIngested = res.ingested
    dshSkipped = res.skipped
    errors.push(...res.errors)
  } else {
    const res = syncDshSessionsFromDisk(store, {
      spaceCwdMatcher: cwd => resolveSpaceForCwd(settings, cwd).id === space.id,
      ...(signal !== undefined ? { signal } : {}),
    })
    dshIngested = res.ingested
    dshSkipped = res.skipped
    errors.push(...res.errors)
  }

  const externalResults: ScriptRunResult[] = []
  for (const source of store.listSources()) {
    if (!source.enabled) continue
    if (signal?.aborted) break
    const res = await runRegisteredSourceScript(source, spaceDir, store, {
      ...(signal !== undefined ? { signal } : {}),
    })
    externalResults.push(res)
    if (res.error) errors.push(`${source.name}: ${res.error}`)
  }

  const externalIngested = externalResults.reduce((sum, r) => sum + r.ingested, 0)
  return {
    spaceId: space.id,
    dshIngested,
    dshSkipped,
    externalResults,
    totalIngested: dshIngested + externalIngested,
    errors,
  }
}

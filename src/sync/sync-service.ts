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
  // Only the extractors run in parallel. Their results are ingested synchronously on the host.
  const sources = store.listSources().filter(s => s.enabled)
  const externalResults: ScriptRunResult[] = []
  let next = 0
  async function extract() {
    while (!signal?.aborted && next < sources.length) {
      const index = next++
      const source = sources[index]!
      try {
        externalResults[index] = await runRegisteredSourceScript(source, spaceDir, store, signal ? { signal } : {})
      } catch (error) {
        externalResults[index] = { source: source.name, skipped: 0, ingested: 0, error: String(error) }
      }
    }
  }
  const workers = Array.from({ length: Math.min(sources.length, 6) }, extract)
  const nativeOptions = {
    spaceCwdMatcher: (cwd: string | undefined) => resolveSpaceForCwd(settings, cwd).id === space.id,
    ...(signal ? { signal } : {}),
  }
  let dshIngested = 0
  let dshSkipped = 0
  try {
    const res = sessionQuery ? await syncDshSessions(sessionQuery, store, nativeOptions)
      : syncDshSessionsFromDisk(store, nativeOptions)
    dshIngested = res.ingested
    dshSkipped = res.skipped
    errors.push(...res.errors)
  } catch (error) {
    errors.push(`dsh: ${String(error)}`)
  }
  await Promise.all(workers)
  for (const res of externalResults) if (res.error) errors.push(`${res.source}: ${res.error}`)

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

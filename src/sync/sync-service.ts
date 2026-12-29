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
  /** Omit for a full refresh; an explicit name selects exactly one source. */
  harness?: string
  sessionQuery?: SessionQueryLike
  signal?: AbortSignal
}): Promise<SpaceSyncSummary> {
  const { settings, space, spaceDir, store, harness, sessionQuery, signal } = options
  if (store.readOnly) {
    return { spaceId: space.id, dshIngested: 0, dshSkipped: 0, externalResults: [], totalIngested: 0, errors: [] }
  }
  const errors: string[] = []
  // Extractors run in parallel; SQLite batches are committed synchronously on the host.
  const sources = harness === 'dsh' || signal?.aborted ? []
    : store.listSources().filter(s => s.enabled && (harness === undefined || s.name === harness))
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
  let dshIngested = 0
  let dshSkipped = 0
  if (!signal?.aborted && (harness === undefined || harness === 'dsh')) {
    const nativeOptions = {
      spaceCwdMatcher: (cwd: string | undefined) => resolveSpaceForCwd(settings, cwd).id === space.id,
      ...(signal ? { signal } : {}),
    }
    try {
      const res = sessionQuery ? await syncDshSessions(sessionQuery, store, nativeOptions)
        : syncDshSessionsFromDisk(store, nativeOptions)
      dshIngested = res.ingested
      dshSkipped = res.skipped
      errors.push(...res.errors)
    } catch (error) {
      errors.push(`dsh: ${String(error)}`)
    }
  }
  await Promise.all(workers)
  for (const res of externalResults) if (res.error) errors.push(`${res.source}: ${res.error}`)
  if (!signal?.aborted) {
    try { store.ensureProvenanceIndex() } catch {}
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

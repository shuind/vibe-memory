/**
 * Universal harness-agnostic CLI for `@shuind/vibe-memory`.
 *
 * Lets ANY coding harness (Codex, Claude Code, Antigravity, Pi, Cursor, DSH Freehand,
 * company internal CLI, or plain terminal) act as both a User and a Maintainer over the
 * exact same memory space directory and zstd-compressed SQLite store.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { manageSkills } from './install.ts'
import { serveMcp } from './mcp.ts'
import { timeBoundary } from '../storage/recall-query.ts'
import type { DialogueFilters } from '../contracts/types.ts'
import { buildMaintainerGuides } from '../agent/prompt.ts'
import {
  loadStandaloneSettings,
  resolveSharedConfigPath,
  writeSharedConfigIfMissing,
} from '../storage/shared-config.ts'
import {
  briefFileLabel,
  briefFilePath,
  captureSpaceSnapshotFiles,
  ensureSpaceLayout,
  MAINTAINER_ROLES,
  maintainerLayout,
  rebuildSpaceFiles,
  readBriefText,
  readMemoryText,
  resolveSpaceForCwd,
  resolveSpacePaths,
  restoreSpaceSnapshotFiles,
  syncAgentsGuideFile,
  writeBriefTextEnforced,
  writeExportCacheFile,
  type BriefTarget,
} from '../storage/space-fs.ts'
import {
  dialogueLabel,
  executeLocalDeepRecall,
  formatLocalDeepRecall,
} from '../storage/deep-recall.ts'
import {
  formatLibraryLocation,
  formatLibraryRecallBlocks,
  readLibraryIndex,
} from '../storage/library-index.ts'
import {
  formatDialogueRead,
  formatLocalStamp,
  formatPureDialogueText,
  formatRecentDialoguesWindow,
  MemorySqliteStore,
} from '../storage/sqlite-store.ts'
import { estimateTokens } from '../storage/tokens.ts'
import { runRegisteredSourceScript } from '../sync/script-runner.ts'
import { syncSpaceDialogues } from '../sync/sync-service.ts'

interface ParsedArgs {
  positionals: string[]
  flags: Map<string, string | boolean>
}

const BOOLEAN_FLAGS = new Set([
  'latest', 'dry-run', 'force', 'version', 'supervisor',
  'no-sync',
  'json',
  'all-recent',
  'unreviewed',
  'refresh-guide',
  'path-only',
  'help',
])

const FILTER_FLAGS = 'model provider exclude-session since until'
const READ_FLAGS = 'offset tail max-chars maxChars'
const COMMAND_FLAGS: Record<string, string> = {
  'install': 'harness dry-run force', doctor: 'harness dry-run force', uninstall: 'harness dry-run force',
  mcp: 'no-sync exclude-session', init: 'refresh-guide', spaces: '', rebuild: '',
  recall: `recent all-recent no-sync ${FILTER_FLAGS}`,
  deeprecall: `latest no-sync source-key sourceKey harness sort limit ${READ_FLAGS} ${FILTER_FLAGS}`,
  'write-brief': 'file reason target supervisor',
  'dialogues sync': 'harness', 'dialogues list': `harness sort unreviewed limit offset ${FILTER_FLAGS}`,
  'dialogues search': `harness limit ${FILTER_FLAGS}`, 'dialogues read': READ_FLAGS,
  'dialogues picks': 'limit', 'dialogues observations': 'unreviewed limit',
  'dialogues mark-reviewed': 'pick-users through-turns throughTurns', 'dialogues export': 'path-only',
  'sources list': '', 'sources register': 'command description', 'sources run': '',
  'sources toggle': '', 'sources remove': '', 'snapshots list': 'limit', 'snapshots rollback': '',
}

function validateFlags({ positionals, flags }: ParsedArgs) {
  const name = ['dialogues', 'sources', 'snapshots'].includes(positionals[0]!)
    ? positionals.slice(0, 2).join(' ') : positionals[0]!
  const allowed = new Set(`help json space cwd ${COMMAND_FLAGS[name] ?? ''}`.split(' '))
  for (const [key, value] of flags) {
    if (!allowed.has(key)) throw new Error(`Unknown option for ${name}: --${key}`)
    if (BOOLEAN_FLAGS.has(key)) {
      if (value !== true && !['true', 'false', '0', '1'].includes(String(value))) throw new Error(`Invalid boolean --${key}`)
    } else if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing value: --${key}`)
    if (key === 'sort' && value !== 'recent' && value !== 'longest') throw new Error('Expected --sort recent|longest')
    if (['offset', 'limit', 'recent', 'tail', 'max-chars', 'maxChars'].includes(key)
      && (!Number.isSafeInteger(Number(value)) || Number(value) < 0)) throw new Error(`Invalid number: --${key}`)
  }
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string | boolean>()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq !== -1) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1))
      } else {
        const key = arg.slice(2)
        if (BOOLEAN_FLAGS.has(key)) {
          flags.set(key, true)
        } else {
          const next = argv[i + 1]
          if (next !== undefined && !next.startsWith('--')) {
            flags.set(key, key === 'exclude-session' && flags.has(key) ? `${flags.get(key)},${next}` : next)
            i++
          } else {
            flags.set(key, true)
          }
        }
      }
    } else {
      positionals.push(arg)
    }
  }
  return { positionals, flags }
}

function flagStr(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key)
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function flagNum(flags: Map<string, string | boolean>, key: string): number | undefined {
  const s = flagStr(flags, key)
  if (s === undefined) return undefined
  const n = Number(s)
  return Number.isFinite(n) ? n : undefined
}

function flagBool(flags: Map<string, string | boolean>, key: string): boolean {
  const v = flags.get(key)
  return v === true || v === 'true' || v === '1'
}

/** Never infer self from the newest row. IDs are qualified by the harness to
 * avoid masking an unrelated conversation (or the requested parent in a fork). */
function dialogueFilters(flags: ParsedArgs['flags']): DialogueFilters {
  const model = flagStr(flags, 'model'), provider = flagStr(flags, 'provider')
  const from = flagStr(flags, 'since'), to = flagStr(flags, 'until')
  const since = from ? timeBoundary(from) : undefined, until = to ? timeBoundary(to) : undefined
  if (since !== undefined && until !== undefined && since >= until) throw new Error('since must precede until.')
  const exclude = new Set<string>()
  const env = process.env
  for (const raw of [flagStr(flags, 'exclude-session'), env.VIBE_MEMORY_EXCLUDE_SESSION]) {
    for (const key of raw?.split(',') ?? []) if (key.trim()) exclude.add(key.trim())
  }
  for (const [harness, id] of Object.entries({ dsh: env.DSH_SESSION_ID, codex: env.CODEX_THREAD_ID,
    'claude-code': env.CLAUDE_CODE_SESSION_ID, antigravity: env.ANTIGRAVITY_CONVERSATION_ID,
    pi: env.PI_SESSION_ID, gemini: env.GEMINI_SESSION_ID })) {
    if (!id?.trim()) continue
    exclude.add(`${harness}:${id.trim()}`)
    if (harness === 'dsh') exclude.add(`dsh-supervisor:${id.trim()}`)
  }
  return { ...(model ? { model } : {}), ...(provider ? { provider } : {}),
    ...(since !== undefined ? { since } : {}), ...(until !== undefined ? { until } : {}),
    ...(exclude.size ? { excludeSourceKeys: [...exclude] } : {}) }
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return ''
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Resolve space configuration and paths purely in memory — NEVER creates files or modifies AGENTS.md. */
function resolveSpaceTarget(flags: Map<string, string | boolean>) {
  const settings = loadStandaloneSettings()
  const explicitSpace = flagStr(flags, 'space')
  const cwd = flagStr(flags, 'cwd') ?? process.cwd()
  const space = explicitSpace ? settings.spaces.find(s => s.id === explicitSpace) : resolveSpaceForCwd(settings, cwd)
  if (!space) throw new Error(`Unknown space: ${explicitSpace}`)
  const paths = resolveSpacePaths(settings, space)
  return { settings, space, paths }
}

const KV_LAST_QUICK_SYNC_AT = 'last_quick_sync_at'
const CLI_QUICK_SYNC_COOLDOWN_MS = 15_000
const CLI_QUICK_SYNC_TIMEOUT_MS = 3_000

async function maybeQuickSync(
  settings: ReturnType<typeof loadStandaloneSettings>,
  space: ReturnType<typeof resolveSpaceForCwd>,
  spaceDir: string,
  store: MemorySqliteStore,
  skip: boolean,
  harness?: string,
): Promise<void> {
  if (skip || store.readOnly) return
  const key = harness ? `${KV_LAST_QUICK_SYNC_AT}:${harness}` : KV_LAST_QUICK_SYNC_AT
  const lastQuick = Math.max(Number(store.getKv(KV_LAST_QUICK_SYNC_AT)) || 0, harness ? Number(store.getKv(key)) || 0 : 0)
  if (Date.now() - lastQuick < CLI_QUICK_SYNC_COOLDOWN_MS) return
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), CLI_QUICK_SYNC_TIMEOUT_MS)
  try {
    const result = await syncSpaceDialogues({
      settings,
      space,
      spaceDir,
      store,
      ...(harness ? { harness } : {}),
      signal: ac.signal,
    })
    if (!ac.signal.aborted && !result.errors.length) store.setKv(key, String(Date.now()))
  } catch {
    // Non-fatal: recall/deeprecall must still return local memory cleanly.
  } finally {
    clearTimeout(timer)
  }
}

function printHelp(): void {
  process.stdout.write([
    'vibe-memory — Cross-harness Vibe Memory CLI (Node 24 sqlite + zstd)',
    '',
    'User commands:',
    '  vibe-memory install|uninstall|doctor [--harness <name>] [--dry-run] [--json]',
    '  vibe-memory mcp [--space <id>] [--cwd <dir>] [--no-sync]  (local stdio: recall & deeprecall only)',
    '  vibe-memory deeprecall --model gpt --latest --tail 8   (last matching dialogue, across workspaces)',
    '  Filters for recall, deeprecall and dialogues list/search: --model <substring> --provider <substring>',
    '    --since <date> --until <exclusive date> --exclude-session <sourceKey|sessionId>[,...]',
    '  vibe-memory recall [--cwd <dir>] [--space <id>] [--recent 3] [--all-recent] [--no-sync] [--json]',
    '  vibe-memory deeprecall [query...] [--source-key <key|prefix>] [--harness <name>] [--sort recent|longest] [--cwd <dir>] [--space <id>] [--limit <n>] [--offset <n>] [--tail <n>] [--max-chars <n>] [--no-sync] [--json]',
    '',
    'Maintainer commands:',
    '  vibe-memory init [--space <id>] [--refresh-guide]',
    '  vibe-memory rebuild [--space <id>] [--json]',
    '  vibe-memory spaces [--json]',
    '  vibe-memory write-brief [--space <id>] [--target memory|supervisor] [--file <path>] [--reason "..."]   (reads --file or stdin)',
    '  vibe-memory dialogues sync [--space <id>] [--harness <name>] [--json]',
    '  vibe-memory dialogues list [--space <id>] [--harness <name>] [--unreviewed] [--sort recent|longest] [--limit 30] [--offset 0] [--json]',
    '  vibe-memory dialogues search <query...> [--space <id>] [--harness <name>] [--limit 20] [--json]',
    '  vibe-memory dialogues observations [--space <id>] [--unreviewed] [--limit 10]',
    '  vibe-memory dialogues read <sourceKey|prefix> [--space <id>] [--offset 0] [--tail <n>] [--max-chars 24000]',
    '  vibe-memory dialogues mark-reviewed <sourceKey...> [--through-turns <n>] [--pick-users <N,N,...>] [--space <id>]',
    '    Read from --offset <reviewedTurns>; mark one exact key through the last fully processed turn (all roles).',
    '  vibe-memory dialogues picks [--space <id>] [--limit 24]',
    '  vibe-memory dialogues export <sourceKey> [--space <id>] [--path-only]',
    '  vibe-memory sources list [--space <id>] [--json]',
    '  vibe-memory sources register <name> <scriptPath> [--space <id>] [--command <cmd>] [--description "..."]',
    '  vibe-memory sources run <name> [--space <id>]',
    '  vibe-memory sources toggle <name> <on|off> [--space <id>]',
    '  vibe-memory sources remove <name> [--space <id>]',
    '  vibe-memory snapshots list [--space <id>] [--limit 20] [--json]',
    '  vibe-memory snapshots rollback <id> [--space <id>]',
    '',
  ].join('\n'))
}

const pkgRoot = path.dirname(fileURLToPath(import.meta.resolve('@shuind/vibe-memory/package.json')))
const skillPath = path.join(pkgRoot, 'skills', 'vibe-memory', 'SKILL.md')

function readInstalledPackageVersion(): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined
  } catch {
    return undefined
  }
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const { positionals, flags } = parseArgs(argv)
  const cmd = positionals[0]
  const asJson = flagBool(flags, 'json')

  if (cmd === 'mcp' || cmd === '-v' || flagBool(flags, 'version')) {
    const version = readInstalledPackageVersion() ?? 'unknown'
    if (cmd !== 'mcp') { process.stdout.write(`${version}\n`); return 0 }
    if (!flagBool(flags, 'help')) {
      validateFlags({ flags, positionals })
      await serveMcp(version, (name, args, query) => {
        const options = new Map(flags)
        // If the installed package was upgraded on disk, force read-only mode so a stale MCP daemon never overwrites newer fields.
        const diskVersion = readInstalledPackageVersion()
        if (!diskVersion || diskVersion !== version) options.set('no-sync', true)
        for (const [key, value] of args) {
          if (key === 'exclude-session' && flags.has(key)) options.set(key, `${flags.get(key)},${value}`)
          else if (key !== 'cwd' || !flags.has(key)) options.set(key, value)
        }
        return runQuery(name, options, query, false, 'tool')
      })
      return 0
    }
  }

  if (!cmd || cmd === 'help' || cmd === '-h' || flagBool(flags, 'help')) {
    printHelp()
    return 0
  }
  validateFlags({ flags, positionals })
  if (cmd === 'install' || cmd === 'uninstall' || cmd === 'doctor') {
    const harness = flagStr(flags, 'harness')
    return manageSkills(cmd, { skillPath, ...(harness ? { harness } : {}), json: asJson,
      dryRun: flagBool(flags, 'dry-run'), force: flagBool(flags, 'force') })
  }

  if (cmd === 'spaces') {
    const settings = loadStandaloneSettings()
    const items = settings.spaces.map(s => {
      const paths = resolveSpacePaths(settings, s)
      const mem = readMemoryText(paths)
      return {
        id: s.id,
        label: s.label,
        rootDir: paths.rootDir,
        memoryAgentsFile: paths.memoryAgentsFile,
        supervisorAgentsFile: paths.supervisorAgentsFile,
        memoryTokens: estimateTokens(mem),
        memoryTokenLimit: s.memoryTokenLimit,
        workspacePrefixes: s.workspacePrefixes,
      }
    })
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ configPath: resolveSharedConfigPath(), spaces: items }, null, 2)}\n`)
    } else {
      process.stdout.write(`Config: ${resolveSharedConfigPath()}\n`)
      for (const s of items) {
        process.stdout.write(`- ${s.id} (${s.label}) | ${s.memoryTokens}/${s.memoryTokenLimit} tokens | ${s.rootDir}\n`)
      }
    }
    return 0
  }

  if (cmd === 'init') {
    const settings = loadStandaloneSettings()
    const createdConfig = writeSharedConfigIfMissing(settings)
    const explicitSpace = flagStr(flags, 'space')
    const refreshGuide = flagBool(flags, 'refresh-guide')
    const targets = explicitSpace
      ? settings.spaces.filter(s => s.id === explicitSpace)
      : settings.spaces
    const initialized: Array<{ id: string; rootDir: string; guides: Array<{ role: string; file: string; status: string; upstreamFile?: string }> }> = []
    for (const space of targets) {
      const paths = resolveSpacePaths(settings, space)
      ensureSpaceLayout(paths)
      const store = new MemorySqliteStore(paths.dbFile)
      const guides = buildMaintainerGuides({
        spaceId: space.id,
        spaceLabel: space.label,
        paths,
        tokenLimit: space.memoryTokenLimit,
      })
      const results: Array<{ role: string; file: string; status: string; upstreamFile?: string }> = []
      try {
        for (const role of MAINTAINER_ROLES) {
          const layout = maintainerLayout(paths, role)
          const status = syncAgentsGuideFile(paths, store, guides[role], { forceRefresh: refreshGuide, role })
          results.push({ role, file: layout.agentsFile, status, ...(status === 'staged-upstream' ? { upstreamFile: layout.upstreamFile } : {}) })
        }
      } finally {
        store.close()
      }
      initialized.push({ id: space.id, rootDir: paths.rootDir, guides: results })
    }
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ configPath: resolveSharedConfigPath(), createdConfig, initialized, skillPath }, null, 2)}\n`)
    } else {
      process.stdout.write(`Config: ${resolveSharedConfigPath()}${createdConfig ? ' (created)' : ''}\n`)
      for (const item of initialized) {
        process.stdout.write(`Space [${item.id}]: ${item.rootDir}\n`)
        for (const g of item.guides) {
          process.stdout.write(`  maintainer/${g.role}/AGENTS.md: ${g.file} (${g.status})\n`)
          if (g.upstreamFile) process.stdout.write(`  Pending upstream merge: ${g.upstreamFile}\n`)
        }
      }
      if (fs.existsSync(skillPath)) {
        process.stdout.write(`User Skill: ${skillPath}\nRun vibe-memory install --dry-run to preview harness integration.\n`)
      }
    }
    return 0
  }

  if (cmd === 'recall' || cmd === 'deeprecall') {
    const text = await runQuery(cmd, flags, positionals.slice(1).join(' ').trim(), asJson)
    process.stdout.write(`${text}\n`)
    return 0
  }
  return maintenance(cmd, { flags, positionals }, asJson)
}

/** Shared text/JSON query path. MCP cannot reach CLI maintenance commands. */
async function runQuery(cmd: 'recall' | 'deeprecall', flags: ParsedArgs['flags'], query: string, asJson: boolean, surface: 'cli' | 'tool' = 'cli'): Promise<string> {
  const { settings, space, paths } = resolveSpaceTarget(flags)
  const filters = dialogueFilters(flags)

  if (cmd === 'recall') {
    const memory = readMemoryText(paths)
    const tokens = estimateTokens(memory)
    const recentLimit = flagNum(flags, 'recent') ?? 3
    const allRecent = flagBool(flags, 'all-recent')
    const noSync = flagBool(flags, 'no-sync')
    const cwd = flagStr(flags, 'cwd') ?? process.cwd()
    const { libraryFiles, libraryEntries, libraryFileCount } = readLibraryIndex(paths, { cwd })
    let recentDialogues = [] as ReturnType<MemorySqliteStore['listRecentWindow']>
    if (!noSync) {
      ensureSpaceLayout(paths)
    }
    if (!noSync || fs.existsSync(paths.dbFile)) {
      const store = new MemorySqliteStore(paths.dbFile, { readOnly: noSync })
      try {
        await maybeQuickSync(settings, space, paths.rootDir, store, noSync)
        recentDialogues = store.listRecentWindow({
          ...filters,
          limit: recentLimit,
          ...(!allRecent ? { cwdFilter: cwd } : {}),
        })
      } finally {
        store.close()
      }
    }
    const payload = {
      space: space.id,
      label: space.label,
      memory,
      tokens,
      limit: space.memoryTokenLimit,
      rootDir: paths.rootDir,
      memoryFile: paths.memoryFile,
      libraryDir: paths.libraryDir,
      libraryFiles,
      libraryFileCount,
      libraryEntries,
      archiveDir: paths.archiveDir,
      recentDialogues,
    }
    if (asJson) return JSON.stringify(payload, null, 2)
    const blocks = [formatLibraryRecallBlocks(libraryEntries, memory),
      formatRecentDialoguesWindow(recentDialogues, { scoped: !allRecent })].filter(Boolean)
    return [
      `[Memory Space: ${space.label} (${space.id}) | ${tokens}/${space.memoryTokenLimit} tokens]`,
      `MEMORY.md: ${paths.memoryFile}`,
      formatLibraryLocation(paths.libraryDir, libraryEntries.length, libraryFileCount),
      `archive/: ${paths.archiveDir}`,
      '',
      memory.trim().length > 0 ? memory.trim() : '(MEMORY.md is currently empty.)',
      ...(blocks.length ? ['', blocks.join('\n\n')] : []),
      ...(!allRecent && recentLimit > 0 ? [surface === 'cli' ? 'Other workspaces: recall --all-recent or deeprecall --latest --tail 8.'
        : 'Other workspaces: recall({allRecent:true}) or deeprecall({latest:true,tail:8}).'] : []),
    ].join('\n')
  }

  {
    const sourceKey = flagStr(flags, 'source-key') ?? flagStr(flags, 'sourceKey')
    const harness = flagStr(flags, 'harness')
    const sortFlag = flagStr(flags, 'sort')
    const sort = sortFlag === 'longest' ? 'longest' : 'recent'
    const limit = flagNum(flags, 'limit') ?? 12
    const offset = flagNum(flags, 'offset')
    const tail = flagNum(flags, 'tail')
    const maxChars = flagNum(flags, 'max-chars') ?? flagNum(flags, 'maxChars')
    const noSync = flagBool(flags, 'no-sync')
    const cwd = flagStr(flags, 'cwd') ?? process.cwd()

    if (!noSync) {
      ensureSpaceLayout(paths)
    }
    const store = (!noSync || fs.existsSync(paths.dbFile))
      ? new MemorySqliteStore(paths.dbFile, { readOnly: noSync })
      : undefined
    try {
      if (store !== undefined) {
        // An indexed explicit key needs no scan of unrelated histories. A missing
        // key (or a discovery request) still gets a bounded refresh.
        const indexed = sourceKey && store.resolveDialogue(sourceKey).status === 'found'
        if (!indexed) await maybeQuickSync(settings, space, paths.rootDir, store, noSync, harness)
      }
      const result = executeLocalDeepRecall({
        ...filters, latest: flagBool(flags, 'latest'),
        spaceId: space.id,
        spaceLabel: space.label,
        paths,
        store,
        cwd,
        ...(query ? { query } : {}),
        ...(sourceKey !== undefined ? { sourceKey } : {}),
        ...(harness !== undefined ? { harness } : {}),
        sort,
        limit,
        ...(offset !== undefined ? { offset } : {}),
        ...(tail !== undefined ? { tail } : {}),
        ...(maxChars !== undefined ? { maxChars } : {}),
      })
      if (asJson) {
        const memory = result.mode === 'read' ? undefined : readMemoryText(paths)
        const payload = {
          ...result,
          ...(memory !== undefined ? { memory } : {}),
          nextStepHint: `Open matched sections under ${paths.rootDir} or run \`vibe-memory deeprecall --source-key <sourceKey> --tail 8 --space ${space.id}\` to read verbatim turns.`,
        }
        return JSON.stringify(payload, null, 2)
      }
      return formatLocalDeepRecall(result, { cwd, surface })
    } finally {
      store?.close()
    }
  }
}

async function maintenance(cmd: string, { positionals, flags }: ParsedArgs, asJson: boolean): Promise<number> {
  const { settings, space, paths } = resolveSpaceTarget(flags)
  if (cmd === 'write-brief') {
    ensureSpaceLayout(paths)
    const targetFlag = flagStr(flags, 'target')
    const target: BriefTarget = flagBool(flags, 'supervisor') || targetFlag === 'supervisor' ? 'supervisor' : 'memory'
    const label = briefFileLabel(target)
    const targetPath = briefFilePath(paths, target)
    const fileArg = flagStr(flags, 'file')
    const content = fileArg !== undefined
      ? fs.readFileSync(path.resolve(fileArg), 'utf8')
      : await readStdinText()
    const reason = flagStr(flags, 'reason') ?? `cli write-brief (${label})`
    const store = new MemorySqliteStore(paths.dbFile)
    try {
      const prev = readBriefText(paths, target)
      const normalized = content.replace(/\r\n/g, '\n')
      // Validate budget BEFORE taking snapshot.
      const tokens = estimateTokens(normalized)
      if (tokens > space.memoryTokenLimit) {
        throw new Error(
          `${label} exceeds budget: ${tokens} / ${space.memoryTokenLimit} tokens. Condense ${label} or move details into memory/ or supervisor/ files.`,
        )
      }
      if (prev !== normalized) {
        store.saveSnapshot(`before: ${reason}`, captureSpaceSnapshotFiles(paths))
      }
      const saved = writeBriefTextEnforced(paths, target, normalized, space.memoryTokenLimit)
      process.stdout.write(`Saved ${label} (${saved.tokens} / ${space.memoryTokenLimit} tokens, ${saved.bytes} bytes) at ${targetPath}\n`)
      return 0
    } finally {
      store.close()
    }
  }

  if (cmd === 'dialogues') {
    const sub = positionals[1]
    const isReadOnlySub = sub === 'list' || sub === 'search' || sub === 'read' || sub === 'observations' || sub === 'picks'
    if (isReadOnlySub && !fs.existsSync(paths.dbFile)) {
      if (sub === 'observations' || sub === 'picks') { process.stdout.write('[]\n'); return 0 }
      if (sub === 'list') {
        const sort = flagStr(flags, 'sort') === 'longest' ? 'longest' : 'recent'
        if (asJson) process.stdout.write(`${JSON.stringify({ count: 0, sort, items: [] }, null, 2)}\n`)
        return 0
      }
      if (sub === 'search') {
        if (asJson) process.stdout.write(`${JSON.stringify({ count: 0, hits: [] }, null, 2)}\n`)
        return 0
      }
      const sourceKey = positionals[2]
      if (!sourceKey) throw new Error('Usage: vibe-memory dialogues read <sourceKey>')
      throw new Error(`Dialogue not found: ${sourceKey}`)
    }
    if (!isReadOnlySub) ensureSpaceLayout(paths)
    const store = new MemorySqliteStore(paths.dbFile, { readOnly: isReadOnlySub })
    try {
      if (sub === 'picks') {
        process.stdout.write(`${JSON.stringify(store.pendingPicks(flagNum(flags, 'limit')), null, 2)}\n`)
        return 0
      }
      if (sub === 'observations') {
        process.stdout.write(`${JSON.stringify(store.observerCases(flagNum(flags, 'limit') ?? 10, flagBool(flags, 'unreviewed')), null, 2)}\n`)
        return 0
      }
      if (sub === 'sync') {
        if (store.writerRejected) {
          throw new Error(`Database requires a newer vibe-memory writer (min_writer_schema > current). Upgrade before syncing.`)
        }
        const harness = flagStr(flags, 'harness')
        const summary = await syncSpaceDialogues({
          ...(harness ? { harness } : {}),
          settings,
          space,
          spaceDir: paths.rootDir,
          store,
        })
        const stats = store.stats()
        process.stdout.write(`${JSON.stringify({ synced: summary, stats }, null, 2)}\n`)
        return 0
      }

      if (sub === 'list') {
        const harness = flagStr(flags, 'harness')
        const sort = flagStr(flags, 'sort') === 'longest' ? 'longest' : 'recent'
        const onlyUnreviewed = flagBool(flags, 'unreviewed')
        const limit = flagNum(flags, 'limit') ?? 30
        const offset = flagNum(flags, 'offset') ?? 0
        const items = store.listDialogues({
          ...dialogueFilters(flags),
          ...(harness !== undefined ? { harness } : {}),
          ...(onlyUnreviewed ? { onlyUnreviewed: true } : {}),
          sort,
          limit,
          offset,
        })
        if (asJson) {
          process.stdout.write(`${JSON.stringify({ count: items.length, sort, items }, null, 2)}\n`)
        } else {
          for (const d of items) {
            const date = formatLocalStamp(d.updatedAt)
            const mark = d.reviewedAt === null ? '[new]' : '[ok] '
            process.stdout.write(`${mark} ${d.sourceKey} | [${dialogueLabel(d)}] ${d.title} (${d.turnCount} turns, reviewedTurns=${d.reviewedTurns}, new offset=${d.reviewedTurns}, ${date}${d.cwd ? `, cwd=${d.cwd}` : ''})\n`)
          }
        }
        return 0
      }

      if (sub === 'search') {
        const query = positionals.slice(2).join(' ').trim()
        const harness = flagStr(flags, 'harness')
        const limit = flagNum(flags, 'limit') ?? 20
        const hits = store.searchDialogues(query, {
          ...dialogueFilters(flags),
          ...(harness !== undefined ? { harness } : {}),
          limit,
        })
        if (asJson) {
          process.stdout.write(`${JSON.stringify({ count: hits.length, hits }, null, 2)}\n`)
        } else {
          for (const h of hits) {
            const date = formatLocalStamp(h.updatedAt)
            process.stdout.write(`${h.sourceKey} | [${dialogueLabel(h)}] ${h.title} (${h.turnCount} turns, ${date})\n`)
            if (h.snippet && h.snippet !== h.title) process.stdout.write(`  ${h.snippet}\n`)
          }
        }
        return 0
      }

      if (sub === 'read') {
        const sourceKey = positionals[2]
        if (!sourceKey) throw new Error('Usage: vibe-memory dialogues read <sourceKey|prefix>')
        const resolved = store.resolveDialogue(sourceKey)
        if (resolved.status === 'not_found') throw new Error(`Dialogue not found: ${sourceKey}`)
        if (resolved.status === 'ambiguous') {
          const candidates = resolved.matches.map(m => `  - ${m.sourceKey} | [${m.harness}] ${m.title}`).join('\n')
          throw new Error(`Ambiguous dialogue key "${sourceKey}". Specify an exact sourceKey:\n${candidates}`)
        }
        const dlg = resolved.dialogue
        const offset = flagNum(flags, 'offset')
        const tail = flagNum(flags, 'tail')
        const maxChars = flagNum(flags, 'max-chars') ?? flagNum(flags, 'maxChars') ?? 24_000
        const text = formatDialogueRead(dlg, {
          ...(offset !== undefined ? { offset } : {}),
          ...(tail !== undefined ? { tail } : {}),
          maxChars,
        })
        process.stdout.write(`${text}\n`)
        return 0
      }

      if (sub === 'mark-reviewed') {
        const keys = positionals.slice(2).filter(Boolean)
        if (keys.length === 0) throw new Error('Usage: vibe-memory dialogues mark-reviewed <sourceKey...>')
        const pickUsers = flagStr(flags, 'pick-users')?.split(',').map(Number) ?? []
        if (flags.has('pick-users') && !pickUsers.length) throw new Error('Usage: --pick-users 1,3')
        const throughTurns = flagNum(flags, 'through-turns') ?? flagNum(flags, 'throughTurns')
        if ((flags.has('through-turns') || flags.has('throughTurns')) && throughTurns === undefined) {
          throw new Error('Usage: --through-turns <n>')
        }
        const updated = store.markReviewed(keys, Date.now(), pickUsers, throughTurns)
        process.stdout.write(`${JSON.stringify({ updated, keys, pickUsers, throughTurns })}\n`)
        return 0
      }

      if (sub === 'export') {
        const sourceKey = positionals[2]
        if (!sourceKey) throw new Error('Usage: vibe-memory dialogues export <sourceKey>')
        const dlg = store.getDialogue(sourceKey)
        if (!dlg) throw new Error(`Dialogue not found: ${sourceKey}`)
        const text = formatPureDialogueText({
          title: dlg.title,
          harness: dlg.harness,
          sessionId: dlg.sessionId,
          cwd: dlg.cwd,
          turns: dlg.turns,
        })
        const dateStamp = new Date(dlg.updatedAt).toISOString().slice(0, 10).replace(/-/g, '')
        const baseName = `${dlg.harness}-${dlg.title.slice(0, 32)}-${dateStamp}`
        const filePath = writeExportCacheFile(paths, baseName, text, settings.maxExportCacheBytes)
        if (flagBool(flags, 'path-only')) {
          process.stdout.write(`${filePath}\n`)
        } else {
          process.stdout.write(`${filePath}\n\n${text}\n`)
        }
        return 0
      }

      throw new Error(`Unknown dialogues subcommand: ${sub ?? '(none)'}`)
    } finally {
      store.close()
    }
  }

  if (cmd === 'sources') {
    const sub = positionals[1]
    if (sub === 'list' && !fs.existsSync(paths.dbFile)) {
      process.stdout.write(`${JSON.stringify({ sourcesDir: paths.sourcesDir, sources: [] }, null, 2)}\n`)
      return 0
    }
    if (sub !== 'list') ensureSpaceLayout(paths)
    const store = new MemorySqliteStore(paths.dbFile, { readOnly: sub === 'list' })
    try {
      if (sub === 'list') {
        const sources = store.listSources()
        process.stdout.write(`${JSON.stringify({ sourcesDir: paths.sourcesDir, sources }, null, 2)}\n`)
        return 0
      }
      if (sub === 'register') {
        const name = positionals[2]
        const scriptPath = positionals[3]
        if (!name || !scriptPath) throw new Error('Usage: vibe-memory sources register <name> <scriptPath>')
        const command = flagStr(flags, 'command')
        const description = flagStr(flags, 'description')
        const registered = store.registerSource({
          name,
          scriptPath,
          ...(command !== undefined ? { command } : {}),
          ...(description !== undefined ? { description } : {}),
        })
        process.stdout.write(`${JSON.stringify({ registered }, null, 2)}\n`)
        return 0
      }
      if (sub === 'run') {
        const name = positionals[2]
        if (!name) throw new Error('Usage: vibe-memory sources run <name>')
        const source = store.listSources().find(s => s.name === name)
        if (!source) throw new Error(`Unknown registered source: ${name}`)
        const result = await runRegisteredSourceScript(source, paths.rootDir, store)
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        return 0
      }
      if (sub === 'toggle') {
        const name = positionals[2]
        const state = positionals[3]
        if (!name || (state !== 'on' && state !== 'off')) {
          throw new Error('Usage: vibe-memory sources toggle <name> <on|off>')
        }
        const updated = store.setSourceEnabled(name, state === 'on')
        process.stdout.write(`${JSON.stringify({ updated, name, enabled: state === 'on' })}\n`)
        return 0
      }
      if (sub === 'remove') {
        const name = positionals[2]
        if (!name) throw new Error('Usage: vibe-memory sources remove <name>')
        const removed = store.removeSource(name)
        process.stdout.write(`${JSON.stringify({ removed, name })}\n`)
        return 0
      }
      throw new Error(`Unknown sources subcommand: ${sub ?? '(none)'}`)
    } finally {
      store.close()
    }
  }

  if (cmd === 'rebuild') {
    ensureSpaceLayout(paths)
    const store = new MemorySqliteStore(paths.dbFile)
    try {
      const snap = store.saveSnapshot('before: rebuild from scratch', captureSpaceSnapshotFiles(paths))
      rebuildSpaceFiles(paths, {
        store,
        guides: buildMaintainerGuides({
          spaceId: space.id,
          spaceLabel: space.label,
          paths,
          tokenLimit: space.memoryTokenLimit,
        }),
      })
      const counts = store.resetAllReviewed()
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ space: space.id, rootDir: paths.rootDir, snapshotId: snap.id, ...counts }, null, 2)}\n`)
      } else {
        process.stdout.write(
          `Rebuilt space [${space.id}] (${paths.rootDir}) to clean slate (backup snapshot #${snap.id}; ${counts.dialoguesReset} dialogues marked unreviewed).\n`,
        )
      }
      return 0
    } finally {
      store.close()
    }
  }

  if (cmd === 'snapshots') {
    const sub = positionals[1]
    if (sub === 'list' && !fs.existsSync(paths.dbFile)) {
      if (asJson) process.stdout.write(`${JSON.stringify({ snapshots: [] }, null, 2)}\n`)
      return 0
    }
    if (sub !== 'list') ensureSpaceLayout(paths)
    const store = new MemorySqliteStore(paths.dbFile, { readOnly: sub === 'list' })
    try {
      if (sub === 'list') {
        const limit = flagNum(flags, 'limit') ?? 20
        const items = store.listSnapshots(limit)
        if (asJson) {
          process.stdout.write(`${JSON.stringify({ snapshots: items }, null, 2)}\n`)
        } else {
          for (const s of items) {
            const date = formatLocalStamp(s.createdAt)
            process.stdout.write(`#${s.id} | ${date} | ${s.reason} (${s.files.length} files, ${s.compressedBytes} B)\n`)
          }
        }
        return 0
      }
      if (sub === 'rollback') {
        const id = Number(positionals[2])
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Usage: vibe-memory snapshots rollback <id>')
        const snap = store.loadSnapshot(id)
        if (!snap) throw new Error(`Snapshot #${id} not found`)
        store.saveSnapshot(`before: rollback to #${id}`, captureSpaceSnapshotFiles(paths))
        restoreSpaceSnapshotFiles(paths, snap.files, snap.complete)
        process.stdout.write(`${JSON.stringify({ restoredId: id, files: snap.meta.files })}\n`)
        return 0
      }
      throw new Error(`Unknown snapshots subcommand: ${sub ?? '(none)'}`)
    } finally {
      store.close()
    }
  }

  throw new Error(`Unknown command: ${cmd}. Run \`vibe-memory --help\` for usage.`)
}

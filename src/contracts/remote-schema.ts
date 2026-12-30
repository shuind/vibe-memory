/** Shared Zod schemas and Typert RPC descriptors for the Host and Client UI. */
import { z } from 'zod'
import type { InvocationDescriptor, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'

export const MEMORY_REMOTE_PACKAGE = '@shuind/vibe-memory'
export const MEMORY_REMOTE_SERVICE = 'dshMemoryRemote'

export const registeredSourceSchema = z.object({
  name: z.string(),
  scriptPath: z.string(),
  command: z.string().optional(),
  enabled: z.boolean(),
  description: z.string().optional(),
  registeredAt: z.number(),
  lastRunAt: z.number().nullable(),
  lastDurationMs: z.number().optional(),
  lastError: z.string().nullable(),
  sessionCount: z.number(),
})

export const snapshotRecordSchema = z.object({
  id: z.number(),
  reason: z.string(),
  createdAt: z.number(),
  files: z.array(z.string()),
  compressedBytes: z.number(),
})

export const modelRouteSchema = z.object({
  provider: z.string().trim().min(1).max(256),
  model: z.string().trim().min(1).max(512),
})
export const wakeModelSchema = z.union([
  z.enum(['session', 'default']),
  modelRouteSchema.extend({ reasoningEffort: z.string().trim().min(1).max(128).optional() }).strict(),
])
export type WakeModel = z.infer<typeof wakeModelSchema>
export const modelCatalogSchema = z.object({
  providers: z.array(z.object({
    id: z.string(), name: z.string(),
    models: z.array(z.object({ id: z.string(), name: z.string() })),
    unavailable: z.boolean().optional(),
  })),
  defaultModel: modelRouteSchema.optional(),
})
export const modelEffortsSchema = z.array(z.object({ id: z.string(), name: z.string() }))

export const runSummarySchema = z.object({
  at: z.number(),
  ran: z.boolean(),
  reply: z.string().optional(),
  syncedCount: z.number().optional(),
  error: z.string().optional(),
})
export type RunSummary = z.infer<typeof runSummarySchema>

export const spaceStatusSchema = z.object({
  id: z.string(),
  label: z.string(),
  dir: z.string(),
  memoryPath: z.string(),
  libraryDir: z.string(),
  archiveDir: z.string(),
  memoryTokens: z.number(),
  memoryTokenLimit: z.number(),
  memoryWakeModel: wakeModelSchema.optional(),
  supervisorWakeModel: wakeModelSchema.optional(),
  memoryBytes: z.number(),
  dialogueCount: z.number(),
  nativeCount: z.number().optional(),
  unreviewedCount: z.number(),
  dbBytes: z.number(),
  totalCompressedBytes: z.number(),
  totalRawChars: z.number(),
  maintainerSessionId: z.string().optional(),
  supervisorMaintainerSessionId: z.string().optional(),
  maintainerRunning: z.boolean(),
  runningRoles: z.array(z.enum(['memory', 'supervisor'])).optional(),
  lastMemoryRun: runSummarySchema.optional(),
  lastSupervisorRun: runSummarySchema.optional(),
  memoryMaintainerDir: z.string(),
  supervisorMaintainerDir: z.string(),
  supervisorTokens: z.number(),
  pendingPicksCount: z.number(),
  sources: z.array(registeredSourceSchema),
  snapshots: z.array(snapshotRecordSchema),
})

export const memorySettingsViewSchema = z.object({
  defaultSpace: z.string().optional(),
  enabled: z.boolean(),
  autoMaintain: z.boolean(),
  syncIntervalMinutes: z.number(),
  maintainIntervalMinutes: z.number(),
  idleThresholdMinutes: z.number(),
})

export const overviewSchema = z.object({
  settings: memorySettingsViewSchema,
  spaces: z.array(spaceStatusSchema),
})

export const updateSettingsInputSchema = z.object({
  enabled: z.boolean().optional(),
  autoMaintain: z.boolean().optional(),
  syncIntervalMinutes: z.number().int().min(1).max(1440).optional(),
  maintainIntervalMinutes: z.number().int().min(5).max(10080).optional(),
  idleThresholdMinutes: z.number().int().min(1).max(1440).optional(),
  /** Target space for the index budget and maintainer model choices. */
  spaceId: z.string().min(1).max(64).optional(),
  memoryTokenLimit: z.number().int().min(100).max(16000).optional(),
  memoryWakeModel: wakeModelSchema.optional(),
  supervisorWakeModel: wakeModelSchema.optional(),
})

export const briefTargetSchema = z.enum(['memory', 'supervisor'])
export const maintainerRoleSchema = z.enum(['memory', 'supervisor'])

export const readBriefInputSchema = z.object({
  spaceId: z.string().min(1).max(64),
  target: briefTargetSchema,
})

export const readBriefOutputSchema = z.object({
  space: z.string(),
  target: briefTargetSchema,
  content: z.string(),
  tokens: z.number(),
  limit: z.number(),
})

export const QUESTIONS_PATH = 'maintainer/supervisor/QUESTIONS.md'
export const memoryDocumentSchema = z.object({
  path: z.string(),
  scope: z.enum(['memory', 'supervisor', 'archive', 'questions']),
  workspaces: z.array(z.string()),
  sizeBytes: z.number().int().nonnegative(),
})
export type MemoryDocument = z.infer<typeof memoryDocumentSchema>

/** Use the same slash-only allowlist at the wire boundary and before filesystem access. */
export function documentScope(path: string): MemoryDocument['scope'] | undefined {
  if (path === QUESTIONS_PATH) return 'questions'
  if (typeof path !== 'string' || path.length > 1024 || !/\.md$/i.test(path)) return
  const [scope, ...parts] = path.split('/')
  if (scope !== 'memory' && scope !== 'supervisor' && scope !== 'archive') return
  if (parts.some(part => !part || part.startsWith('.') || /[\\:\x00-\x1f<>"|?*]|[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part))) return
  if (path.toLowerCase() === 'memory/memory.md' || path.toLowerCase() === 'supervisor/supervisor.md') return
  return scope
}

export const listDocumentsOutputSchema = z.object({ items: z.array(memoryDocumentSchema) })
export const readDocumentInputSchema = z.object({
  spaceId: z.string().min(1).max(64),
  path: z.string().refine(path => documentScope(path) !== undefined),
}).strict()
export const readDocumentOutputSchema = z.object({ path: z.string(), content: z.string() })

export const saveBriefInputSchema = z.object({
  spaceId: z.string().min(1).max(64),
  target: briefTargetSchema,
  content: z.string().max(500_000),
  expectedContent: z.string().max(524_288).optional(),
})

export const studyInputSchema = z.object({
  spaceId: z.string().min(1).max(64),
  topic: z.string().max(500).optional(),
})

export const studyOutputSchema = z.object({
  space: z.string(),
  ran: z.boolean(),
  sessionId: z.string().optional(),
  reply: z.string().optional(),
})

export const resetSessionInputSchema = z.object({
  spaceId: z.string().min(1).max(64),
  role: maintainerRoleSchema.optional(),
})

export const spaceIdInputSchema = z.object({
  spaceId: z.string().min(1).max(64),
})

export const memoryReadOutputSchema = z.object({
  space: z.string(),
  memory: z.string(),
  tokens: z.number(),
  limit: z.number(),
})

export const memorySaveInputSchema = z.object({
  spaceId: z.string().min(1).max(64),
  content: z.string().max(500_000),
})

export const memorySaveOutputSchema = z.object({
  tokens: z.number(),
  limit: z.number(),
  bytes: z.number(),
})

export const maintainOutputSchema = z.object({
  space: z.string(),
  ran: z.boolean(),
  sessionId: z.string().optional(),
  reply: z.string().optional(),
  syncedCount: z.number(),
})

export const rollbackInputSchema = z.object({
  spaceId: z.string().min(1).max(64),
  snapshotId: z.number().int().positive(),
})

export const rollbackOutputSchema = z.object({
  restoredId: z.number(),
  files: z.array(z.string()),
})

export const toggleSourceInputSchema = z.object({
  spaceId: z.string().min(1).max(64),
  name: z.string().min(1).max(128),
  enabled: z.boolean(),
})

export const removeSourceInputSchema = z.object({
  spaceId: z.string().min(1).max(64),
  name: z.string().min(1).max(128),
})

export const okOutputSchema = z.object({
  ok: z.boolean(),
})

export const syncSpaceOutputSchema = okOutputSchema.extend({ errors: z.array(z.string()).optional() })

const dialoguePagination = {
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).optional(),
}

export const listDialoguesInputSchema = spaceIdInputSchema.extend({
  harness: z.string().optional(),
  model: z.string().optional(),
  unreviewedOnly: z.boolean().optional(),
  query: z.string().optional(),
  ...dialoguePagination,
})

const dialogueModelSchema = z.object({ model: z.string(), provider: z.string().optional() })

const dialogueMetaSchema = z.object({
  sourceKey: z.string(),
  harness: z.string(),
  sessionId: z.string(),
  title: z.string(),
  cwd: z.string(),
  rawPath: z.string(),
  startedAt: z.number(),
  updatedAt: z.number(),
  lastModel: dialogueModelSchema.optional(),
  models: z.array(dialogueModelSchema).optional(),
  turnCount: z.number(),
  rawChars: z.number(),
  compressedBytes: z.number(),
  watermark: z.string(),
  ingestedAt: z.number(),
  reviewedAt: z.number().nullable(),
  reviewedTurns: z.number(),
})

export const dialogueHitSchema = dialogueMetaSchema.extend({
  snippet: z.string(),
  matchedTurn: z.number().int().nonnegative().optional(),
})

export const listDialoguesOutputSchema = z.object({
  items: z.array(dialogueHitSchema),
  facets: z.object({ models: z.array(z.string()), harnesses: z.array(z.string()) }).default({ models: [], harnesses: [] }),
  hasMore: z.boolean().default(false),
})

export type DialogueHit = z.infer<typeof dialogueHitSchema>
export type ListDialoguesInput = z.infer<typeof listDialoguesInputSchema>
export type ListDialoguesOutput = z.infer<typeof listDialoguesOutputSchema>

export const exportDialogueInputSchema = z.object({
  spaceId: z.string().min(1).max(64),
  sourceKey: z.string().min(1).max(512),
})

export const readDialogueInputSchema = exportDialogueInputSchema.extend(dialoguePagination)

const dialogueTurnSchema = z.object({
  role: z.enum(['user', 'assistant', 'supervisor']),
  text: z.string(),
  timestamp: z.number().optional(),
  model: dialogueModelSchema.optional(),
  origin: z.enum(['manual', 'automated', 'unknown']).optional(),
  adoption: z.enum(['tab', 'tab-edited']).optional(),
  quoted: z.object({
    sourceKey: z.string().optional(),
    turn: z.number().optional(),
    external: z.string().optional(),
    chars: z.number(),
    ratio: z.number(),
    lineRange: z.tuple([z.number(), z.number()]).optional(),
  }).optional(),
})

const dialogueLinkSchema = z.object({
  sourceKey: z.string(),
  direction: z.enum(['incoming', 'outgoing']),
  kind: z.enum(['quote', 'reference', 'continuation']),
  hops: z.union([z.literal(1), z.literal(2)]),
  viaSourceKey: z.string().optional(),
  fromTurn: z.number().optional(),
  toTurn: z.number().optional(),
  chars: z.number().optional(),
  harness: z.string(),
  title: z.string(),
  updatedAt: z.number(),
  lastModel: dialogueModelSchema.optional(),
})

export const readDialogueOutputSchema = z.object({
  dialogue: dialogueMetaSchema,
  turns: z.array(dialogueTurnSchema),
  related: z.array(dialogueLinkSchema),
  offset: z.number().int().nonnegative(),
  hasMore: z.boolean(),
})

export type ReadDialogueInput = z.infer<typeof readDialogueInputSchema>
export type ReadDialogueOutput = z.infer<typeof readDialogueOutputSchema>

export const exportDialogueOutputSchema = z.object({
  space: z.string(),
  sourceKey: z.string(),
  title: z.string(),
  turnCount: z.number(),
  filePath: z.string(),
  text: z.string(),
})

export const SUPERVISOR_TEXT_LIMIT = 4000

export const supervisorInputSchema = z.object({
  sessionId: z.string().min(1).max(512),
  action: z.enum(['read', 'start', 'stop', 'ask', 'refresh', 'auto', 'web', 'tab', 'draft', 'send', 'clear', 'resume']),
  drafting: z.boolean().optional(),
  suggestionAt: z.number().int().positive().optional(),
  auto: z.boolean().optional(),
  web: z.boolean().optional(),
  text: z.string().max(SUPERVISOR_TEXT_LIMIT).optional(),
})

export const supervisorViewSchema = z.object({
  enabled: z.boolean(),
  busy: z.boolean(),
  auto: z.boolean(),
  standby: z.boolean(),
  quotaPause: z.enum(['main', 'observer']).nullable(),
  retryAt: z.number(),
  waitingForUser: z.string(),
  drafting: z.boolean(),
  timeline: z.array(z.object({ kind: z.string(), text: z.string(), at: z.number() })),
  sent: z.number().int().nonnegative(),
  replying: z.boolean(),
  canAsk: z.boolean(),
  web: z.boolean(),
  research: z.string(),
  activity: z.string(),
  observation: z.string(),
  suggestion: z.string(),
  error: z.string(),
  updatedAt: z.number(),
  history: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string() })),
})

export type SupervisorInput = z.infer<typeof supervisorInputSchema>
export type SupervisorView = z.infer<typeof supervisorViewSchema>

function descriptor(
  method: string,
  parameter: string | undefined,
  input: z.ZodType,
  output: z.ZodType,
): InvocationDescriptor {
  const id = `${MEMORY_REMOTE_PACKAGE}#${MEMORY_REMOTE_SERVICE}/${method}`
  const strictCodec = (typeSymbol: string, schema: z.ZodType) => ({
    mode: 'strict' as const,
    typeSymbol,
    create: () => schema,
  })
  return {
    id,
    service: MEMORY_REMOTE_SERVICE,
    namespace: MEMORY_REMOTE_SERVICE,
    method,
    invocation: { kind: 'direct' as const },
    parameters: parameter === undefined ? [] : [{
      name: parameter,
      wire: parameter,
      source: 'json' as const,
      codec: strictCodec(`${id}:${parameter}`, input),
    }],
    result: strictCodec(`${id}:result`, output),
  }
}

export function buildMemoryRemoteDescriptors(): readonly InvocationDescriptor[] {
  return [
    descriptor('overview', undefined, z.unknown(), overviewSchema),
    descriptor('modelCatalog', undefined, z.unknown(), modelCatalogSchema),
    descriptor('modelEfforts', 'input', modelRouteSchema, modelEffortsSchema),
    descriptor('updateSettings', 'input', updateSettingsInputSchema, overviewSchema),
    descriptor('readMemory', 'input', spaceIdInputSchema, memoryReadOutputSchema),
    descriptor('saveMemory', 'input', memorySaveInputSchema, memorySaveOutputSchema),
    descriptor('readBrief', 'input', readBriefInputSchema, readBriefOutputSchema),
    descriptor('saveBrief', 'input', saveBriefInputSchema, memorySaveOutputSchema),
    descriptor('listDocuments', 'input', spaceIdInputSchema, listDocumentsOutputSchema),
    descriptor('readDocument', 'input', readDocumentInputSchema, readDocumentOutputSchema),
    descriptor('syncSpace', 'input', spaceIdInputSchema, syncSpaceOutputSchema),
    descriptor('maintainNow', 'input', spaceIdInputSchema, maintainOutputSchema),
    descriptor('studyNow', 'input', studyInputSchema, studyOutputSchema),
    descriptor('resetSession', 'input', resetSessionInputSchema, okOutputSchema),
    descriptor('rollback', 'input', rollbackInputSchema, rollbackOutputSchema),
    descriptor('toggleSource', 'input', toggleSourceInputSchema, okOutputSchema),
    descriptor('removeSource', 'input', removeSourceInputSchema, okOutputSchema),
    descriptor('listDialogues', 'input', listDialoguesInputSchema, listDialoguesOutputSchema),
    descriptor('readDialogue', 'input', readDialogueInputSchema, readDialogueOutputSchema),
    descriptor('exportDialogue', 'input', exportDialogueInputSchema, exportDialogueOutputSchema),
    descriptor('supervise', 'input', supervisorInputSchema, supervisorViewSchema),
  ]
}

export const memoryRemoteContribution = {
  package: MEMORY_REMOTE_PACKAGE,
  descriptors: buildMemoryRemoteDescriptors(),
} satisfies TypertRemoteContribution

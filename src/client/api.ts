import type { z } from 'zod'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  ListDialoguesInput, ListDialoguesOutput, ReadDialogueInput, ReadDialogueOutput,
  listDocumentsOutputSchema, readDocumentInputSchema, readDocumentOutputSchema, saveBriefInputSchema,
  exportDialogueOutputSchema,
  maintainOutputSchema,
  memoryReadOutputSchema,
  memorySaveInputSchema,
  memorySaveOutputSchema,
  modelCatalogSchema,
  modelEffortsSchema,
  overviewSchema,
  readBriefOutputSchema,
  rollbackOutputSchema,
  studyOutputSchema,
  syncOutputSchema,
  SupervisorInput,
  SupervisorView,
  updateSettingsInputSchema,
} from '../contracts/remote-schema.ts'

export type Overview = z.infer<typeof overviewSchema>
export type MemoryStatus = Overview['status']
export type UpdateSettingsInput = z.infer<typeof updateSettingsInputSchema>
export type ModelCatalog = z.infer<typeof modelCatalogSchema>
export type ModelEfforts = z.infer<typeof modelEffortsSchema>
export type BriefTarget = 'memory' | 'supervisor'
export type MaintainerRole = 'memory' | 'supervisor'

export interface DshMemoryClientApi {
  supervise(input: SupervisorInput): Promise<RemoteResult<SupervisorView>>
  overview(): Promise<RemoteResult<Overview>>
  modelCatalog(): Promise<RemoteResult<ModelCatalog>>
  modelEfforts(input: { provider: string; model: string }): Promise<RemoteResult<ModelEfforts>>
  updateSettings(input: UpdateSettingsInput): Promise<RemoteResult<Overview>>
  readMemory(): Promise<RemoteResult<z.infer<typeof memoryReadOutputSchema>>>
  saveMemory(input: z.infer<typeof memorySaveInputSchema>): Promise<RemoteResult<z.infer<typeof memorySaveOutputSchema>>>
  readBrief(input: { target: BriefTarget }): Promise<RemoteResult<z.infer<typeof readBriefOutputSchema>>>
  listDocuments(): Promise<RemoteResult<z.infer<typeof listDocumentsOutputSchema>>>
  readDocument(input: z.infer<typeof readDocumentInputSchema>): Promise<RemoteResult<z.infer<typeof readDocumentOutputSchema>>>
  saveBrief(input: z.infer<typeof saveBriefInputSchema>): Promise<RemoteResult<z.infer<typeof memorySaveOutputSchema>>>
  sync(): Promise<RemoteResult<z.infer<typeof syncOutputSchema>>>
  maintainNow(): Promise<RemoteResult<z.infer<typeof maintainOutputSchema>>>
  studyNow(input: { topic?: string }): Promise<RemoteResult<z.infer<typeof studyOutputSchema>>>
  resetSession(input: { role?: MaintainerRole }): Promise<RemoteResult<{ ok: boolean }>>
  rollback(input: { snapshotId: number }): Promise<RemoteResult<z.infer<typeof rollbackOutputSchema>>>
  toggleSource(input: { name: string; enabled: boolean }): Promise<RemoteResult<{ ok: boolean }>>
  removeSource(input: { name: string }): Promise<RemoteResult<{ ok: boolean }>>
  listDialogues(input: ListDialoguesInput): Promise<RemoteResult<ListDialoguesOutput>>
  readDialogue(input: ReadDialogueInput): Promise<RemoteResult<ReadDialogueOutput>>
  exportDialogue(input: { sourceKey: string }): Promise<RemoteResult<z.infer<typeof exportDialogueOutputSchema>>>
}

export interface MemoryRemoteBridge {
  readonly ready: Promise<void>
  api(): DshMemoryClientApi
}

export interface MemorySettingsInjected {
  bridge: MemoryRemoteBridge
  openSession?: (id: string) => boolean
}

export type MemoryTabProps = InjectFace<MemorySettingsInjected> & {
  t: (key: string) => string
}

export function unwrap<T>(res: RemoteResult<T>): T {
  if (res.ok) return res.value
  const msg = (res.error as unknown as { message?: string })?.message
  throw new Error(msg ?? 'remote-request-failed')
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

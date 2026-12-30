import type { z } from 'zod'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  ListDialoguesInput, ListDialoguesOutput, ReadDialogueInput, ReadDialogueOutput,
  listDocumentsOutputSchema, readDocumentInputSchema, readDocumentOutputSchema, saveBriefInputSchema,
  exportDialogueOutputSchema,
  maintainOutputSchema,
  memorySaveOutputSchema,
  modelCatalogSchema,
  modelEffortsSchema,
  overviewSchema,
  readBriefOutputSchema,
  rollbackOutputSchema,
  studyOutputSchema,
  syncSpaceOutputSchema,
  SupervisorInput,
  SupervisorView,
  updateSettingsInputSchema,
} from '../contracts/remote-schema.ts'

export type Overview = z.infer<typeof overviewSchema>
export type SpaceStatus = Overview['spaces'][number]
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
  readBrief(input: { spaceId: string; target: BriefTarget }): Promise<RemoteResult<z.infer<typeof readBriefOutputSchema>>>
  listDocuments(input: { spaceId: string }): Promise<RemoteResult<z.infer<typeof listDocumentsOutputSchema>>>
  readDocument(input: z.infer<typeof readDocumentInputSchema>): Promise<RemoteResult<z.infer<typeof readDocumentOutputSchema>>>
  saveBrief(input: z.infer<typeof saveBriefInputSchema>): Promise<RemoteResult<z.infer<typeof memorySaveOutputSchema>>>
  syncSpace(input: { spaceId: string }): Promise<RemoteResult<z.infer<typeof syncSpaceOutputSchema>>>
  maintainNow(input: { spaceId: string }): Promise<RemoteResult<z.infer<typeof maintainOutputSchema>>>
  studyNow(input: { spaceId: string; topic?: string }): Promise<RemoteResult<z.infer<typeof studyOutputSchema>>>
  resetSession(input: { spaceId: string; role?: MaintainerRole }): Promise<RemoteResult<{ ok: boolean }>>
  rollback(input: { spaceId: string; snapshotId: number }): Promise<RemoteResult<z.infer<typeof rollbackOutputSchema>>>
  toggleSource(input: { spaceId: string; name: string; enabled: boolean }): Promise<RemoteResult<{ ok: boolean }>>
  removeSource(input: { spaceId: string; name: string }): Promise<RemoteResult<{ ok: boolean }>>
  listDialogues(input: ListDialoguesInput): Promise<RemoteResult<ListDialoguesOutput>>
  readDialogue(input: ReadDialogueInput): Promise<RemoteResult<ReadDialogueOutput>>
  exportDialogue(input: { spaceId: string; sourceKey: string }): Promise<RemoteResult<z.infer<typeof exportDialogueOutputSchema>>>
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

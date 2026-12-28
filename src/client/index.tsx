/** DSH Settings and Session UI for @shuind/vibe-memory over authenticated Typert RPC. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import {
  memoryRemoteContribution,
  type dialogueHitSchema,
  type exportDialogueOutputSchema,
  type maintainOutputSchema,
  type memorySaveOutputSchema,
  type overviewSchema,
  type readBriefOutputSchema,
  type rollbackOutputSchema,
  type studyOutputSchema,
  type SupervisorInput,
  type SupervisorView,
  type updateSettingsInputSchema,
} from '../contracts/remote-schema.ts'
import { SupervisorEntry, SupervisorPanel, supervisorEn, supervisorZh } from './supervisor.tsx'
import { supervisorChannels } from './supervisor-channel.ts'
import { SupervisorOverlay } from './supervisor-overlay.tsx'

const NS = 'dsh-memory' as const

const en = {
  ...supervisorEn,
  settingsTabLabel: 'Memory',
  bundleSummary: 'Cross-harness long-term memory: pure dialogues sync locally at 0 tokens; maintain via persistent DSH sessions or by opening the maintainer directories in any harness.',
  bundlePath: 'Open Settings -> Memory to manage spaces, maintainer sessions, briefs, and pure-dialogue exports.',
  spaceLabel: 'Memory space',
  rootDir: 'Root',
  copyPath: 'Copy path',
  syncNow: 'Sync dialogues',
  synced: 'Pure dialogues synced',
  metricDialogues: 'Pure dialogues',
  metricDialoguesUnit: '{n}',
  metricUnreviewed: 'Unreviewed',
  metricUnreviewedHint: 'Not yet fully read by maintenance',
  metricUnreviewedDone: 'All read',
  metricPicks: 'Supervisor leads',
  metricPicksHint: 'Candidates waiting for study',
  metricStorage: 'Compressed storage',
  maintTitle: 'Background maintenance',
  autoMaintain: 'Background auto-maintenance',
  autoMaintainHint: 'When on, maintainer sessions wake on the interval below. When off, only pure dialogues sync in real time (0 tokens); use the buttons below at any time, or ask any AI to open a maintainer directory and maintain it.',
  autoMaintainOn: 'Background auto-maintenance on',
  autoMaintainOff: 'Background auto-maintenance off; dialogues still sync',
  syncEnabled: 'Dialogue auto-sync',
  syncInterval: 'Sync interval (min)',
  maintainInterval: 'Auto-maintenance interval (min)',
  maintainIntervalOff: 'Inactive while auto-maintenance is off',
  idleThreshold: 'Session idle threshold (min)',
  idleThresholdHint: 'A session counts as readable after being idle this long',
  tokenLimit: 'Index capacity (tokens)',
  tokenLimitHint: 'Hard cap per brief in this space',
  rangeHint: 'Range {min}-{max}',
  saveSettings: 'Save settings',
  settingsSaved: 'Settings saved',
  memoryMaintainer: 'Memory maintenance (working memory)',
  memoryMaintainerHint: 'Reads pure dialogues and curates the working index and notes under memory/.',
  supervisorMaintainer: 'Supervisor maintenance (imitation & alignment)',
  supervisorMaintainerHint: 'Studies supervisor candidates to imitate and align with how the user judges.',
  sessionPending: 'Not created',
  sessionRunning: 'Running',
  maintainerDir: 'Directory',
  copyDir: 'Copy directory',
  newSession: 'New session',
  newSessionDone: 'Next run starts a fresh {role} session; memory files and dialogues are untouched',
  roleMemory: 'memory',
  roleSupervisor: 'supervisor',
  runNow: 'Maintain now',
  studyNow: 'Study candidates',
  studyHint: 'Only updates QUESTIONS.md.',
  studyTopic: 'Topic (optional)',
  replyTitle: 'Latest reply',
  replyFailed: 'Run failed',
  replyNotRan: 'Did not run: nothing new to process.',
  replyEmpty: 'Finished without a text reply.',
  replySynced: 'synced +{n}',
  briefTitle: 'Briefs',
  briefMemoryTag: 'Working index',
  briefSupervisorTag: 'Supervisor brief',
  briefPlaceholder: 'The file is empty.',
  briefOver: 'Over capacity; trim before saving.',
  briefSaved: 'Saved ({tokens} / {limit} tokens)',
  saveBrief: 'Save',
  revert: 'Revert',
  loading: 'Loading…',
  sourcesTitle: 'External sources',
  sourcesHint: 'DSH sessions sync natively. Other harnesses are discovered, scripted, and registered by the memory maintainer session itself.',
  sourcesEmpty: 'Only DSH so far. Open the memory maintainer directory and ask the session to add other harnesses.',
  sessionsCount: '{n} sessions',
  lastSync: 'Last sync {time}',
  neverSynced: 'Never synced',
  enable: 'Enable',
  disable: 'Disable',
  remove: 'Remove',
  confirmRemove: 'Confirm remove',
  dialoguesTitle: 'Pure-dialogue search',
  dialoguesEmpty: 'No dialogues found.',
  searchPlaceholder: 'Search dialogues…',
  searchBtn: 'Search',
  reviewed: 'Read {m}/{n} turns',
  copyDialogue: 'Copy text',
  exportPath: 'Copy path',
  copiedText: 'Copied dialogue text ({n} turns)',
  snapshotsTitle: 'Snapshots & rollback',
  snapshotsEmpty: 'No snapshots yet.',
  filesCount: '{n} files',
  rollback: 'Roll back',
  confirmRollback: 'Confirm rollback',
  rolledBack: 'Rolled back to snapshot #{id}',
  copied: 'Copied',
  copyFailed: 'Copy failed. Value: {v}',
  dismiss: 'Dismiss',
} as const

type LocaleKey = keyof typeof en

const zh: Record<LocaleKey, string> = {
  ...supervisorZh,
  settingsTabLabel: '记忆',
  bundleSummary: '跨 Harness 长期记忆：本地实时同步纯对话（0 Token），由持久化 DSH 维护会话或任意 Harness 打开维护目录对称维护。',
  bundlePath: '请在「设置 → 记忆」中管理记忆空间、维护会话、总纲与纯对话导出。',
  spaceLabel: '记忆空间',
  rootDir: '根目录',
  copyPath: '复制路径',
  syncNow: '同步对话',
  synced: '纯对话已同步',
  metricDialogues: '纯对话总数',
  metricDialoguesUnit: '{n} 场',
  metricUnreviewed: '待阅',
  metricUnreviewedHint: '维护会话尚未读完',
  metricUnreviewedDone: '已全部读完',
  metricPicks: '监督待研线索',
  metricPicksHint: '等待研究的候选',
  metricStorage: '压缩存储',
  maintTitle: '后台维护',
  autoMaintain: '后台自动维护',
  autoMaintainHint: '开启后按间隔自动唤醒维护会话；关闭后仅实时同步纯对话（0 Token），随时可点下方按钮，或叫任意 AI 打开维护目录去维护。',
  autoMaintainOn: '已开启后台自动维护',
  autoMaintainOff: '已关闭后台自动维护，纯对话仍实时同步',
  syncEnabled: '对话自动同步',
  syncInterval: '同步间隔（分钟）',
  maintainInterval: '自动维护间隔（分钟）',
  maintainIntervalOff: '后台自动维护关闭时不生效',
  idleThreshold: '会话静置阈值（分钟）',
  idleThresholdHint: '会话静置超过该时长后才视为可阅读',
  tokenLimit: '索引容量上限（Tokens）',
  tokenLimitHint: '当前空间单份总纲的硬上限',
  rangeHint: '范围 {min}–{max}',
  saveSettings: '保存配置',
  settingsSaved: '配置已保存',
  memoryMaintainer: '记忆维护（干活记忆）',
  memoryMaintainerHint: '阅读纯对话，整理 memory/ 下的干活索引与资料。',
  supervisorMaintainer: '监督维护（模仿与对齐）',
  supervisorMaintainerHint: '研究监督候选线索，学习并对齐用户的判断方式。',
  sessionPending: '待创建',
  sessionRunning: '运行中',
  maintainerDir: '目录',
  copyDir: '复制目录',
  newSession: '新建会话',
  newSessionDone: '下次运行将新建{role}会话；记忆文件与纯对话库不受影响',
  roleMemory: '记忆维护',
  roleSupervisor: '监督维护',
  runNow: '立即维护',
  studyNow: '研究候选',
  studyHint: '只更新 QUESTIONS.md。',
  studyTopic: '研究主题（可选）',
  replyTitle: '最近一次回复',
  replyFailed: '运行失败',
  replyNotRan: '本次未运行：没有需要处理的新内容。',
  replyEmpty: '已完成，没有文字回复。',
  replySynced: '同步 +{n}',
  briefTitle: '总纲',
  briefMemoryTag: '干活索引',
  briefSupervisorTag: '监督总纲',
  briefPlaceholder: '文件当前为空。',
  briefOver: '已超出容量上限，请精简后再保存。',
  briefSaved: '已保存（{tokens} / {limit} tokens）',
  saveBrief: '保存',
  revert: '还原',
  loading: '读取中…',
  sourcesTitle: '外部来源',
  sourcesHint: 'DSH 会话原生同步；其他 Harness 由记忆维护会话自行探索、编写提取脚本并登记，无需插件硬编码。',
  sourcesEmpty: '目前仅同步 DSH。打开记忆维护目录，让维护会话接入其他 Harness 即可。',
  sessionsCount: '{n} 场',
  lastSync: '最后同步 {time}',
  neverSynced: '尚未同步',
  enable: '启用',
  disable: '停用',
  remove: '移除',
  confirmRemove: '确认移除',
  dialoguesTitle: '纯对话检索',
  dialoguesEmpty: '没有找到纯对话。',
  searchPlaceholder: '搜索纯对话…',
  searchBtn: '搜索',
  reviewed: '已阅 {m}/{n} 轮',
  copyDialogue: '复制原文',
  exportPath: '复制路径',
  copiedText: '已复制纯对话原文（{n} 轮）',
  snapshotsTitle: '快照与回退',
  snapshotsEmpty: '暂无快照。',
  filesCount: '{n} 个文件',
  rollback: '回退',
  confirmRollback: '确认回退',
  rolledBack: '已回退到快照 #{id}',
  copied: '已复制',
  copyFailed: '复制失败，内容：{v}',
  dismiss: '关闭',
}

type Overview = z.infer<typeof overviewSchema>
type SpaceStatus = Overview['spaces'][number]
type UpdateSettingsInput = z.infer<typeof updateSettingsInputSchema>
type DialogueHit = z.infer<typeof dialogueHitSchema>
type BriefTarget = 'memory' | 'supervisor'
type MaintainerRole = 'memory' | 'supervisor'

interface DshMemoryClientApi {
  supervise(input: SupervisorInput): Promise<RemoteResult<SupervisorView>>
  overview(): Promise<RemoteResult<Overview>>
  updateSettings(input: UpdateSettingsInput): Promise<RemoteResult<Overview>>
  readBrief(input: { spaceId: string; target: BriefTarget }): Promise<RemoteResult<z.infer<typeof readBriefOutputSchema>>>
  saveBrief(input: { spaceId: string; target: BriefTarget; content: string }): Promise<RemoteResult<z.infer<typeof memorySaveOutputSchema>>>
  syncSpace(input: { spaceId: string }): Promise<RemoteResult<{ ok: boolean }>>
  maintainNow(input: { spaceId: string }): Promise<RemoteResult<z.infer<typeof maintainOutputSchema>>>
  studyNow(input: { spaceId: string; topic?: string }): Promise<RemoteResult<z.infer<typeof studyOutputSchema>>>
  resetSession(input: { spaceId: string; role?: MaintainerRole }): Promise<RemoteResult<{ ok: boolean }>>
  rollback(input: { spaceId: string; snapshotId: number }): Promise<RemoteResult<z.infer<typeof rollbackOutputSchema>>>
  toggleSource(input: { spaceId: string; name: string; enabled: boolean }): Promise<RemoteResult<{ ok: boolean }>>
  removeSource(input: { spaceId: string; name: string }): Promise<RemoteResult<{ ok: boolean }>>
  listDialogues(input: { spaceId: string; harness?: string; query?: string; limit?: number }): Promise<RemoteResult<{ items: DialogueHit[] }>>
  exportDialogue(input: { spaceId: string; sourceKey: string }): Promise<RemoteResult<z.infer<typeof exportDialogueOutputSchema>>>
}

interface MemoryRemoteBridge {
  readonly ready: Promise<void>
  api(): DshMemoryClientApi
}

interface MemorySettingsInjected {
  bridge: MemoryRemoteBridge
}

type MemoryTabProps = InjectFace<MemorySettingsInjected> & {
  t: (key: string) => string
}

type Translate = (key: LocaleKey) => string
type TranslateFormat = (key: LocaleKey, vars: Record<string, string | number>) => string

function unwrap<T>(res: RemoteResult<T>): T {
  if (res.ok) return res.value
  const msg = (res.error as unknown as { message?: string })?.message
  throw new Error(msg ?? 'remote-request-failed')
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Same formula as src/storage/tokens.ts (copied: the client must not import host modules). */
function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  let cjk = 0
  let ascii = 0
  let other = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      ascii++
    } else if (
      (code >= 0x3000 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++
    } else {
      other++
    }
  }
  return Math.ceil(cjk * 0.65 + ascii * 0.27 + other)
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

function fmtTime(ms: number | null | undefined): string {
  if (!ms) return '-'
  return new Date(ms).toLocaleString()
}

function shortId(id: string): string {
  return `#${id.slice(0, 8)}`
}

const styles = `
.dsh-mem-root { max-width: 840px; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); display: flex; flex-direction: column; gap: 12px; }
.dsh-mem-root *, .dsh-mem-root *::before, .dsh-mem-root *::after { box-sizing: border-box; }
.dsh-mem-card { min-width: 0; display: flex; flex-direction: column; gap: 12px; padding: 14px 16px; border-radius: 12px; border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2)); background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); }
.dsh-mem-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.dsh-mem-inline { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.dsh-mem-stack { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-mem-title { margin: 0; font-size: 13px; font-weight: 600; }
.dsh-mem-muted { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-mem-faint { font-size: 11px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-mem-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-mem-ellipsis { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-mem-error-text { color: var(--dsw-alias-state-error-primary); }

.dsh-mem-btn { flex: none; font: inherit; font-size: 12px; line-height: 18px; padding: 4px 10px; border-radius: 8px; border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: inherit; cursor: pointer; white-space: nowrap; }
.dsh-mem-btn:enabled:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-mem-btn:disabled { opacity: .45; cursor: default; }
.dsh-mem-btn-primary { padding: 5px 14px; font-weight: 500; border-color: transparent; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); }
.dsh-mem-btn-primary:enabled:hover { background: var(--dsw-alias-label-primary); opacity: .86; }
.dsh-mem-btn-ghost { padding: 2px 6px; border-color: transparent; background: transparent; color: var(--dsw-alias-label-secondary); }
.dsh-mem-btn-danger:enabled:hover { background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-interactive-bg-hover)); color: var(--dsw-alias-state-error-primary); }
.dsh-mem-btn[data-confirm=true] { color: var(--dsw-alias-state-error-primary); border-color: currentColor; }

.dsh-mem-input, .dsh-mem-select { height: 30px; min-width: 0; padding: 0 10px; border-radius: 8px; border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: inherit; font: inherit; font-size: 12px; }
.dsh-mem-input:focus-visible, .dsh-mem-select:focus-visible, .dsh-mem-textarea:focus-visible { outline: 1px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); outline-offset: 0; }
.dsh-mem-input[aria-invalid=true] { border-color: var(--dsw-alias-state-error-primary); }
.dsh-mem-textarea { width: 100%; min-height: 220px; padding: 10px 12px; border-radius: 8px; border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: inherit; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.6; resize: vertical; }

.dsh-mem-toast-wrap { position: sticky; top: 8px; z-index: 5; height: 0; margin-bottom: -12px; display: flex; justify-content: center; pointer-events: none; }
.dsh-mem-toast { pointer-events: auto; display: flex; align-items: center; gap: 8px; max-width: min(560px, 100%); padding: 6px 8px 6px 14px; border-radius: 999px; font-size: 12px; background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2)); border: 0.5px solid var(--dsw-alias-border-l2); box-shadow: 0 4px 16px #0000001a; animation: dsh-mem-fade .18s ease-out; overflow-wrap: anywhere; }
.dsh-mem-toast[data-kind=error] { border-radius: 10px; color: var(--dsw-alias-state-error-primary); }
@keyframes dsh-mem-fade { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }

.dsh-mem-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
.dsh-mem-metric { min-width: 0; display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border-radius: 10px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-metric-label { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dsh-mem-metric-value { font-size: 18px; font-weight: 600; line-height: 1.35; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.dsh-mem-metric-value small { margin-left: 3px; font-size: 12px; font-weight: 400; color: var(--dsw-alias-label-secondary); }
.dsh-mem-metric[data-tone=warn] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-2)); }
.dsh-mem-metric[data-tone=warn] .dsh-mem-metric-value { color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)); }

.dsh-mem-switch { position: relative; flex: none; width: 34px; height: 20px; padding: 0; border: 0; border-radius: 999px; cursor: pointer; background: var(--dsw-alias-border-l3, var(--dsw-alias-bg-layer-3)); transition: background .15s; }
.dsh-mem-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px #00000033; transition: transform .15s; }
.dsh-mem-switch[aria-checked=true] { background: var(--dsw-alias-state-success-primary); }
.dsh-mem-switch[aria-checked=true]::after { transform: translateX(14px); }
.dsh-mem-switch:disabled { opacity: .5; cursor: default; }

.dsh-mem-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
.dsh-mem-field { min-width: 0; display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: 10px; border: 0.5px solid var(--dsw-alias-border-l1); transition: opacity .15s; }
.dsh-mem-field[data-dim=true] { opacity: .45; }
.dsh-mem-field-label { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; font-weight: 500; }
.dsh-mem-field .dsh-mem-input { width: 100%; }
.dsh-mem-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.dsh-mem-chip { font: inherit; font-size: 11px; line-height: 18px; padding: 0 8px; border-radius: 999px; border: 0.5px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dsh-mem-chip:enabled:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-mem-chip[aria-pressed=true] { border-color: transparent; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); }

.dsh-mem-duo { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; }
.dsh-mem-session { flex: none; display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border-radius: 999px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 18px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); cursor: default; }
.dsh-mem-session[data-state=running] { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent); }
.dsh-mem-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-mem-dot[data-state=ok] { background: var(--dsw-alias-state-success-primary); }
.dsh-mem-dot[data-state=error] { background: var(--dsw-alias-state-error-primary); }
.dsh-mem-dot[data-state=running] { background: var(--dsw-alias-state-success-primary); animation: dsh-mem-pulse 1.4s ease-out infinite; }
@keyframes dsh-mem-pulse { 0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--dsw-alias-state-success-primary) 60%, transparent); } 70%, 100% { box-shadow: 0 0 0 5px transparent; } }
.dsh-mem-dirline { min-width: 0; display: flex; align-items: center; gap: 6px; padding: 4px 4px 4px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-dirline .dsh-mem-mono { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-mem-card-foot { margin-top: auto; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; }
.dsh-mem-card-foot .dsh-mem-input { flex: 1; min-width: 120px; }

.dsh-mem-reply { border-radius: 10px; border: 0.5px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-base); font-size: 12px; }
.dsh-mem-reply summary { display: flex; align-items: center; gap: 6px; padding: 6px 10px; list-style: none; cursor: pointer; user-select: none; color: var(--dsw-alias-label-secondary); }
.dsh-mem-reply summary::-webkit-details-marker { display: none; }
.dsh-mem-reply summary::before { content: '›'; display: inline-block; width: 8px; transition: transform .15s; }
.dsh-mem-reply[open] summary::before { transform: rotate(90deg); }
.dsh-mem-reply[data-kind=error] summary { color: var(--dsw-alias-state-error-primary); }
.dsh-mem-reply-body { max-height: 240px; overflow-y: auto; padding: 0 12px 10px; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.6; user-select: text; }

.dsh-mem-seg { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px; border-radius: 9px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-seg button { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border: 0; border-radius: 7px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.dsh-mem-seg button[aria-selected=true] { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); box-shadow: 0 1px 2px #0000001a; }
.dsh-mem-seg code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; }
.dsh-mem-seg .dsh-mem-modified { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-warn-primary); }
.dsh-mem-meter { display: flex; align-items: center; gap: 10px; }
.dsh-mem-bar { flex: 1; height: 6px; overflow: hidden; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); }
.dsh-mem-bar > span { display: block; height: 100%; border-radius: inherit; background: var(--dsw-alias-label-secondary); transition: width .2s; }
.dsh-mem-meter[data-tone=warn] .dsh-mem-bar > span { background: var(--dsw-alias-state-warn-primary); }
.dsh-mem-meter[data-tone=over] .dsh-mem-bar > span { background: var(--dsw-alias-state-error-primary); }
.dsh-mem-meter-text { white-space: nowrap; font-size: 12px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
.dsh-mem-meter[data-tone=over] .dsh-mem-meter-text { color: var(--dsw-alias-state-error-primary); font-weight: 500; }

.dsh-mem-list { display: flex; flex-direction: column; }
.dsh-mem-scroll { max-height: 300px; overflow-y: auto; overscroll-behavior: contain; margin: 0 -6px; padding: 0 6px; }
.dsh-mem-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 0; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.dsh-mem-item:first-child { border-top: 0; }
.dsh-mem-item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.dsh-mem-item-title { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dsh-mem-item-title strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.dsh-mem-item-actions { flex: none; display: flex; gap: 6px; }
.dsh-mem-pill { flex: none; padding: 0 7px; border-radius: 999px; font-size: 11px; line-height: 18px; white-space: nowrap; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
.dsh-mem-pill[data-tone=warn] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent); color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)); }
.dsh-mem-pill[data-tone=mono] { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.dsh-mem-empty { padding: 6px 0; font-size: 12px; color: var(--dsw-alias-label-secondary); }

@media (prefers-reduced-motion: reduce) {
  .dsh-mem-dot[data-state=running], .dsh-mem-toast { animation: none; }
}
`

export function MemoryBundleCard({ t }: MemoryTabProps) {
  return (
    <section>
      <p>{t('bundleSummary')}</p>
      <p>{t('bundlePath')}</p>
    </section>
  )
}

function Switch({ checked, disabled, label, onChange }: { checked: boolean; disabled?: boolean; label: string; onChange: (next: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      className="dsh-mem-switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  )
}

function Metric({ label, value, unit, hint, tone }: { label: string; value: ReactNode; unit?: string; hint?: string; tone?: 'warn' }) {
  return (
    <div className="dsh-mem-metric" data-tone={tone}>
      <span className="dsh-mem-metric-label">{label}</span>
      <span className="dsh-mem-metric-value">{value}{unit !== undefined && <small>{unit}</small>}</span>
      {hint !== undefined && <span className="dsh-mem-faint">{hint}</span>}
    </div>
  )
}

interface ReplyInfo {
  at: number
  ran: boolean
  reply?: string
  syncedCount?: number
  error?: string
}

function ReplyBox({ info, t, tf }: { info: ReplyInfo; t: Translate; tf: TranslateFormat }) {
  const body = info.error
    ?? (info.reply?.trim() || t(info.ran ? 'replyEmpty' : 'replyNotRan'))
  return (
    <details className="dsh-mem-reply" data-kind={info.error ? 'error' : 'ok'} open>
      <summary>
        <span>{t(info.error ? 'replyFailed' : 'replyTitle')}</span>
        <span className="dsh-mem-faint">
          {new Date(info.at).toLocaleTimeString()}
          {info.syncedCount !== undefined && ` · ${tf('replySynced', { n: info.syncedCount })}`}
        </span>
      </summary>
      <div className="dsh-mem-reply-body">{body}</div>
    </details>
  )
}

interface MaintainerCardProps {
  t: Translate
  tf: TranslateFormat
  title: string
  hint: string
  sessionId: string | undefined
  running: boolean
  dir: string
  onCopyDir: () => void
  onReset: () => void
  resetBusy: boolean
  primaryLabel: string
  primaryBusy: boolean
  onPrimary: () => void
  reply: ReplyInfo | undefined
  extra?: ReactNode
  note?: string
}

function MaintainerCard(props: MaintainerCardProps) {
  const { t, tf, sessionId, running } = props
  const state = running ? 'running' : sessionId ? 'ok' : 'idle'
  return (
    <div className="dsh-mem-card">
      <div className="dsh-mem-row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
        <div className="dsh-mem-stack">
          <h3 className="dsh-mem-title">{props.title}</h3>
          <span className="dsh-mem-muted">{props.hint}</span>
        </div>
        <span className="dsh-mem-session" data-state={state} title={sessionId ?? t('sessionPending')}>
          <span className="dsh-mem-dot" data-state={state} />
          {sessionId ? shortId(sessionId) : t('sessionPending')}
          {running && <span>· {t('sessionRunning')}</span>}
        </span>
      </div>
      <div className="dsh-mem-dirline" title={props.dir}>
        <span className="dsh-mem-faint">{t('maintainerDir')}</span>
        <span className="dsh-mem-mono">{props.dir || '-'}</span>
        <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" disabled={!props.dir} onClick={props.onCopyDir}>
          {t('copyDir')}
        </button>
      </div>
      {props.extra}
      <div className="dsh-mem-card-foot">
        {props.note !== undefined && <span className="dsh-mem-faint" style={{ marginRight: 'auto' }}>{props.note}</span>}
        <button type="button" className="dsh-mem-btn" disabled={props.resetBusy || props.primaryBusy} onClick={props.onReset}>
          {t('newSession')}
        </button>
        <button type="button" className="dsh-mem-btn dsh-mem-btn-primary" disabled={props.primaryBusy || running} onClick={props.onPrimary}>
          {props.primaryLabel}
        </button>
      </div>
      {props.reply && <ReplyBox key={props.reply.at} info={props.reply} t={t} tf={tf} />}
    </div>
  )
}

type NumField = 'sync' | 'maintain' | 'idle' | 'tokenLimit'
const NUM_RANGES: Record<NumField, { min: number; max: number }> = {
  sync: { min: 1, max: 1440 },
  maintain: { min: 5, max: 10080 },
  idle: { min: 1, max: 1440 },
  tokenLimit: { min: 100, max: 16000 },
}
const MAINTAIN_PRESETS = [
  { label: '6h', value: 360 },
  { label: '12h', value: 720 },
  { label: '24h', value: 1440 },
] as const

interface SettingsDraft {
  enabled?: boolean
  sync?: string
  maintain?: string
  idle?: string
  tokenLimit?: string
}

interface BriefState {
  original: string
  content: string
  limit: number
}

interface ToastState {
  id: number
  kind: 'info' | 'error'
  text: string
}

export function MemorySettingsTab({ bridge, t: rawT }: MemoryTabProps) {
  const t: Translate = rawT
  const tf: TranslateFormat = (key, vars) =>
    rawT(key).replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match))

  const [overview, setOverview] = useState<Overview | null>(null)
  const [selectedId, setSelectedId] = useState('')
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const [toast, setToast] = useState<ToastState | null>(null)
  const [draft, setDraft] = useState<SettingsDraft>({})
  const [replies, setReplies] = useState<Partial<Record<MaintainerRole, ReplyInfo>>>({})
  const [studyTopic, setStudyTopic] = useState('')
  const [briefTarget, setBriefTarget] = useState<BriefTarget>('memory')
  const [briefs, setBriefs] = useState<Partial<Record<BriefTarget, BriefState>>>({})
  const [dialogues, setDialogues] = useState<DialogueHit[]>([])
  const [dialoguesLoaded, setDialoguesLoaded] = useState(false)
  const [query, setQuery] = useState('')
  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const pendingRef = useRef(new Set<string>())
  const spaceRef = useRef('')
  spaceRef.current = selectedId

  const spaces = overview?.spaces ?? []
  const space: SpaceStatus | undefined = spaces.find(s => s.id === selectedId) ?? spaces[0]
  const settings = overview?.settings

  const showToast = (text: string, kind: ToastState['kind'] = 'info') => setToast({ id: Date.now(), kind, text })

  useEffect(() => {
    if (!toast || toast.kind === 'error') return
    const timer = setTimeout(() => setToast(cur => (cur?.id === toast.id ? null : cur)), 2600)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    if (confirmKey === null) return
    const timer = setTimeout(() => setConfirmKey(null), 3000)
    return () => clearTimeout(timer)
  }, [confirmKey])

  const api = async () => {
    await bridge.ready
    return bridge.api()
  }

  const run = async (key: string, fn: () => Promise<void>, onError?: (msg: string) => void) => {
    if (pendingRef.current.has(key)) return
    pendingRef.current.add(key)
    setPending(new Set(pendingRef.current))
    try {
      await fn()
    } catch (err) {
      if (onError) onError(errorText(err))
      else showToast(errorText(err), 'error')
    } finally {
      pendingRef.current.delete(key)
      setPending(new Set(pendingRef.current))
    }
  }
  const busy = (key: string) => pending.has(key)

  const refreshOverview = async (): Promise<Overview> => {
    const ov = unwrap(await (await api()).overview())
    setOverview(ov)
    return ov
  }

  const loadDialogues = async (spaceId: string, q: string) => {
    const trimmed = q.trim()
    const res = unwrap(await (await api()).listDialogues({ spaceId, ...(trimmed ? { query: trimmed } : {}), limit: 50 }))
    if (spaceRef.current !== spaceId) return
    setDialogues(res.items)
    setDialoguesLoaded(true)
  }

  const loadBrief = async (spaceId: string, target: BriefTarget) => {
    const res = unwrap(await (await api()).readBrief({ spaceId, target }))
    if (spaceRef.current !== spaceId) return
    setBriefs(prev => ({ ...prev, [target]: { original: res.content, content: res.content, limit: res.limit } }))
  }

  useEffect(() => {
    void run('overview', async () => {
      const ov = await refreshOverview()
      setSelectedId(ov.spaces.find(s => s.id === 'default')?.id ?? ov.spaces[0]?.id ?? 'default')
    })
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refreshOverview().catch(() => {})
    }, 15_000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!selectedId) return
    setBriefs({})
    setReplies({})
    setDialogues([])
    setDialoguesLoaded(false)
    setDraft(({ tokenLimit: _dropped, ...rest }) => rest)
    void run(`dialogues:${selectedId}`, () => loadDialogues(selectedId, query))
  }, [selectedId])

  const briefMissing = briefs[briefTarget] === undefined
  useEffect(() => {
    if (!selectedId || !briefMissing) return
    void run(`brief-load:${selectedId}:${briefTarget}`, () => loadBrief(selectedId, briefTarget))
  }, [selectedId, briefTarget, briefMissing])

  const copyText = async (value: string, okText: string) => {
    try {
      await navigator.clipboard.writeText(value)
      showToast(okText)
    } catch {
      showToast(tf('copyFailed', { v: value }), 'error')
    }
  }

  const confirmThen = (key: string, fn: () => void) => {
    if (confirmKey === key) {
      setConfirmKey(null)
      fn()
    } else {
      setConfirmKey(key)
    }
  }

  // ---- settings ----
  const savedNums: Record<NumField, number> | null = settings && space
    ? {
        sync: settings.syncIntervalMinutes,
        maintain: settings.maintainIntervalMinutes,
        idle: settings.idleThresholdMinutes,
        tokenLimit: space.memoryTokenLimit,
      }
    : null
  const numValue = (f: NumField): string => draft[f] ?? (savedNums ? String(savedNums[f]) : '')
  const numInvalid = (f: NumField): boolean => {
    const v = draft[f]
    if (v === undefined) return false
    const n = Number(v)
    return v.trim() === '' || !Number.isInteger(n) || n < NUM_RANGES[f].min || n > NUM_RANGES[f].max
  }
  const numChanged = (f: NumField): number | undefined => {
    const v = draft[f]
    if (v === undefined || numInvalid(f) || !savedNums) return undefined
    const n = Number(v)
    return n === savedNums[f] ? undefined : n
  }
  const changes: UpdateSettingsInput = {}
  if (settings && space) {
    if (draft.enabled !== undefined && draft.enabled !== settings.enabled) changes.enabled = draft.enabled
    const sync = numChanged('sync')
    if (sync !== undefined) changes.syncIntervalMinutes = sync
    const maintain = numChanged('maintain')
    if (maintain !== undefined) changes.maintainIntervalMinutes = maintain
    const idle = numChanged('idle')
    if (idle !== undefined) changes.idleThresholdMinutes = idle
    const tokenLimit = numChanged('tokenLimit')
    if (tokenLimit !== undefined) {
      changes.memoryTokenLimit = tokenLimit
      changes.spaceId = space.id
    }
  }
  const settingsDirty = Object.keys(changes).length > 0
  const settingsInvalid = (['sync', 'maintain', 'idle', 'tokenLimit'] as const).some(numInvalid)
  const syncEnabled = draft.enabled ?? settings?.enabled ?? false
  const autoMaintain = settings?.autoMaintain ?? false

  const handleAutoMaintain = (next: boolean) => {
    void run('autoMaintain', async () => {
      const ov = unwrap(await (await api()).updateSettings({ autoMaintain: next }))
      setOverview(ov)
      showToast(t(next ? 'autoMaintainOn' : 'autoMaintainOff'))
    })
  }

  const handleSaveSettings = () => {
    if (!settingsDirty || settingsInvalid) return
    const input = { ...changes }
    void run('settings', async () => {
      const ov = unwrap(await (await api()).updateSettings(input))
      setOverview(ov)
      if (input.spaceId !== undefined && input.memoryTokenLimit !== undefined) {
        const nextLimit = ov.spaces.find(s => s.id === input.spaceId)?.memoryTokenLimit ?? input.memoryTokenLimit
        if (spaceRef.current === input.spaceId) {
          setBriefs(prev => {
            const next: Partial<Record<BriefTarget, BriefState>> = {}
            for (const k of ['memory', 'supervisor'] as const) {
              if (prev[k]) next[k] = { ...prev[k], limit: nextLimit }
            }
            return next
          })
        }
      }
      setDraft({})
      showToast(t('settingsSaved'))
    })
  }

  const numField = (f: NumField, label: LocaleKey, hint: ReactNode, dim = false, extra?: ReactNode) => (
    <div className="dsh-mem-field" data-dim={dim}>
      <span className="dsh-mem-field-label">{t(label)}{extra}</span>
      <input
        className="dsh-mem-input"
        type="number"
        inputMode="numeric"
        min={NUM_RANGES[f].min}
        max={NUM_RANGES[f].max}
        step={1}
        value={numValue(f)}
        aria-invalid={numInvalid(f)}
        disabled={!savedNums}
        onChange={e => {
          const value = e.target.value
          setDraft(d => ({ ...d, [f]: value }))
        }}
      />
      <span className={numInvalid(f) ? 'dsh-mem-faint dsh-mem-error-text' : 'dsh-mem-faint'}>
        {numInvalid(f) ? tf('rangeHint', NUM_RANGES[f]) : hint}
      </span>
    </div>
  )

  // ---- actions ----
  const handleSelectSpace = (id: string) => {
    setSelectedId(id)
  }

  const handleSync = () => {
    if (!space) return
    const spaceId = space.id
    void run('sync', async () => {
      unwrap(await (await api()).syncSpace({ spaceId }))
      await refreshOverview()
      await loadDialogues(spaceId, query)
      showToast(t('synced'))
    })
  }

  const handleMaintain = () => {
    if (!space) return
    const spaceId = space.id
    void run('maintain', async () => {
      const res = unwrap(await (await api()).maintainNow({ spaceId }))
      if (spaceRef.current === spaceId) {
        setReplies(r => ({
          ...r,
          memory: { at: Date.now(), ran: res.ran, syncedCount: res.syncedCount, ...(res.reply !== undefined ? { reply: res.reply } : {}) },
        }))
      }
      await refreshOverview()
      if (spaceRef.current === spaceId) {
        await loadDialogues(spaceId, query)
        if (!briefModified('memory')) await loadBrief(spaceId, 'memory')
      }
    }, msg => {
      if (spaceRef.current === spaceId) setReplies(r => ({ ...r, memory: { at: Date.now(), ran: false, error: msg } }))
    })
  }

  const handleStudy = () => {
    if (!space) return
    const spaceId = space.id
    const topic = studyTopic.trim()
    void run('study', async () => {
      const res = unwrap(await (await api()).studyNow({ spaceId, ...(topic ? { topic } : {}) }))
      if (spaceRef.current === spaceId) {
        setReplies(r => ({
          ...r,
          supervisor: { at: Date.now(), ran: res.ran, ...(res.reply !== undefined ? { reply: res.reply } : {}) },
        }))
      }
      await refreshOverview()
    }, msg => {
      if (spaceRef.current === spaceId) setReplies(r => ({ ...r, supervisor: { at: Date.now(), ran: false, error: msg } }))
    })
  }

  const handleReset = (role: MaintainerRole) => {
    if (!space) return
    const spaceId = space.id
    void run(`reset:${role}`, async () => {
      unwrap(await (await api()).resetSession({ spaceId, role }))
      await refreshOverview()
      showToast(tf('newSessionDone', { role: t(role === 'memory' ? 'roleMemory' : 'roleSupervisor') }))
    })
  }

  const handleSearch = () => {
    if (!space) return
    const spaceId = space.id
    void run('search', () => loadDialogues(spaceId, query))
  }

  const handleExport = (sourceKey: string, mode: 'copy' | 'path') => {
    if (!space) return
    const spaceId = space.id
    void run(`export:${sourceKey}`, async () => {
      const res = unwrap(await (await api()).exportDialogue({ spaceId, sourceKey }))
      if (mode === 'copy') await copyText(res.text, tf('copiedText', { n: res.turnCount }))
      else await copyText(res.filePath, t('copied'))
    })
  }

  const handleToggleSource = (name: string, enabled: boolean) => {
    if (!space) return
    const spaceId = space.id
    void run(`source:${name}`, async () => {
      unwrap(await (await api()).toggleSource({ spaceId, name, enabled }))
      await refreshOverview()
    })
  }

  const handleRemoveSource = (name: string) => {
    if (!space) return
    const spaceId = space.id
    confirmThen(`remove:${name}`, () => {
      void run(`source:${name}`, async () => {
        unwrap(await (await api()).removeSource({ spaceId, name }))
        await refreshOverview()
      })
    })
  }

  const handleRollback = (snapshotId: number) => {
    if (!space) return
    const spaceId = space.id
    confirmThen(`rollback:${snapshotId}`, () => {
      void run(`rollback:${snapshotId}`, async () => {
        unwrap(await (await api()).rollback({ spaceId, snapshotId }))
        setBriefs({})
        await refreshOverview()
        showToast(tf('rolledBack', { id: snapshotId }))
      })
    })
  }

  // ---- brief editor ----
  const brief = briefs[briefTarget]
  const briefTokens = useMemo(() => estimateTokens(brief?.content ?? ''), [brief?.content])
  const briefLimit = brief?.limit ?? 0
  const briefRatio = briefLimit > 0 ? briefTokens / briefLimit : 0
  const briefTone = briefRatio > 1 ? 'over' : briefRatio >= 0.85 ? 'warn' : 'ok'
  const briefDirty = brief !== undefined && brief.content !== brief.original
  const briefModified = (target: BriefTarget) => {
    const b = briefs[target]
    return b !== undefined && b.content !== b.original
  }

  const setBriefContent = (content: string) => {
    const target = briefTarget
    setBriefs(prev => {
      const cur = prev[target]
      return cur ? { ...prev, [target]: { ...cur, content } } : prev
    })
  }

  const handleSaveBrief = () => {
    if (!space || !brief) return
    const spaceId = space.id
    const target = briefTarget
    const content = brief.content
    void run(`brief-save:${target}`, async () => {
      const res = unwrap(await (await api()).saveBrief({ spaceId, target, content }))
      if (spaceRef.current === spaceId) {
        setBriefs(prev => {
          const cur = prev[target]
          return { ...prev, [target]: { original: content, content: cur?.content ?? content, limit: res.limit } }
        })
      }
      showToast(tf('briefSaved', { tokens: res.tokens, limit: res.limit }))
      void refreshOverview().catch(() => {})
    })
  }

  const briefTabs: Array<{ target: BriefTarget; path: string; tag: LocaleKey }> = [
    { target: 'memory', path: 'memory/MEMORY.md', tag: 'briefMemoryTag' },
    { target: 'supervisor', path: 'supervisor/SUPERVISOR.md', tag: 'briefSupervisorTag' },
  ]

  const memoryRunning = (space?.maintainerRunning ?? false) || busy('maintain')
  const sources = space?.sources ?? []
  const snapshots = space?.snapshots ?? []

  return (
    <section className="dsh-mem-root">
      <style>{styles}</style>

      {toast && (
        <div className="dsh-mem-toast-wrap">
          <div className="dsh-mem-toast" data-kind={toast.kind} role={toast.kind === 'error' ? 'alert' : 'status'}>
            <span>{toast.text}</span>
            <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" aria-label={t('dismiss')} title={t('dismiss')} onClick={() => setToast(null)}>×</button>
          </div>
        </div>
      )}

      {/* 1. Space overview */}
      <div className="dsh-mem-card">
        <div className="dsh-mem-row" style={{ alignItems: 'flex-start' }}>
          <div className="dsh-mem-stack" style={{ flex: 1, gap: 6 }}>
            <div className="dsh-mem-inline">
              <span className="dsh-mem-title">{t('spaceLabel')}</span>
              <select
                className="dsh-mem-select"
                value={space?.id ?? ''}
                disabled={spaces.length === 0}
                onChange={e => handleSelectSpace(e.target.value)}
              >
                {spaces.map(s => (
                  <option key={s.id} value={s.id}>{s.label === s.id ? s.id : `${s.label} (${s.id})`}</option>
                ))}
              </select>
            </div>
            {space && (
              <div className="dsh-mem-inline" style={{ flexWrap: 'nowrap' }} title={space.dir}>
                <span className="dsh-mem-faint" style={{ flex: 'none' }}>{t('rootDir')}</span>
                <span className="dsh-mem-mono dsh-mem-ellipsis">{space.dir}</span>
                <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" onClick={() => void copyText(space.dir, t('copied'))}>
                  {t('copyPath')}
                </button>
              </div>
            )}
          </div>
          <button type="button" className="dsh-mem-btn" disabled={!space || busy('sync')} onClick={handleSync}>
            {busy('sync') ? t('loading') : t('syncNow')}
          </button>
        </div>
        {!overview && <div className="dsh-mem-empty">{t('loading')}</div>}
        {space && (
          <div className="dsh-mem-metrics">
            <Metric
              label={t('metricDialogues')}
              value={tf('metricDialoguesUnit', { n: space.dialogueCount })}
            />
            <Metric
              label={t('metricUnreviewed')}
              value={space.unreviewedCount}
              hint={t(space.unreviewedCount > 0 ? 'metricUnreviewedHint' : 'metricUnreviewedDone')}
              {...(space.unreviewedCount > 0 ? { tone: 'warn' as const } : {})}
            />
            <Metric label={t('metricPicks')} value={space.pendingPicksCount} hint={t('metricPicksHint')} />
            <Metric
              label={t('metricStorage')}
              value={<>zstd {fmtBytes(space.totalCompressedBytes)}</>}
              hint={`SQLite ${fmtBytes(space.dbBytes)}`}
            />
          </div>
        )}
      </div>

      {/* 2. Background maintenance */}
      <div className="dsh-mem-card">
        <div className="dsh-mem-row" style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}>
          <div className="dsh-mem-stack">
            <h3 className="dsh-mem-title">{t('autoMaintain')}</h3>
            <span className="dsh-mem-muted">{t('autoMaintainHint')}</span>
          </div>
          <Switch
            checked={autoMaintain}
            disabled={!settings || busy('autoMaintain')}
            label={t('autoMaintain')}
            onChange={handleAutoMaintain}
          />
        </div>
        <div className="dsh-mem-grid">
          <div className="dsh-mem-field">
            <span className="dsh-mem-field-label">
              {t('syncEnabled')}
              <Switch
                checked={syncEnabled}
                disabled={!settings}
                label={t('syncEnabled')}
                onChange={next => setDraft(d => ({ ...d, enabled: next }))}
              />
            </span>
            <input
              className="dsh-mem-input"
              type="number"
              inputMode="numeric"
              min={NUM_RANGES.sync.min}
              max={NUM_RANGES.sync.max}
              step={1}
              value={numValue('sync')}
              aria-label={t('syncInterval')}
              aria-invalid={numInvalid('sync')}
              disabled={!savedNums || !syncEnabled}
              onChange={e => {
                const value = e.target.value
                setDraft(d => ({ ...d, sync: value }))
              }}
            />
            <span className={numInvalid('sync') ? 'dsh-mem-faint dsh-mem-error-text' : 'dsh-mem-faint'}>
              {numInvalid('sync') ? tf('rangeHint', NUM_RANGES.sync) : t('syncInterval')}
            </span>
          </div>
          {numField(
            'maintain',
            'maintainInterval',
            autoMaintain ? tf('rangeHint', NUM_RANGES.maintain) : t('maintainIntervalOff'),
            !autoMaintain,
            <span className="dsh-mem-chips">
              {MAINTAIN_PRESETS.map(p => (
                <button
                  key={p.value}
                  type="button"
                  className="dsh-mem-chip"
                  aria-pressed={numValue('maintain') === String(p.value)}
                  disabled={!savedNums}
                  onClick={() => setDraft(d => ({ ...d, maintain: String(p.value) }))}
                >
                  {p.label}
                </button>
              ))}
            </span>,
          )}
          {numField('idle', 'idleThreshold', t('idleThresholdHint'))}
          {numField('tokenLimit', 'tokenLimit', t('tokenLimitHint'))}
        </div>
        <div className="dsh-mem-row" style={{ justifyContent: 'flex-end' }}>
          {settingsDirty && (
            <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" onClick={() => setDraft({})}>
              {t('revert')}
            </button>
          )}
          <button
            type="button"
            className="dsh-mem-btn dsh-mem-btn-primary"
            disabled={!settingsDirty || settingsInvalid || busy('settings')}
            onClick={handleSaveSettings}
          >
            {t('saveSettings')}
          </button>
        </div>
      </div>

      {/* 3. Two maintainers */}
      {space && (
        <div className="dsh-mem-duo">
          <MaintainerCard
            t={t}
            tf={tf}
            title={t('memoryMaintainer')}
            hint={t('memoryMaintainerHint')}
            sessionId={space.maintainerSessionId}
            running={memoryRunning}
            dir={space.memoryMaintainerDir}
            onCopyDir={() => void copyText(space.memoryMaintainerDir, t('copied'))}
            onReset={() => handleReset('memory')}
            resetBusy={busy('reset:memory')}
            primaryLabel={busy('maintain') ? t('sessionRunning') : t('runNow')}
            primaryBusy={busy('maintain')}
            onPrimary={handleMaintain}
            reply={replies.memory}
          />
          <MaintainerCard
            t={t}
            tf={tf}
            title={t('supervisorMaintainer')}
            hint={t('supervisorMaintainerHint')}
            sessionId={space.supervisorMaintainerSessionId}
            running={busy('study')}
            dir={space.supervisorMaintainerDir}
            onCopyDir={() => void copyText(space.supervisorMaintainerDir, t('copied'))}
            onReset={() => handleReset('supervisor')}
            resetBusy={busy('reset:supervisor')}
            primaryLabel={busy('study') ? t('sessionRunning') : t('studyNow')}
            primaryBusy={busy('study')}
            onPrimary={handleStudy}
            reply={replies.supervisor}
            note={t('studyHint')}
            extra={(
              <input
                className="dsh-mem-input"
                value={studyTopic}
                maxLength={500}
                placeholder={t('studyTopic')}
                aria-label={t('studyTopic')}
                onChange={e => setStudyTopic(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleStudy()
                }}
              />
            )}
          />
        </div>
      )}

      {/* 4. Brief editor */}
      <div className="dsh-mem-card">
        <div className="dsh-mem-row">
          <div className="dsh-mem-inline" style={{ gap: 10 }}>
            <h3 className="dsh-mem-title">{t('briefTitle')}</h3>
            <div className="dsh-mem-seg" role="tablist">
              {briefTabs.map(tab => (
                <button
                  key={tab.target}
                  type="button"
                  role="tab"
                  aria-selected={briefTarget === tab.target}
                  onClick={() => setBriefTarget(tab.target)}
                >
                  <code>{tab.path}</code>
                  <span className="dsh-mem-faint">{t(tab.tag)}</span>
                  {briefModified(tab.target) && <span className="dsh-mem-modified" />}
                </button>
              ))}
            </div>
          </div>
          <div className="dsh-mem-inline">
            {briefDirty && (
              <button type="button" className="dsh-mem-btn dsh-mem-btn-ghost" onClick={() => brief && setBriefContent(brief.original)}>
                {t('revert')}
              </button>
            )}
            <button
              type="button"
              className="dsh-mem-btn dsh-mem-btn-primary"
              disabled={!briefDirty || briefTone === 'over' || busy(`brief-save:${briefTarget}`)}
              onClick={handleSaveBrief}
            >
              {t('saveBrief')}
            </button>
          </div>
        </div>
        <textarea
          className="dsh-mem-textarea"
          value={brief?.content ?? ''}
          disabled={!brief}
          placeholder={brief ? t('briefPlaceholder') : t('loading')}
          spellCheck={false}
          onChange={e => setBriefContent(e.target.value)}
        />
        <div className="dsh-mem-meter" data-tone={briefTone}>
          <div className="dsh-mem-bar">
            <span style={{ width: `${Math.min(100, briefRatio * 100)}%` }} />
          </div>
          <span className="dsh-mem-meter-text">{briefTokens} / {briefLimit || '-'} tokens</span>
        </div>
        {briefTone === 'over' && <span className="dsh-mem-faint dsh-mem-error-text">{t('briefOver')}</span>}
      </div>

      {/* 5a. External sources */}
      <div className="dsh-mem-card">
        <div className="dsh-mem-stack">
          <h3 className="dsh-mem-title">{t('sourcesTitle')}</h3>
          <span className="dsh-mem-muted">{t('sourcesHint')}</span>
        </div>
        <div className="dsh-mem-list dsh-mem-scroll">
          {sources.length === 0 && <div className="dsh-mem-empty">{t('sourcesEmpty')}</div>}
          {sources.map(src => {
            const state = src.lastError ? 'error' : src.enabled ? 'ok' : 'idle'
            return (
              <div key={src.name} className="dsh-mem-item">
                <div className="dsh-mem-item-main">
                  <div className="dsh-mem-item-title">
                    <span className="dsh-mem-dot" data-state={state} />
                    <strong title={src.description ?? src.name}>{src.name}</strong>
                    <span className="dsh-mem-pill">{tf('sessionsCount', { n: src.sessionCount })}</span>
                  </div>
                  <span className="dsh-mem-mono" title={src.scriptPath}>{src.scriptPath}</span>
                  <span className="dsh-mem-faint">
                    {src.lastRunAt ? tf('lastSync', { time: fmtTime(src.lastRunAt) }) : t('neverSynced')}
                    {src.lastError && <span className="dsh-mem-error-text"> · {src.lastError}</span>}
                  </span>
                </div>
                <div className="dsh-mem-item-actions">
                  <button
                    type="button"
                    className="dsh-mem-btn"
                    disabled={busy(`source:${src.name}`)}
                    onClick={() => handleToggleSource(src.name, !src.enabled)}
                  >
                    {src.enabled ? t('disable') : t('enable')}
                  </button>
                  <button
                    type="button"
                    className="dsh-mem-btn dsh-mem-btn-danger"
                    data-confirm={confirmKey === `remove:${src.name}`}
                    disabled={busy(`source:${src.name}`)}
                    onClick={() => handleRemoveSource(src.name)}
                  >
                    {confirmKey === `remove:${src.name}` ? t('confirmRemove') : t('remove')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {/* 5b. Pure-dialogue search */}
      <div className="dsh-mem-card">
        <div className="dsh-mem-row">
          <h3 className="dsh-mem-title">{t('dialoguesTitle')}</h3>
          <div className="dsh-mem-inline" style={{ flexWrap: 'nowrap' }}>
            <input
              className="dsh-mem-input"
              type="search"
              value={query}
              placeholder={t('searchPlaceholder')}
              aria-label={t('searchPlaceholder')}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleSearch()
              }}
            />
            <button type="button" className="dsh-mem-btn" disabled={!space || busy('search')} onClick={handleSearch}>
              {t('searchBtn')}
            </button>
          </div>
        </div>
        <div className="dsh-mem-list dsh-mem-scroll">
          {!dialoguesLoaded && space && <div className="dsh-mem-empty">{t('loading')}</div>}
          {dialoguesLoaded && dialogues.length === 0 && <div className="dsh-mem-empty">{t('dialoguesEmpty')}</div>}
          {dialogues.map(dlg => {
            const unread = dlg.reviewedTurns < dlg.turnCount
            return (
              <div key={dlg.sourceKey} className="dsh-mem-item">
                <div className="dsh-mem-item-main">
                  <div className="dsh-mem-item-title">
                    <span className="dsh-mem-pill" data-tone="mono">{dlg.harness}</span>
                    <strong title={dlg.title || dlg.sessionId}>{dlg.title || dlg.sessionId}</strong>
                    <span className="dsh-mem-pill" {...(unread ? { 'data-tone': 'warn' } : {})}>
                      {tf('reviewed', { m: dlg.reviewedTurns, n: dlg.turnCount })}
                    </span>
                  </div>
                  <span className="dsh-mem-faint">{fmtTime(dlg.updatedAt)} · zstd {fmtBytes(dlg.compressedBytes)}</span>
                </div>
                <div className="dsh-mem-item-actions">
                  <button type="button" className="dsh-mem-btn" disabled={busy(`export:${dlg.sourceKey}`)} onClick={() => handleExport(dlg.sourceKey, 'copy')}>
                    {t('copyDialogue')}
                  </button>
                  <button type="button" className="dsh-mem-btn" disabled={busy(`export:${dlg.sourceKey}`)} onClick={() => handleExport(dlg.sourceKey, 'path')}>
                    {t('exportPath')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {/* 5c. Snapshots */}
      <div className="dsh-mem-card">
        <h3 className="dsh-mem-title">{t('snapshotsTitle')}</h3>
        <div className="dsh-mem-list dsh-mem-scroll">
          {snapshots.length === 0 && <div className="dsh-mem-empty">{t('snapshotsEmpty')}</div>}
          {snapshots.map(snap => {
            const key = `rollback:${snap.id}`
            return (
              <div key={snap.id} className="dsh-mem-item">
                <div className="dsh-mem-item-main">
                  <div className="dsh-mem-item-title">
                    <span className="dsh-mem-pill" data-tone="mono">#{snap.id}</span>
                    <strong title={snap.reason}>{snap.reason}</strong>
                  </div>
                  <span className="dsh-mem-faint" title={snap.files.join('\n')}>
                    {tf('filesCount', { n: snap.files.length })} · {fmtBytes(snap.compressedBytes)} · {fmtTime(snap.createdAt)}
                  </span>
                </div>
                <div className="dsh-mem-item-actions">
                  <button
                    type="button"
                    className="dsh-mem-btn dsh-mem-btn-danger"
                    data-confirm={confirmKey === key}
                    disabled={busy(key)}
                    onClick={() => handleRollback(snap.id)}
                  >
                    {confirmKey === key ? t('confirmRollback') : t('rollback')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </section>
  )
}

function createMemoryRemoteBridge(ctx: Context): MemoryRemoteBridge {
  const remote = (ctx as unknown as { remote?: TypertClientRemote }).remote
  let boundApi: DshMemoryClientApi | undefined
  let resolveBound: (() => void) | undefined
  const boundReady = new Promise<void>(resolve => {
    resolveBound = resolve
  })

  ;(ctx as unknown as {
    inject?: (deps: string[], fn: (remoteCtx: Context) => (() => void) | void) => void
  }).inject?.(['remote', 'remote.dshMemoryRemote'], remoteCtx => {
    try {
      const r = (remoteCtx as unknown as { remote?: { dshMemoryRemote?: DshMemoryClientApi } }).remote
      boundApi = r?.dshMemoryRemote
      if (boundApi !== undefined) resolveBound?.()
    } catch {}
    return () => { boundApi = undefined }
  })

  const mounted: Promise<void> = remote === undefined
    ? Promise.resolve()
    : remote.$mount(memoryRemoteContribution).then(dispose => {
      ;(ctx as unknown as { effect?: (fn: () => () => void, label?: string) => void }).effect?.(
        () => () => { void dispose() },
        'dsh-memory client: remote mount',
      )
    })
  void mounted.catch(() => {})

  const ready: Promise<void> = (async () => {
    await mounted
    if (boundApi !== undefined) return
    await Promise.race([
      boundReady,
      new Promise<void>(resolve => { setTimeout(resolve, 4000) }),
    ])
  })()

  return {
    ready,
    api(): DshMemoryClientApi {
      if (boundApi !== undefined) return boundApi
      try {
        const fromCtx = (ctx as unknown as { get?: (key: string) => unknown }).get?.('remote.dshMemoryRemote') as DshMemoryClientApi | undefined
        if (fromCtx !== undefined) return fromCtx
      } catch {}
      throw new Error('dsh-memory 宿主服务尚未就绪，请先确认插件已启用并重启 DSH。')
    },
  }
}

export function applyMemoryClient(ctx: Context): void {
  const host = ctx as unknown as {
    locale?: {
      register?: (ns: string, dicts: Record<string, Record<string, string>>) => () => void
      bind: (ns: string) => (key: string) => string
    }
    slots?: {
      inject: (slot: string, fn: () => () => void) => () => void
      register: (meta: Record<string, unknown>, component: unknown) => () => void
    }
    effect?: (fn: () => () => void, label?: string) => void
  }
  const slots = host.slots
  if (slots === undefined) return

  if (typeof host.locale?.register === 'function') {
    host.effect?.(() => host.locale!.register!(NS, { en, zh }), 'dsh-memory client: dictionaries')
  }
  const t = host.locale?.bind(NS) ?? ((key: string) => key)
  const bridge = createMemoryRemoteBridge(ctx)
  const injected = (): MemorySettingsInjected => ({ bridge })
  const supervise = async (input: SupervisorInput): Promise<SupervisorView> => {
    await bridge.ready
    return unwrap(await bridge.api().supervise(input))
  }

  const disposers: Array<() => void> = []
  const headerSlot = 'conversation.session.header.utilities'
  const overlaySlot = 'conversation.input.overlay'
  const panelSlot = 'sidebar.right.pane.tab'
  const id = '@shuind/vibe-memory/supervisor'
  const kind = 'vibe-memory-supervisor'
  const injectSupervisor = supervisorChannels(supervise)
  // Register a page, not a replacement for the frame's occupied `rightbar` seat.
  ctx.effect(() => ctx.sidebarRightTabs.register({ id, kind, title: () => t('supervisor') }), 'dsh-memory: supervisor tab')
  disposers.push(
    slots.inject(panelSlot, () => slots.register({
      name: panelSlot, key: id, locale: NS, inject: injectSupervisor,
    }, SupervisorPanel)),
    slots.inject(headerSlot, () =>
      slots.register({
        name: headerSlot,
        id: 'dsh-memory-supervisor',
        order: 35,
        locale: NS,
        inject: (sessionId: SessionId) => ({
          ...injectSupervisor(sessionId),
          toggleSupervisor() {
            const sidebar = ctx.sidebarRight
            // openTab deduplicates only within one pane. Reuse a tab even after a split or drag.
            const tab = sidebar.tabsIn(sessionId).find(item => item.kind === kind)
            if (!tab) sidebar.openTabIn(sessionId, kind)
            else sidebar.dockIn(sessionId, tab.id, !sidebar.isShowingIn(sessionId, tab.id))
          },
        }),
      }, SupervisorEntry),
    ),
    slots.inject(overlaySlot, () =>
      slots.register({
        name: overlaySlot,
        id: 'dsh-memory-suggestion',
        order: 35,
        inject: injectSupervisor,
      }, SupervisorOverlay),
    ),
  )
  disposers.push(
    slots.inject('settings.section', () =>
      slots.register({
        name: 'settings.section',
        id: 'dsh-memory',
        order: 35,
        label: () => t('settingsTabLabel'),
        locale: NS,
        inject: injected,
      }, MemorySettingsTab),
    ),
  )
  disposers.push(
    slots.inject('plugins.bundle.config', () =>
      slots.register({
        name: 'plugins.bundle.config',
        key: '@shuind/vibe-memory',
        locale: NS,
        inject: injected,
      }, MemoryBundleCard),
    ),
  )

  host.effect?.(() => () => {
    for (const off of disposers.splice(0).reverse()) off()
  }, 'dsh-memory: client UI')
}

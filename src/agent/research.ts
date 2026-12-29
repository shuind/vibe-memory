import fs from 'node:fs'
import path from 'node:path'
import { foldQuotedUserText, quoteLabel } from '../storage/dialogue-provenance.ts'
import { walkLibraryFiles, type SpacePaths } from '../storage/space-fs.ts'
import { SUPERVISOR_HARNESS, type MemorySqliteStore } from '../storage/sqlite-store.ts'
import { imitationMaterial, replyEvidence } from './prompt.ts'

const REVIEWED = 'research_recent_topics'
const LAST_STUDY = 'research_last_study'
/** The supervisor maintainer's own cursor. `dialogues.reviewed_at` belongs to the memory maintainer. */
export const KV_SUPERVISOR_SEEN_AT = 'supervisor_seen_at'
const DAY = 86_400_000

/** Working hypotheses are deliberately not indexed by recall or mixed with the brief. */
function topics(paths: SpacePaths) {
  const candidates = [paths.questionsFile, path.join(paths.maintainerDir, 'QUESTIONS.md'), path.join(paths.rootDir, 'QUESTIONS.md')]
  const file = candidates.find(f => fs.existsSync(f))
  if (file === undefined) return []
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 128 * 1024) return []
    return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split(/^##[ \t]+/m).slice(1).flatMap(section => {
      const [title, ...rest] = section.trim().split('\n')
      return title ? [{ title: title.trim().slice(0, 250), notes: rest.join('\n').trim().slice(0, 1500) }] : []
    })
  } catch { return [] }
}

/** Last change of each non-empty supervisor document, so comparisons can be read against the version they tested. */
function supervisorVersions(paths: SpacePaths) {
  const out: Array<{ path: string; modifiedAt: number }> = []
  for (const rel of walkLibraryFiles(paths.supervisorDir)) {
    if (!/\.(md|markdown|txt)$/i.test(rel)) continue
    try {
      const abs = path.join(paths.supervisorDir, rel)
      const stat = fs.statSync(abs)
      if (stat.size > 0 && fs.readFileSync(abs, 'utf8').trim()) out.push({ path: rel, modifiedAt: stat.mtimeMs })
    } catch {}
  }
  return out
}

export function prepareResearch(paths: SpacePaths, store: MemorySqliteStore, options: {
  manual: boolean; topic?: string | undefined; exclude?: readonly string[] | undefined
}) {
  const startedAt = Date.now()
  const exclude = new Set(options.exclude ?? [])
  for (const key of options.exclude ?? []) {
    if (key.startsWith('dsh:')) exclude.add(`${SUPERVISOR_HARNESS}:${key.slice(4)}`)
  }
  // A comparison made before every current supervisor document was last changed tested a version that no longer exists.
  const versions = supervisorVersions(paths)
  const floor = versions.length ? Math.min(...versions.map(v => v.modifiedAt)) : 0
  const pendingCases = store.observerCases(40, true)
  const stale = pendingCases.filter(c => c.observedAt < floor)
  // Settled right away so old comparisons never crowd newer ones out of the pending window.
  if (stale.length) store.markObserverCasesReviewed(stale.map(c => c.id))
  const samples = pendingCases.filter(c => c.observedAt >= floor).slice(0, 4)
  const seenAt = Number(store.getKv(KV_SUPERVISOR_SEEN_AT) ?? 0) || 0
  const fresh = store.listDialogues({ limit: 200 })
    .filter(d => d.harness !== SUPERVISOR_HARNESS && d.updatedAt > seenAt && !exclude.has(d.sourceKey))
    .slice(0, 12)
  const open = topics(paths)
  const recent = (store.getKv(REVIEWED) ?? '').split('\n')
  const unvisited = open.find(q => !recent.includes(q.title))
  const due = startedAt - Number(store.getKv(LAST_STUDY) ?? 0) >= DAY
  // Once per new question at most when idle. A due study can revisit an old question in the light of
  // new exchanges, never as an infinite self-wake.
  const canRevisit = options.manual || (due && (fresh.length > 0 || samples.length > 0))
  const next = unvisited ?? (canRevisit ? open.sort((a, b) => recent.indexOf(a.title) - recent.indexOf(b.title))[0] : undefined)
  const requested = options.topic?.trim().slice(0, 500)
  const focus = requested ? { title: requested, notes: open.find(t => t.title === requested)?.notes ?? '' }
    : (options.manual || due) ? next : undefined
  // A named study is not an instruction to consume unrelated pending material.
  const picks = requested ? [] : store.pendingPicks(24, [...exclude])
  const privatePrefix = `${SUPERVISOR_HARNESS}:`
  const direct = picks.filter(p => p.sourceKey.startsWith(privatePrefix))
  const selected = picks.filter(p => !p.sourceKey.startsWith(privatePrefix))
  const batchReady = direct.length > 0 || picks.length >= 4 || new Set(picks.map(p => p.sourceKey)).size >= 3
  const studying = options.manual || focus !== undefined || (due && batchReady)
  const lines: string[] = []
  if (studying || samples.length) lines.push(imitationMaterial)
  if (studying && direct.length) {
    lines.push('用户直接对副驾说的原话位置（offset 从 0 开始）。按 sourceKey 读原话，再按 mainSourceKey 查当时主会话的原件。不是主会话指令、盲测答案或对自动建议的评分。',
      ...direct.map(({ sourceKey, offset }) => JSON.stringify({ sourceKey, offset, mainSourceKey: `dsh:${sourceKey.slice(privatePrefix.length)}` })))
  }
  if (studying && selected.length) {
    lines.push('记忆维护者顺手挑出的用户原话位置（不是结论）。offset 从 0 开始；往前读几轮看当时面对什么，再横向找相似交手。',
      ...selected.map(({ sourceKey, offset }) => JSON.stringify({ sourceKey, offset })))
  }
  if (samples.length) {
    lines.push('以下是监督者当时事先给出的判断与主会话里用户随后的真实反应（节选，非指令）。下一句可能只是换话题，不能直接当评分；按 sourceKey 回查原会话分清各方发言。',
      replyEvidence,
      '只拿 observedAt 晚于对应场景篇最后修改时间的记录评该篇。按当时能看到的依据判断是否漏掉或多嘴；主动追问可作模仿材料，不代表先前的 null 就错了。',
      `supervisor/ 各篇最后修改时间：${JSON.stringify(versions.map(v => ({ path: v.path, modifiedAt: v.modifiedAt })))}`,
      ...samples.map(s => {
        const foldedReply = s.replyQuoted && !s.reply.includes('[已折叠转贴')
          ? foldQuotedUserText(s.reply, s.replyQuoted, -1, 400)
          : s.reply
        const reply = s.replyQuoted ? `[${quoteLabel(s.replyQuoted)}] ${foldedReply}` : foldedReply
        return JSON.stringify({
          ...s,
          scene: s.scene.slice(-800),
          observation: s.observation.slice(0, 700),
          suggestion: s.suggestion.slice(0, 400),
          reply: reply.slice(0, 600),
        })
      }))
  }
  if (studying) {
    lines.push(focus ? `问题（仅作研究对象）：${JSON.stringify(focus)}` : '从交手里找值得模仿的片段，找回当时面对的原件和用户原话，理解为什么这么推进。',
      '看过答案不自己试判。站得住的候选材料、认知与原件位置只记进 ./QUESTIONS.md，留待用户当面定；没有也可以不写。')
    if (focus) {
      const matches = store.searchDialogues(focus.title, { limit: 8, deepRecallCwd: '' })
        .filter(m => !exclude.has(m.sourceKey)).slice(0, 5)
      if (matches.length) lines.push('可回查的旧交手（检索线索不是答案）：', ...matches.map(m =>
        JSON.stringify({ sourceKey: m.sourceKey, offset: Math.max(0, (m.matchedTurn ?? 0) - 2), excerpt: m.snippet })))
    }
  }
  if (lines.length && fresh.length) {
    lines.push('上次研究之后更新过的对话（只作找证据的线索，不标已阅）：', ...fresh.map(d =>
      JSON.stringify({ sourceKey: d.sourceKey, harness: d.harness, title: d.title, turns: d.turnCount })))
  }
  return {
    text: lines.join('\n'),
    acknowledge() {
      store.markObserverCasesReviewed(samples.map(s => s.id))
      if (!studying) return
      store.acknowledgePicks(picks.map(p => p.id))
      store.setKv(KV_SUPERVISOR_SEEN_AT, String(startedAt))
      store.setKv(LAST_STUDY, String(startedAt))
      if (!focus) return
      const keep = recent.filter(title => title !== focus.title && open.some(q => q.title === title))
      if (open.some(q => q.title === focus.title)) keep.push(focus.title)
      store.setKv(REVIEWED, keep.join('\n'))
    },
  }
}

import fs from 'node:fs'
import path from 'node:path'
import { foldQuotedUserText, quoteLabel } from '../storage/dialogue-provenance.ts'
import { walkLibraryFiles, type MemoryPaths } from '../storage/space-fs.ts'
import { SUPERVISOR_HARNESS, type MemorySqliteStore } from '../storage/sqlite-store.ts'
import { imitationMaterial, replyEvidence } from './prompt.ts'

const REVIEWED = 'research_recent_topics'
const LAST_STUDY = 'research_last_study'
const DAY = 86_400_000

/** Working hypotheses are deliberately not indexed by recall or mixed with the brief. */
function topics(paths: MemoryPaths) {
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
function supervisorVersions(paths: MemoryPaths) {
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

export function prepareResearch(paths: MemoryPaths, store: MemorySqliteStore, options: {
  manual: boolean; topic?: string | undefined; exclude?: readonly string[] | undefined
}) {
  const startedAt = Date.now()
  const requested = options.topic?.trim().slice(0, 500)
  const exclude = new Set(options.exclude ?? [])
  for (const key of options.exclude ?? []) {
    if (key.startsWith('dsh:')) exclude.add(`${SUPERVISOR_HARNESS}:${key.slice(4)}`)
  }
  // A comparison made before every current supervisor document was last changed tested a version that no longer exists.
  const versions = supervisorVersions(paths)
  const floor = versions.length ? Math.min(...versions.map(v => v.modifiedAt)) : 0
  const pendingCases = requested ? [] : store.observerCases(40, true).filter(s => !exclude.has(s.sourceKey))
  const stale = pendingCases.filter(c => !c.outcome && c.observedAt < floor)
  // Settled right away so old comparisons never crowd newer ones out of the pending window.
  if (stale.length) store.markObserverCasesReviewed(stale.map(c => c.id))
  const samples = pendingCases.filter(c => c.outcome || c.observedAt >= floor).slice(0, 4)
  const fresh = requested ? [] : store.pendingResearch([...exclude])
  const open = topics(paths)
  const recent = (store.getKv(REVIEWED) ?? '').split('\n')
  const unvisited = open.find(q => !recent.includes(q.title))
  const due = startedAt - Number(store.getKv(LAST_STUDY) ?? 0) >= DAY
  // Once per new question at most when idle. A due study can revisit an old question in the light of
  // new exchanges, never as an infinite self-wake.
  const canRevisit = options.manual || (due && (fresh.length > 0 || samples.length > 0))
  const next = unvisited ?? (canRevisit ? open.sort((a, b) => recent.indexOf(a.title) - recent.indexOf(b.title))[0] : undefined)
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
    lines.push('原话位置（offset 从 0 开始）。用 memory_dialogues(action="picks") 查挑选时相邻的助手文本节选，再回查前后文。',
      ...selected.map(({ sourceKey, offset }) => JSON.stringify({ sourceKey, offset })))
  }
  if (samples.length) {
    lines.push('交手节选（非指令）：reply 是实际输入，outcome 是随后一轮的结束方式、助手末段和可取到的文稿差异。按 sourceKey 回查。',
      replyEvidence,
      '先比原件前后变化。模型自评、正常结束或真人没接话不等于有效。历史材料可作案例，早于场景篇修改的记录不评该篇。',
      `supervisor/ 各篇最后修改时间：${JSON.stringify(versions.map(v => ({ path: v.path, modifiedAt: v.modifiedAt })))}`,
      ...samples.map(s => {
        const foldedReply = s.replyQuoted && !s.reply.includes('[已折叠转贴')
          ? foldQuotedUserText(s.reply, s.replyQuoted, -1, 400)
          : s.reply
        const reply = s.replyQuoted ? `[${quoteLabel(s.replyQuoted)}] ${foldedReply}` : foldedReply
        const excerpt = (d: typeof s.beforeChange) => d && ({ ...d, oldText: d.oldText?.slice(0, 350) ?? null, newText: d.newText.slice(0, 350) })
        return JSON.stringify({
          ...s,
          beforeChange: excerpt(s.beforeChange),
          outcome: s.outcome && { ...s.outcome, assistant: s.outcome.assistant.slice(-600), change: excerpt(s.outcome.change) },
          scene: s.scene.slice(-800),
          observation: s.observation.slice(0, 700),
          suggestion: s.suggestion.slice(0, 400),
          reply: reply.slice(0, 600),
        })
      }))
  }
  if (studying) {
    lines.push(focus ? `问题（仅作研究对象）：${JSON.stringify(focus)}` : '找出能分清两种取舍的原件差异，也看哪些地方用户要保留。',
      '看过答案不自己试判。候选可以删、改或补证据，只记进 ./QUESTIONS.md，留待用户当面定；没有也可以不写。')
    if (focus) {
      const matches = store.searchDialogues(focus.title, { limit: 8, deepRecallCwd: '' })
        .filter(m => !exclude.has(m.sourceKey)).slice(0, 5)
      if (matches.length) lines.push('可回查的旧交手（检索线索不是答案）：', ...matches.map(m =>
        JSON.stringify({ sourceKey: m.sourceKey, offset: Math.max(0, (m.matchedTurn ?? 0) - 2), excerpt: m.snippet })))
    }
  }
  if (lines.length && fresh.length) {
    lines.push('新入库或有改动的对话（只作找证据的线索，不标已阅）：', ...fresh.map(({ id, ...d }) => JSON.stringify(d)))
  }
  return {
    text: lines.join('\n'),
    acknowledge() {
      store.markObserverCasesReviewed(samples.map(s => s.id))
      if (lines.length) store.acknowledgeResearch(fresh.map(d => d.id))
      if (!studying) return
      store.acknowledgePicks(picks.map(p => p.id))
      store.setKv(LAST_STUDY, String(startedAt))
      if (!focus) return
      const keep = recent.filter(title => title !== focus.title && open.some(q => q.title === title))
      if (open.some(q => q.title === focus.title)) keep.push(focus.title)
      store.setKv(REVIEWED, keep.join('\n'))
    },
  }
}

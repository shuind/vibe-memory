import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { StoredDialogue } from '../contracts/types.ts'
import type { MemorySqliteStore } from '../storage/sqlite-store.ts'
import type { SpacePaths } from '../storage/space-fs.ts'
import { ObserverAgent } from './observer-model.ts'
import { contrasts, decks, digest, directVerdict, normalize, paperFor, parseBallot, score, type Paper, type Ruling } from './judgment.ts'

export interface ExamOptions {
  sourceKey?: string | undefined
  replyOffset?: number | undefined
  snapshotId?: number | undefined
  domain?: string | undefined
  revision?: string | undefined
}

interface Question extends Paper {
  family: string; source: string; actual: string; expected: Ruling
  snapshotId: number | null; before: string[]; after: string[]
}
const pending = new WeakSet<MemorySqliteStore>()
const familyKey = (group: string) => `exam:source:${digest(group)}`
const workKey = (work: string) => `exam:work:${digest(normalize(work))}`

function oldMemory(store: MemorySqliteStore, id: number, clues: string) {
  const files = store.loadSnapshot(id)?.files
  const sup = files?.['supervisor/SUPERVISOR.md']?.trim() || files?.['SUPERVISOR.md']?.trim()
  const mem = files?.['memory/MEMORY.md']?.trim() || files?.['MEMORY.md']?.trim()
  const briefs = [sup, mem].filter((s): s is string => !!s)
  if (!files || !briefs.length) return []
  const memory = briefs.map(s => s.slice(0, 7000))
  const matches = Object.entries(files)
    .filter(([k]) => /^(?:memory|supervisor|library)\/.+\.(md|markdown|txt)$/i.test(k) && !/(?:^|\/)(?:MEMORY|SUPERVISOR)\.md$/i.test(k))
    .map(([key, content]) => {
      const words = new Set((key + ' ' + content.slice(0, 160)).toLowerCase().match(/[a-z]{3,}|[\u4e00-\u9fff]{2}/g) ?? [])
      return { content, weight: [...words].filter(t => clues.includes(t)).length }
    }).sort((a,b) => b.weight - a.weight)
  for (const m of matches.slice(0, 4)) if (m.weight) memory.push(m.content.slice(0, 4500))
  return memory
}

/** A direction or an isolated idea may pass without the whole work passing. */
function fromDialogue(store: MemorySqliteStore, doc: StoredDialogue, i: number, options: ExamOptions): Question | undefined {
  const answer = doc.turns[i], submission = doc.turns[i - 1]
  if (!Number.isSafeInteger(i) || answer?.role !== 'user' || answer.adoption || submission?.role !== 'assistant') return
  const expected = directVerdict(answer.text)
  const work = submission.text.trim()
  if (!expected || work.length < 160 || work.length > 24000 || !submission.timestamp || !answer.timestamp
    || submission.timestamp > answer.timestamp || store.getKv(familyKey(doc.sourceKey)) || store.getKv(workKey(work))) return
  if (/file:\/\/|已提交|已安装|已推送|写好了|已完成测试|测试通过|落盘|已生成|memory_blind_test|盲测|维护会话|跑完了|要我.*[吗？]/.test(work)) return
  const cutoff = Math.min(submission.timestamp, answer.timestamp - 1)
  const snap = store.listSnapshots(100).find(s => s.createdAt <= cutoff && (options.snapshotId === undefined || s.id === options.snapshotId))
  if (!snap) return
  const context = doc.turns.slice(Math.max(0, i-5), i-1).map(t => `${t.role}: ${t.text.slice(-1800)}`)
  const memory = oldMemory(store, snap.id, (context.join(' ') + work).toLowerCase())
  if (!memory.length) return
  return { family: doc.sourceKey, source: `${doc.sourceKey}#${i}`, actual: answer.text, expected,
    target: '只按上文这一次交付的用途，这份东西本身值得肯定吗？肯定一个构思不等于认可整部作品。',
    work, context, snapshotId: snap.id, before: options.revision ? memory : [],
    after: options.revision ? [...memory, options.revision] : memory }
}

function pick(store: MemorySqliteStore, paths: SpacePaths, options: ExamOptions, exclude: string) {
  const forbidden = new Set([exclude, `dsh:${store.getKv('maintainer_session_id')}`])
  if (options.sourceKey) {
    if (options.revision || options.domain) throw new Error('留出复试由插件另抽未用会话，不能指定题目。')
    const match = store.resolveDialogue(options.sourceKey)
    if (match.status !== 'found' || forbidden.has(match.dialogue.sourceKey)) throw new Error('会话不唯一、不存在或为当前会话。')
    const q = fromDialogue(store, match.dialogue, options.replyOffset ?? -1, options)
    if (!q) throw new Error('该题已用，或缺少明确的作品取舍、完整交稿、时间与交稿前快照。概念纠正和操作指令不算考题。')
    return {domain:'指定交稿', questions:[q]}
  }
  if (options.replyOffset !== undefined || options.snapshotId !== undefined) throw new Error('指定位置时必须提供 sourceKey。')
  for (const d of decks(paths)) {
    if (options.domain && d.domain !== options.domain) continue
    const available = d.cases.filter(c => c.role === 'test' && !forbidden.has(c.family)
      && !store.getKv(familyKey(c.family)) && !store.getKv(workKey(c.work)))
    const first = available.find(c => available.some(b => b.ruling !== c.ruling))
    if (!first) continue
    const second = available.find(c => c.ruling !== first.ruling)!
    const refs = contrasts(d, new Set([first.family, second.family]))
    if (!refs.length && !options.revision) continue
    const base = refs.length ? [JSON.stringify(refs)] : []
    const questions: Question[] = [first, second].map(c => ({
      family:c.family, source:c.source, work:c.work, expected:c.ruling, actual:c.response,
      context:[], target:c.target, snapshotId:null,
      before: options.revision ? base : [], after: options.revision ? [...base, options.revision] : base,
    }))
    return {domain:d.domain, questions}
  }
  if (options.domain) throw new Error('该领域没有未用的正反交稿对。不能拿一边的题或其他领域凑数。')
  const questions: Question[] = []
  for (const meta of store.listDialogues({limit: 100})) {
    if (forbidden.has(meta.sourceKey) || meta.rawChars > 2_000_000 || store.getKv(familyKey(meta.sourceKey))) continue
    const doc = store.getDialogue(meta.sourceKey)
    if (!doc) continue
    for (let i = doc.turns.length - 1; i > 0; i--) {
      const q = fromDialogue(store, doc, i, options)
      if (!q || questions.some(p => q.expected === p.expected || normalize(q.work) === normalize(p.work))) continue
      questions.push(q)
      break
    }
    if (questions.length === 2) break
  }
  if (!questions.length) throw new Error('没有新的合格盲题。需要有交稿前快照的原件和明确取舍；不拿普通纠正和操作指令凑题。')
  return {domain:'历史交稿', questions}
}

/** All readings are independent. No grades, replies, identifiers or other ballots go into a paper. */
export async function blindExam(store: MemorySqliteStore, paths: SpacePaths, input: ExamOptions, exclude: string,
  predict: (paper: string) => Promise<string>) {
  if (pending.has(store)) throw new Error('本空间已有盲测在进行。')
  pending.add(store)
  try {
    const options = { ...input, revision: input.revision?.trim() }
    const revision = options.revision
    if (revision !== undefined && (!revision || revision.length > 900 || !store.getKv('exam:last')))
      throw new Error('请先完成一批盲测，再提交最多 900 字的待验证认识。')
    const {domain, questions} = pick(store, paths, options, exclude)
    const transfer = questions[0]!.snapshotId === null
    for (const q of questions) {
      const added = q.after.join('\n')
      if (revision && (revision.includes(q.family) || q.before.some(s => s.includes(revision)))
        || (normalize(q.actual).length >= 6 && normalize(added).includes(normalize(q.actual)))
        || normalize(added).includes(normalize(q.work).slice(0, 90)))
        throw new Error('参照或修订与考题重合，未考试。')
    }
    const results = []
    for (const q of questions) {
      const before = parseBallot(await predict(paperFor(q, q.before)), q.work)
      const after = parseBallot(await predict(paperFor(q, q.after)), q.work)
      results.push({ source: q.source, snapshotId:q.snapshotId, target:q.target, expected:q.expected, actual:q.actual,
        before, after, control:score(q.expected,before), result:score(q.expected,after) })
    }
    const gained = results.filter(r => r.result === '相符' && r.control !== '相符').length
    const lost = results.filter(r => r.result !== '相符' && r.control === '相符').length
    const report = { domain, examinedAt:Date.now(), results, gained, lost,
      mode: transfer ? '跨材料迁移（非同期快照）' : '交稿前快照',
      comparison: revision ? '原参照与附修订' : transfer ? '无记忆与正反原例' : '无记忆与旧记忆',
      verdict: results.length < 2 ? '单题，不判断提升' : lost ? '有退步' : !gained ? '未见增益'
        : results.every(r => r.result === '相符') ? '本组有改善，须换题复验' : '未同时分清正反例',
    }
    store.commitExam(questions.flatMap(q => [familyKey(q.family), workKey(q.work)]), JSON.stringify(report))
    return report
  } finally { pending.delete(store) }
}

export type ExamReport = Awaited<ReturnType<typeof blindExam>>
export function showExam(report: ExamReport) {
  return [`${report.domain} · ${report.mode} · ${report.comparison}：${report.verdict}。`,
    ...report.results.map(r => `「${r.actual}」 对照 ${r.control} → 实验 ${r.result}。依据：${r.after.quote || r.after.basis}`),
  ].join('\n')
}

export async function runBlindExam(ctx: Context, parent: Agent, store: MemorySqliteStore, paths: SpacePaths,
  options: ExamOptions, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(240_000)])
  return blindExam(store, paths, options, `dsh:${parent.id}`, async paper => {
    deadline.throwIfAborted()
    const reader = new ObserverAgent(ctx, parent, () => !deadline.aborted, 'exam')
    try { return await reader.run(paper, deadline) } finally { await reader.dispose() }
  })
}

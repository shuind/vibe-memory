import fs from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MemorySqliteStore } from '../storage/sqlite-store.ts'
import { walkLibraryFiles, type MemoryPaths } from '../storage/space-fs.ts'
import { ObserverAgent } from './observer-model.ts'
import { decks, digest, normalize, paperFor, parseBallot, score, type Paper, type Ruling } from './judgment.ts'

/**
 * Optional side evidence for deliverables that live in the dialogue text itself (ideas, plans, explanations).
 * Cards come from the local deck only. History cannot be mined honestly: the reply is on the next line, and the
 * current supervisor/ was distilled from those very conversations.
 */
export interface ExamOptions {
  domain?: string | undefined
  revision?: string | undefined
  replace?: string | undefined
}

interface Question extends Paper {
  family: string; source: string; actual: string; expected: Ruling
  before: string[]; after: string[]
}
const pending = new WeakSet<MemorySqliteStore>()
const familyKey = (group: string) => `exam:source:${digest(group)}`
const workKey = (work: string) => `exam:work:${digest(normalize(work))}`

/** Bounded exam excerpts, not a simulation of the live observer's tool choices. */
function supervisorMemory(paths: MemoryPaths): string[] {
  const out: string[] = []
  const brief = fs.existsSync(paths.supervisorFile) ? fs.readFileSync(paths.supervisorFile, 'utf8').trim() : ''
  if (brief) out.push(brief.slice(0, 7000))
  for (const rel of walkLibraryFiles(paths.supervisorDir, '', new Set(['SUPERVISOR.md']))) {
    if (!/\.(md|markdown|txt)$/i.test(rel)) continue
    try { out.push(fs.readFileSync(path.join(paths.supervisorDir, rel), 'utf8').slice(0, 4500)) } catch {}
    if (out.length >= 8) break
  }
  return out
}

function pick(store: MemorySqliteStore, paths: MemoryPaths, options: ExamOptions) {
  const memory = supervisorMemory(paths)
  const { revision, replace } = options
  let after = memory
  if (replace !== undefined) {
    if (!replace.trim() || replace.length > 900 || revision === undefined || revision === replace) {
      throw new Error('replace 需给出原文，revision 需给出不同的新文或空串（删除）。')
    }
    const matches = memory.filter(text => text.includes(replace))
    if (matches.length !== 1 || matches[0]!.indexOf(replace) !== matches[0]!.lastIndexOf(replace)) {
      throw new Error('原文在本次盲测的记忆节选中未唯一命中，未考试。')
    }
    after = memory.map(text => text.replace(replace, () => revision)).filter(text => text.trim())
  } else if (revision) after = [...memory, revision]
  const written = normalize(memory.join('\n'))
  // A card already quoted in supervisor/ is an answer key, not a test.
  const leaked = (work: string, response: string) => written.includes(normalize(work).slice(0, 90))
    || (normalize(response).length >= 6 && written.includes(normalize(response)))
  for (const d of decks(paths)) {
    if (options.domain && d.domain !== options.domain) continue
    const available = d.cases.filter(c => c.role === 'test' && !leaked(c.work, c.response)
      && !store.getKv(familyKey(c.family)) && !store.getKv(workKey(c.work)))
    const first = available.find(c => available.some(b => b.ruling !== c.ruling))
    if (!first) continue
    const second = available.find(c => c.ruling !== first.ruling)!
    const questions: Question[] = [first, second].map(c => ({
      family: c.family, source: c.source, work: c.work, expected: c.ruling, actual: c.response,
      context: [], target: c.target,
      before: revision === undefined ? [] : memory, after,
    }))
    return { domain: d.domain, questions }
  }
  throw new Error(options.domain
    ? '该领域没有未用、未写进 supervisor/ 的正反交稿对。'
    : '本地题库没有可用的正反交稿对。盲测只是正文交付类的旁证，可以不做。')
}

/** All readings are independent. No grades, replies, identifiers or other ballots go into a paper. */
export async function blindExam(store: MemorySqliteStore, paths: MemoryPaths, input: ExamOptions,
  predict: (paper: string) => Promise<string>) {
  if (pending.has(store)) throw new Error('已有盲测在进行。')
  pending.add(store)
  try {
    const options = { ...input, revision: input.replace === undefined ? input.revision?.trim() : input.revision }
    const revision = options.revision
    if (revision !== undefined && ((!revision && options.replace === undefined) || revision.length > 900 || !store.getKv('exam:last')))
      throw new Error('请先完成一批盲测，再提交最多 900 字的待验证认识。')
    const { domain, questions } = pick(store, paths, options)
    for (const q of questions) {
      const added = q.after.join('\n')
      if (revision && (revision.includes(q.family) || (options.replace === undefined && q.before.some(s => s.includes(revision))))
        || (normalize(q.actual).length >= 6 && normalize(added).includes(normalize(q.actual)))
        || normalize(added).includes(normalize(q.work).slice(0, 90)))
        throw new Error('参照或修订与考题重合，未考试。')
    }
    const results = []
    for (const q of questions) {
      const before = parseBallot(await predict(paperFor(q, q.before)), q.work)
      const after = parseBallot(await predict(paperFor(q, q.after)), q.work)
      results.push({ source: q.source, target: q.target, expected: q.expected, actual: q.actual,
        before, after, control: score(q.expected, before), result: score(q.expected, after) })
    }
    const gained = results.filter(r => r.result === '相符' && r.control !== '相符').length
    const lost = results.filter(r => r.result !== '相符' && r.control === '相符').length
    const report = { domain, examinedAt: Date.now(), results, gained, lost,
      comparison: revision === undefined ? '无记忆与现有 supervisor/' : options.replace === undefined
        ? '现有 supervisor/ 与附修订' : revision ? '现有 supervisor/ 与替换版' : '现有 supervisor/ 与删减版',
      memoryVersions: [questions[0]!.before, questions[0]!.after].map(texts => digest(JSON.stringify(texts))),
      verdict: results.length < 2 ? '单题，不判断提升' : lost ? '有退步' : !gained ? '未见增益'
        : results.every(r => r.result === '相符') ? '本组有改善，须换题复验' : '未同时分清正反例',
    }
    store.commitExam(questions.flatMap(q => [familyKey(q.family), workKey(q.work)]), JSON.stringify(report))
    return report
  } finally { pending.delete(store) }
}

export type ExamReport = Awaited<ReturnType<typeof blindExam>>
export function showExam(report: ExamReport) {
  return [`${report.domain} · ${report.comparison}：${report.verdict}。`,
    ...report.results.map(r => `「${r.actual}」 对照 ${r.control} → 实验 ${r.result}。依据：${r.after.quote || r.after.basis}`),
  ].join('\n')
}

export async function runBlindExam(ctx: Context, parent: Agent, store: MemorySqliteStore, paths: MemoryPaths,
  options: ExamOptions, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(240_000)])
  return blindExam(store, paths, options, async paper => {
    deadline.throwIfAborted()
    const reader = new ObserverAgent(ctx, parent, () => !deadline.aborted, 'exam')
    try { return await reader.run(paper, deadline) } finally { await reader.dispose() }
  })
}

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  buildMemoryRemoteDescriptors, listDocumentsOutputSchema, QUESTIONS_PATH,
  readDocumentInputSchema, readDocumentOutputSchema,
} from '../src/contracts/remote-schema.ts'
import { normalizeMemorySettings } from '../src/contracts/settings.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'
import { DshMemoryRemote } from '../src/runtime/remote.ts'
import { readMemoryBrief } from '../src/storage/documents.ts'
import { resolveMemoryPaths } from '../src/storage/space-fs.ts'

function browser(t: TestContext) {
  const rootDir = fs.mkdtempSync(join(tmpdir(), 'vibe-documents-'))
  const settings = normalizeMemorySettings({ dir: join(rootDir, 'custom') })
  const paths = resolveMemoryPaths(settings)
  const runtime = new MemoryRuntime({ getSettings: () => settings })
  const remote = new DshMemoryRemote(new Context(), { runtime })
  t.after(async () => {
    await runtime.dispose()
    fs.rmSync(rootDir, { recursive: true, force: true })
  })
  const write = (relative: string, content: string | Buffer) => {
    const file = join(paths.rootDir, relative)
    fs.mkdirSync(dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    return file
  }
  const read = (path: string) => remote.readDocument({ path })
  const list = () => remote.listDocuments()
  return { rootDir, paths, write, read, list }
}

test('document RPCs list nested Markdown and workspace tags, preserving raw text on demand', async t => {
  const { paths, write, read, list } = browser(t)
  const methods = buildMemoryRemoteDescriptors().map(descriptor => descriptor.method)
  assert.ok(methods.includes('listDocuments') && methods.includes('readDocument'))
  const memory = '\uFEFF---\r\nworkspaces: ["C:/a, b", "~/work"]\r\n---\r\n# 笔记\r\n'
  const supervisor = '---\nworkspaces:\n  - /workspace/app\n---\n# Plan'
  const docs = [
    { path: 'memory/project/笔记.md', scope: 'memory', content: memory, workspaces: ['C:/a, b', '~/work'] },
    { path: 'supervisor/plan.md', scope: 'supervisor', content: supervisor, workspaces: ['/workspace/app'] },
    { path: 'archive/retired.MD', scope: 'archive', content: '', workspaces: [] },
    { path: QUESTIONS_PATH, scope: 'questions', content: 'Question?', workspaces: [] },
  ]
  for (const { path, content } of docs) write(path, content)
  for (const path of ['memory/MEMORY.md', 'supervisor/SUPERVISOR.md', 'memory/.hidden.md', 'archive/.dir/a.md',
    'memory/a.txt', 'maintainer/supervisor/AGENTS.md', 'maintainer/memory/QUESTIONS.md', 'AGENTS.md']) write(path, 'excluded')
  const { items } = listDocumentsOutputSchema.parse(await list())
  assert.deepEqual(items, docs.map(({ content, ...rest }) => ({ ...rest, sizeBytes: Buffer.byteLength(content) })))
  for (const { path, content } of docs) {
    assert.ok(readDocumentInputSchema.safeParse({ path }).success)
    assert.deepEqual(readDocumentOutputSchema.parse(await read(path)), { path, content })
  }
  assert.equal(readMemoryBrief(paths, 'memory'), 'excluded')
  assert.equal(readMemoryBrief(paths, 'supervisor'), 'excluded')
  assert.equal(fs.existsSync(paths.metaDir), false)
})

test('no implicit layout writes, sibling directory access, or placeholder for missing QUESTIONS', async t => {
  const { rootDir, paths, read, list, write } = browser(t)
  fs.mkdirSync(join(rootDir, 'sibling', 'memory'), { recursive: true })
  fs.writeFileSync(join(rootDir, 'sibling', 'memory', 'secret.md'), 'outside')
  assert.deepEqual(await list(), { items: [] })
  assert.deepEqual(await read(QUESTIONS_PATH), { path: QUESTIONS_PATH, content: '' })
  await assert.rejects(read('memory/secret.md'), /not found/)
  assert.equal(fs.existsSync(paths.rootDir), false)
  fs.unlinkSync(write(QUESTIONS_PATH, 'gone'))
  assert.deepEqual(await read(QUESTIONS_PATH), { path: QUESTIONS_PATH, content: '' })
  assert.equal(fs.existsSync(paths.questionsFile), false)
})

test('invalid paths are rejected both by the wire schema and by direct remote calls', async t => {
  const { write, read } = browser(t)
  const absolute = write('memory/a.md', 'allowed')
  const invalid = [
    '', absolute, '/memory/a.md', 'C:/memory/a.md', '//server/share/a.md', 'memory//a.md',
    'memory\\a.md', 'memory/../archive/a.md', 'memory/./a.md', 'memory/a.md:other.md', 'memory/b\0.md',
    'memory/a.md/', 'memory/a.txt', 'memory/.hidden.md', 'archive/.hidden/a.md', 'archive/nul.md',
    `memory/${'x'.repeat(1024)}.md`, 'archive/dot./a.md', 'memory/../maintainer/supervisor/QUESTIONS.md',
    'memory/MEMORY.md', 'memory/memory.MD', 'supervisor/SUPERVISOR.md', 'supervisor/supervisor.md',
    'QUESTIONS.md', 'maintainer/memory/QUESTIONS.md', 'maintainer/supervisor/AGENTS.md', '.meta/notes.md',
  ]
  for (const path of invalid) {
    assert.equal(readDocumentInputSchema.safeParse({ path }).success, false, path)
    await assert.rejects(read(path), /Invalid memory document path/, path)
  }
})

test('a junction replacing the memory root is rejected', async t => {
  const { paths, rootDir, list, read } = browser(t)
  const outside = join(rootDir, 'other')
  fs.mkdirSync(join(outside, 'memory'), { recursive: true })
  fs.writeFileSync(join(outside, 'memory', 'note.md'), 'outside')
  fs.symlinkSync(outside, paths.rootDir, 'junction')
  await assert.rejects(list(), /Invalid memory directory/)
  await assert.rejects(read('memory/note.md'), /Invalid memory directory/)
})

test('junctions in document trees and QUESTIONS path and hard-linked files never escape the root', async t => {
  const { paths, rootDir, read, list, write } = browser(t)
  const outside = join(rootDir, 'other')
  fs.mkdirSync(outside)
  for (const file of ['note.md', 'QUESTIONS.md', 'MEMORY.md']) fs.writeFileSync(join(outside, file), 'outside')
  for (const dir of [paths.memoryDir, join(paths.archiveDir, 'link'), paths.supervisorMaintainerDir]) {
    fs.mkdirSync(dirname(dir), { recursive: true })
    fs.symlinkSync(outside, dir, 'junction')
  }
  write('supervisor/safe.md', 'normal')
  fs.linkSync(join(outside, 'note.md'), join(paths.supervisorDir, 'hard.md'))
  assert.deepEqual((await list()).items.map(item => item.path), ['supervisor/safe.md'])
  for (const path of ['memory/note.md', 'archive/link/note.md', QUESTIONS_PATH, 'supervisor/hard.md']) {
    await assert.rejects(read(path), /Invalid memory document/)
  }
  assert.throws(() => readMemoryBrief(paths, 'memory'), /Invalid memory document/)
})

test('a document replaced with a link after listing is rechecked before reading', async t => {
  const { read, list, write } = browser(t)
  const file = write('memory/note.md', 'safe')
  const other = write('maintainer/memory/AGENTS.md', 'must not read')
  assert.equal((await list()).items.length, 1)
  fs.unlinkSync(file)
  try { fs.symlinkSync(other, file, 'file') } catch (error) {
    // Windows may require developer mode for file symlinks; still exercise replacement.
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    fs.linkSync(other, file)
  }
  assert.deepEqual(await list(), { items: [] })
  await assert.rejects(read('memory/note.md'), /Invalid memory document/)
})

test('only bounded regular UTF-8 documents can be read', async t => {
  const { paths, write, read, list } = browser(t)
  const limit = 512 * 1024
  write('memory/limit.md', 'a'.repeat(limit))
  write('memory/large.md', 'x'.repeat(limit + 1))
  write('memory/binary.md', Buffer.from([0xff, 0xfe]))
  fs.mkdirSync(join(paths.memoryDir, 'folder.md'))
  assert.deepEqual((await list()).items.map(item => item.path), ['memory/limit.md'])
  assert.equal((await read('memory/limit.md')).content.length, limit)
  await assert.rejects(read('memory/large.md'), /512 KiB/)
  await assert.rejects(read('memory/binary.md'), /UTF-8/)
  await assert.rejects(read('memory/folder.md'), /Invalid memory document/)
})

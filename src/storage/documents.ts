/** Read-only Markdown browser. Never initialize the memory directory or follow links from its tree. */
import { isUtf8 } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import { documentScope, QUESTIONS_PATH, type MemoryDocument } from '../contracts/remote-schema.ts'
import { parseOptionalFrontmatter } from './library-index.ts'
import { briefFileLabel, walkLibraryFiles, type BriefTarget, type MemoryPaths } from './space-fs.ts'

const MAX_DOCUMENT_BYTES = 512 * 1024 // Same ceiling as the recall index.
const FRONTMATTER_BYTES = 8192
const MAX_DOCUMENTS_PER_SCOPE = 1024

function memoryRoot(paths: MemoryPaths): string | undefined {
  const stat = fs.lstatSync(paths.rootDir, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isDirectory()) throw new Error('Invalid memory directory')
  return fs.realpathSync.native(paths.rootDir)
}

function checkedDirectory(root: string, relative: string): string | undefined {
  let dir = root
  for (const part of relative.split('/')) {
    dir = path.join(dir, part)
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) return
    if (!stat.isDirectory()) throw new Error('Invalid memory document directory')
  }
  return dir
}

/** Only called for allowlisted documents or one of the two fixed brief paths. */
function readMarkdown(root: string | undefined, relative: string, preview = false) {
  if (!root || !checkedDirectory(root, path.posix.dirname(relative))) return
  const file = path.join(root, relative)
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!before) return
  if (!before.isFile() || before.nlink !== 1n) throw new Error('Invalid memory document')

  // Check the actual handle before reading: a maintainer may have replaced the file
  // between enumeration and open. Native realpath also rejects Windows path aliases.
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd, { bigint: true })
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || fs.realpathSync.native(file) !== file) {
      throw new Error('Invalid or changed memory document')
    }
    if (stat.size > MAX_DOCUMENT_BYTES) throw new Error('Memory document exceeds 512 KiB')
    const sizeBytes = Number(stat.size)
    const bytes = Buffer.alloc(preview ? Math.min(sizeBytes, FRONTMATTER_BYTES) : sizeBytes)
    if (fs.readSync(fd, bytes) !== bytes.length) throw new Error('Memory document changed while reading')
    if (bytes.includes(0) || (bytes.length === sizeBytes && !isUtf8(bytes))) throw new Error('Invalid UTF-8 memory document')
    return { sizeBytes, content: bytes.toString('utf8') }
  } finally {
    fs.closeSync(fd)
  }
}

export function readMemoryBrief(paths: MemoryPaths, target: BriefTarget): string {
  if (target !== 'memory' && target !== 'supervisor') throw new Error('Invalid brief target')
  return readMarkdown(memoryRoot(paths), `${target}/${briefFileLabel(target)}`)?.content ?? ''
}

export function readMemoryDocument(paths: MemoryPaths, relative: string): { path: string; content: string } {
  const scope = documentScope(relative)
  if (!scope) throw new Error('Invalid memory document path')
  const file = readMarkdown(memoryRoot(paths), relative)
  if (!file && scope !== 'questions') throw new Error('Memory document not found')
  return { path: relative, content: file?.content ?? '' }
}

export function listMemoryDocuments(paths: MemoryPaths): MemoryDocument[] {
  const root = memoryRoot(paths)
  if (!root) return []
  const items: MemoryDocument[] = []
  const add = (relative: string): void => {
    const scope = documentScope(relative)
    if (!scope) return
    try {
      const file = readMarkdown(root, relative, true)
      if (!file) return
      const { workspaces } = parseOptionalFrontmatter(file.content.split(/\r?\n/, 32))
      items.push({ path: relative, scope, workspaces: workspaces.slice(0, 32), sizeBytes: file.sizeBytes })
    } catch { /* Ignore unreadable, unsafe or concurrently removed files. */ }
  }
  for (const scope of ['memory', 'supervisor', 'archive']) {
    let dir: string | undefined
    try { dir = checkedDirectory(root, scope) } catch { continue }
    if (!dir) continue
    const start = items.length
    for (const rel of walkLibraryFiles(dir)) {
      add(`${scope}/${rel}`)
      if (items.length - start >= MAX_DOCUMENTS_PER_SCOPE) break
    }
  }
  add(QUESTIONS_PATH)
  return items
}

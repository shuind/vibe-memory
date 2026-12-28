import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

type Command = 'install' | 'doctor' | 'uninstall'
interface Options {
  skillPath: string
  harness?: string
  json: boolean
  dryRun: boolean
  force: boolean
}

const owner = '@shuind/vibe-memory'
const skillDir = (root: string) => path.join(root, 'skills', 'vibe-memory')
const entry = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })

// Look up executables without running anything found on the user's PATH.
function executable(name: string): string | null {
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1', ''] : ['']
  for (const raw of (process.env.PATH ?? '').split(path.delimiter)) {
    const dir = raw.replace(/^"|"$/g, '')
    if (!path.isAbsolute(dir)) continue
    for (const ext of extensions) {
      const file = path.join(dir, name + ext)
      try {
        if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue
        fs.accessSync(file, fs.constants.X_OK)
        return file
      } catch { /* Not executable. */ }
    }
  }
  return null
}

function discover(home: string) {
  function fromEnv(key: string, fallback: string) {
    const value = process.env[key]?.trim()
    if (!value) return fallback
    return path.resolve(value.replace(/^~(?=[\\/]|$)/, () => home))
  }
  const codex = fromEnv('CODEX_HOME', path.join(home, '.codex'))
  const claude = fromEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'))
  const pi = fromEnv('PI_CODING_AGENT_DIR', path.join(home, '.pi', 'agent'))
  const google = path.join(home, '.gemini')
  const gemini = path.join(fromEnv('GEMINI_CLI_HOME', home), '.gemini')
  const antigravity = ['config', 'antigravity', 'antigravity-cli'].map(dir => path.join(google, dir))
  const hasAg = antigravity.some(dir => fs.existsSync(dir))
  // Antigravity also creates ~/.gemini, which alone is then not evidence of Gemini CLI.
  const hasGemini = gemini === google && hasAg
    ? ['settings.json', 'skills', 'tmp', 'extensions'].some(file => fs.existsSync(path.join(gemini, file)))
    : fs.existsSync(gemini)

  function host(harness: string, bins: string[], roots: string[], configured: boolean, custom = false) {
    const cliPath = bins.map(executable).find(Boolean) ?? null
    return { harness, cliPath, detected: configured || !!cliPath, custom, dirs: roots.map(skillDir) }
  }
  return [
    host('codex', ['codex'], [codex], fs.existsSync(codex), !!process.env.CODEX_HOME),
    host('claude-code', ['claude'], [claude], fs.existsSync(claude)),
    host('antigravity', ['agy', 'antigravity'], antigravity, hasAg),
    host('gemini-cli', ['gemini'], [gemini], hasGemini, gemini !== google),
    host('pi', ['pi'], [pi], fs.existsSync(pi), !!process.env.PI_CODING_AGENT_DIR),
  ]
}

function destinations(home: string, selected?: string) {
  const shared = skillDir(path.join(home, '.agents'))
  const hosts = discover(home)
  const harnesses = hosts.filter(h => !selected || h.harness === selected)
  if (!harnesses.length) throw new Error(`Unknown harness: ${selected}. Choose ${hosts.map(h => h.harness).join(', ')}.`)

  // A pre-existing native skill (including one we don't own) must never be shadowed
  // by a new shared copy. Explicit --harness installs are scoped to that client.
  const crossTool = hosts.filter(h => h.harness !== 'claude-code')
  const share = !selected && !crossTool.some(h => h.custom || h.dirs.some(entry))
  const targets = new Map<string, string[]>()
  function add(dir: string, harness: string) {
    const names = targets.get(dir) ?? []
    names.push(harness)
    targets.set(dir, names)
  }
  for (const host of harnesses) {
    const local = host.dirs.filter(entry)
    for (const dir of local) add(dir, host.harness)
    const active = selected || host.detected
    if (host.harness !== 'claude-code' && (entry(shared) || (share && active))) {
      if (active) add(shared, host.harness)
    } else if (!local.length && active) {
      add(host.dirs[0]!, host.harness)
    }
  }
  // Also allow cleanup after the last client was removed.
  if (!selected && entry(shared) && !targets.has(shared)) targets.set(shared, [])
  return { harnesses, shared, targets }
}

// The installed SKILL.md is byte-for-byte the packaged document. Never infer
// ownership from the skill name, its contents alone or a directory existing.
function receipt(content: Buffer): string {
  return `${owner} sha256:${createHash('sha256').update(content).digest('hex')}\n`
}

function skillStatus(file: string, marker: string, packaged: Buffer | undefined) {
  const dir = path.dirname(file)
  for (let p = dir; p !== path.dirname(p) && p !== os.homedir(); p = path.dirname(p)) {
    const stat = entry(p)
    if (stat && !stat.isDirectory()) return 'unsafe'
  }
  if (!entry(dir)) return 'missing'
  const meta = entry(marker)
  if (!meta) return 'unmanaged'
  const data = entry(file)
  if (!data) return 'modified'
  if (!data.isFile() || !meta.isFile() || data.nlink !== 1 || meta.nlink !== 1) return 'unsafe'
  if (meta.size > 256 || data.size > 1024 * 1024) return 'unmanaged'
  const content = fs.readFileSync(file)
  if (fs.readFileSync(marker, 'utf8') !== receipt(content)) return 'modified'
  return !packaged || content.equals(packaged) ? 'current' : 'outdated'
}

function replace(file: string, data: Buffer | string) {
  const temp = `${file}.${randomUUID()}.tmp`
  fs.writeFileSync(temp, data, { flag: 'wx' })
  try { fs.renameSync(temp, file) } finally { fs.rmSync(temp, { force: true }) }
}

function manageTarget(cmd: Command, opts: Options, dir: string, packaged: Buffer | undefined, shared: boolean) {
  const file = path.join(dir, 'SKILL.md')
  const marker = path.join(dir, '.vibe-memory.sha256')
  const status = skillStatus(file, marker, packaged)
  const skip = (reason: string) => ({ status, action: 'skip', changed: false, reason })
  if (cmd === 'doctor') return { status, action: 'inspect', changed: false }
  if (status === 'unsafe' || status === 'unmanaged' || status === 'modified') return skip('Protected; left untouched.')
  if (shared && opts.harness) return skip(`Shared skill; use ${cmd} without --harness.`)
  if (cmd === 'uninstall' && status === 'missing') return skip('Not installed.')
  if (cmd === 'install' && status === 'current' && !opts.force) return skip('Already current.')
  const action = cmd === 'uninstall' ? 'uninstall' : status === 'missing' ? 'install' : status === 'outdated' ? 'update' : 'reinstall'
  if (!opts.dryRun) {
    if (action === 'uninstall') {
      fs.unlinkSync(file)
      fs.unlinkSync(marker)
      if (!fs.readdirSync(dir).length) fs.rmdirSync(dir)
    } else if (action === 'install') {
      fs.mkdirSync(path.dirname(dir), { recursive: true })
      fs.mkdirSync(dir)
      fs.writeFileSync(file, packaged!, { flag: 'wx' })
      fs.writeFileSync(marker, receipt(packaged!), { flag: 'wx' })
    } else {
      replace(file, packaged!)
      replace(marker, receipt(packaged!))
    }
  }
  return { status, action, changed: !opts.dryRun }
}

export async function manageSkills(cmd: Command, opts: Options): Promise<number> {
  const print = (value: unknown) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`)
  const message = (err: unknown) => err instanceof Error ? err.message : String(err)
  const aliases: Record<string, string> = { claude: 'claude-code', gemini: 'gemini-cli', agy: 'antigravity' }
  try {
    const id = opts.harness?.trim().toLowerCase()
    const { harnesses, shared, targets } = destinations(os.homedir(), id && (aliases[id] ?? id))
    const manifest = fileURLToPath(import.meta.resolve('@shuind/vibe-memory/package.json'))
    const { version, bin } = JSON.parse(fs.readFileSync(manifest, 'utf8'))
    const cli = { version, path: path.resolve(path.dirname(manifest), bin['vibe-memory']), onPath: executable('vibe-memory') }
    const packaged = cmd === 'uninstall' ? undefined : fs.readFileSync(opts.skillPath)
    if (packaged && !packaged.length) throw new Error(`Empty skill: ${opts.skillPath}`)
    let failed = false
    const results = Array.from(targets, ([dir, names]) => {
      const target = { harnesses: names, path: path.join(dir, 'SKILL.md'), shared: dir === shared }
      try {
        return { ...target, ...manageTarget(cmd, opts, dir, packaged, target.shared) }
      } catch (err) {
        failed = true
        return { ...target, status: 'error', action: 'skip', changed: false, reason: message(err) }
      }
    })
    const { dryRun, skillPath } = opts
    if (opts.json) {
      print({ command: cmd, dryRun, cli, skillPath, harnesses, targets: results })
    } else {
      print(`vibe-memory ${cli.version} | ${cli.path} | PATH: ${cli.onPath ?? 'not found'}`)
      print(`${cmd}${dryRun ? ' (dry run)' : ''} | packaged skill: ${skillPath}`)
      for (const h of harnesses) print(`${h.harness}: ${h.cliPath ?? (h.detected ? 'directory detected' : 'not detected')}`)
      if (!results.length) print('No supported harness detected. Use --harness <name> to select a target.')
      for (const r of results) {
        const label = r.shared ? `shared: ${r.harnesses.join(', ')}` : r.harnesses.join(', ')
        print(`[${label}] ${r.status} -> ${r.action} | ${r.path}${'reason' in r ? ` | ${r.reason}` : ''}`)
      }
    }
    return failed ? 1 : 0
  } catch (err) {
    const error = message(err)
    print(opts.json ? { command: cmd, error } : error)
    return 1
  }
}

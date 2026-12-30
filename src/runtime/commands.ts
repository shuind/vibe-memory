/** `/memory` slash command for status, sync, manual maintenance, export, reset, and rollback. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MemoryRuntime } from './manager.ts'

interface CommandInvocation {
  commandId: string
  agent: Agent
  rawInput: string
  signal: AbortSignal
}

type CommandResult =
  | { kind: 'success'; text?: string }
  | { kind: 'error'; text: string }

interface CommandsRuntime {
  register(definition: {
    name: string
    description: string
    input: { hint: string }
    handler: (invocation: CommandInvocation) => CommandResult | Promise<CommandResult>
  }): () => void
}

const USAGE = 'Usage: /memory [status | sync | run | study [topic] | exam [last | domain] | export | reset | rebuild | rollback <id>]'

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

export function registerMemoryCommand(ctx: Context, runtime: MemoryRuntime): () => void {
  const commands = ctx.get('commands') as unknown as CommandsRuntime | undefined
  if (commands === undefined || typeof commands.register !== 'function') return () => {}

  return commands.register({
    name: 'memory',
    description: 'Manage memory or study a question across past conversations.',
    input: { hint: USAGE.slice('Usage: /memory '.length) },
    async handler(invocation): Promise<CommandResult> {
      const sessionId = String(invocation.agent.id)
      const parts = invocation.rawInput.trim().split(/\s+/).filter(Boolean)
      const sub = (parts[0] ?? 'status').toLowerCase()
      const unknownFlag = parts.find(part => part.startsWith('--'))
      if (unknownFlag) return { kind: 'error', text: `Unknown option: ${unknownFlag}\n${USAGE}` }

      try {
        if (sub === 'status') {
          const st = runtime.getStatus()
          const ratio = st.totalRawChars > 0
            ? `${((st.totalCompressedBytes / Math.max(1, st.totalRawChars)) * 100).toFixed(1)}%`
            : 'n/a'
          return {
            kind: 'success',
            text: [
              `Directory: ${st.dir}`,
              `MEMORY.md: ${st.memoryTokens} / ${st.memoryTokenLimit} tokens (${formatBytes(st.memoryBytes)})`,
              `Pure Dialogues: ${st.dialogueCount} stored (${st.unreviewedCount} unreviewed), zstd=${formatBytes(st.totalCompressedBytes)} (ratio ${ratio}), db=${formatBytes(st.dbBytes)}`,
              `Registered external sources: ${st.sources.length > 0 ? st.sources.map(s => `${s.name}(${s.enabled ? 'on' : 'off'})`).join(', ') : '(none yet)'}`,
              `Memory maintainer session: ${st.maintainerSessionId ?? '(not started yet)'}`,
              `Supervisor maintainer session: ${st.supervisorMaintainerSessionId ?? '(not started yet)'}${st.maintainerRunning ? ' [running]' : ''}`,
            ].join('\n'),
          }
        }

        if (sub === 'sync') {
          const res = await runtime.sync(invocation.signal)
          return {
            kind: 'success',
            text: `Synced +${res.totalIngested} dialogues (DSH +${res.dshIngested}, external sources ${res.externalResults.length})${res.errors.length > 0 ? `\nErrors:\n- ${res.errors.join('\n- ')}` : ''}`,
          }
        }

        if (sub === 'run') {
          if (runtime.getStatus().maintainerSessionId === sessionId) {
            return { kind: 'error', text: '已在记忆维护会话里，直接说即可。' }
          }
          const res = await runtime.maintain({ manual: true, signal: invocation.signal })
          return {
            kind: 'success',
            text: `记忆维护完成（同步 +${res.sync.totalIngested}）。${res.reply ? `\n\n${res.reply}` : ''}`,
          }
        }

        if (sub === 'study' || sub === 'exam') {
          if (sub === 'exam' && parts.length > 2) return { kind: 'error', text: USAGE }
          if (sub === 'exam' && parts[1] === 'last') return { kind: 'success', text: runtime.lastExam() }
          if (runtime.getStatus().supervisorMaintainerSessionId === sessionId) {
            return { kind: 'error', text: '已在监督维护会话里，直接说想研究的问题即可。' }
          }
          const res = await runtime.study({
            manual: true, signal: invocation.signal,
            ...(sub === 'study' ? { topic: parts.slice(1).join(' ') } : {}),
            ...(sub === 'exam' ? { exam: { parent: invocation.agent, ...(parts.length === 2 ? { domain: parts[1]! } : {}) } } : {}),
          })
          return {
            kind: 'success',
            text: sub === 'exam' ? res.reply ?? '没有可核对的结果。' : `监督研究完成。${res.reply ? `\n\n${res.reply}` : ''}`,
          }
        }

        if (sub === 'export') {
          const exported = await runtime.exportLiveDshSession(sessionId)
          return {
            kind: 'success',
            text: `Exported clean pure dialogue (${exported.turnCount} turns, no tool/thinking noise):\n${exported.filePath}`,
          }
        }

        if (sub === 'reset') {
          await runtime.resetMaintainerSession()
          return {
            kind: 'success',
            text: 'Reset both maintainer sessions. memory/, supervisor/, archive/, and pure-dialogue SQLite are untouched.',
          }
        }

        if (sub === 'rebuild') {
          const res = await runtime.rebuild()
          return {
            kind: 'success',
            text: `Cleared markdown memories (saved snapshot #${res.snapshotId}) and marked ${res.dialoguesReset} dialogues unreviewed. Open maintainer/memory or run \`/memory run\` to rebuild memory/; open maintainer/supervisor to rebuild supervisor/ face to face.`,
          }
        }

        if (sub === 'rollback') {
          const id = Number(parts[1])
          if (!Number.isInteger(id) || id <= 0) {
            return { kind: 'error', text: 'Usage: /memory rollback <snapshot-id>' }
          }
          const res = runtime.rollbackSnapshot(id)
          return {
            kind: 'success',
            text: `Rolled back to snapshot #${res.restoredId} (${res.files.length} files restored).`,
          }
        }

        return { kind: 'error', text: USAGE }
      } catch (err) {
        return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
      }
    },
  })
}

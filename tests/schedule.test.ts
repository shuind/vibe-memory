import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  dueScheduledSlot,
  nextScheduledSlot,
  normalizeMaintainTimes,
  SCHEDULE_GRACE_WINDOW_MS,
} from '../src/contracts/schedule.ts'
import { MEMORY_SETTINGS_DEFAULTS, normalizeMemorySettings } from '../src/contracts/settings.ts'
import { mergeWithSharedConfig, writeSharedConfigPatch } from '../src/storage/shared-config.ts'
import { ensureMemoryLayout, resolveMemoryPaths } from '../src/storage/space-fs.ts'
import { MemorySqliteStore } from '../src/storage/sqlite-store.ts'
import { MemoryRuntime } from '../src/runtime/manager.ts'

function localMs(year: number, month: number, day: number, hour: number, minute: number): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}

test('normalizeMaintainTimes deduplicates, sorts, filters invalid entries and enforces cap', () => {
  assert.deepEqual(normalizeMaintainTimes(['23:00', '03:00', '23:00', '25:99', 'bad']), ['03:00', '23:00'])
  assert.deepEqual(normalizeMaintainTimes([]), ['03:00'])
  assert.equal(normalizeMaintainTimes(['01:00', '02:00', '03:00', '04:00', '05:00', '06:00', '07:00']).length, 6)
})

test('dueScheduledSlot fires within grace window, skips missed slots, deduplicates and crosses midnight', () => {
  const slot = localMs(2026, 12, 30, 3, 0)
  // Before slot
  assert.equal(dueScheduledSlot(localMs(2026, 12, 30, 2, 59), ['03:00'], 0), null)
  // Within 30-min grace window
  assert.equal(dueScheduledSlot(localMs(2026, 12, 30, 3, 10), ['03:00'], 0), slot)
  // Already attempted for this slot
  assert.equal(dueScheduledSlot(localMs(2026, 12, 30, 3, 10), ['03:00'], slot), null)
  assert.equal(dueScheduledSlot(localMs(2026, 12, 30, 3, 10), ['03:00'], slot + 1_000), null)
  // Missed slot beyond grace window -> skipped until next day
  assert.equal(dueScheduledSlot(slot + SCHEDULE_GRACE_WINDOW_MS + 1_000, ['03:00'], 0), null)
  assert.equal(dueScheduledSlot(localMs(2026, 12, 30, 9, 0), ['03:00'], 0), null)
  // Midnight rollover: 23:50 checked at 00:05 next morning is 15 min old -> due
  const lateSlot = localMs(2026, 12, 29, 23, 50)
  assert.equal(dueScheduledSlot(localMs(2026, 12, 30, 0, 5), ['23:50'], 0), lateSlot)
  assert.equal(dueScheduledSlot(localMs(2026, 12, 30, 0, 25), ['23:50'], 0), null)
})

test('nextScheduledSlot finds the next upcoming time today or tomorrow', () => {
  const morning = nextScheduledSlot(localMs(2026, 12, 30, 10, 0), ['03:00', '23:00'])
  assert.deepEqual(morning, { at: localMs(2026, 12, 30, 23, 0), time: '23:00', isToday: true })

  const late = nextScheduledSlot(localMs(2026, 12, 30, 23, 5), ['03:00', '23:00'])
  assert.deepEqual(late, { at: localMs(2026, 12, 31, 3, 0), time: '03:00', isToday: false })
})

test('shared config persists maintainSchedule & maintainTimes without host defaults clobbering them', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-schedule-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cfgPath = path.join(dir, 'config.json')
  writeSharedConfigPatch(
    { maintainSchedule: 'times', maintainTimes: ['02:30', '22:00'] },
    MEMORY_SETTINGS_DEFAULTS,
    cfgPath,
  )
  const merged = mergeWithSharedConfig(normalizeMemorySettings({}), { explicitHost: false, configPath: cfgPath })
  assert.equal(merged.maintainSchedule, 'times')
  assert.deepEqual(merged.maintainTimes, ['02:30', '22:00'])
})

test('MemoryRuntime skips missed times, runs once inside window, and avoids misfire after schedule edit', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-schedule-rt-'))
  const prevCfg = process.env.VIBE_MEMORY_CONFIG
  process.env.VIBE_MEMORY_CONFIG = path.join(dir, 'config.json')

  t.mock.timers.enable({ apis: ['Date'], now: localMs(2026, 12, 30, 9, 0) })
  let runs = 0
  const base = normalizeMemorySettings({
    dir: path.join(dir, 'memories'),
    autoMaintain: true,
    maintainSchedule: 'times',
    maintainTimes: ['03:00'],
    idleThresholdMinutes: 1,
  })
  const paths = resolveMemoryPaths(base)
  ensureMemoryLayout(paths)
  const store = new MemorySqliteStore(paths.dbFile)
  const runtime = new MemoryRuntime({
    getSettings: () => base,
    getSessionQuery: () => ({
      async listSessions() { return [] },
      async readSession() { throw new Error('none') },
    }),
    createMaintainer: () => ({
      role: 'memory',
      isRunning: () => false,
      getSessionId: () => 'session-maint',
      async resetSession() {},
      async dispose() {},
      async runTurn() {
        runs++
        return { sessionId: 'session-maint', reply: 'ok', skipped: false }
      },
    }),
  })
  t.after(async () => {
    store.close()
    await runtime.dispose()
    if (prevCfg === undefined) delete process.env.VIBE_MEMORY_CONFIG
    else process.env.VIBE_MEMORY_CONFIG = prevCfg
    fs.rmSync(dir, { recursive: true, force: true })
  })

  // Seed one idle unread dialogue so eligibility is satisfied whenever schedule is due.
  store.upsertDialogue({
    watermark: 'w1',
    doc: {
      sourceKey: 'codex:idle-1',
      harness: 'codex',
      sessionId: 'idle-1',
      title: 'Test',
      cwd: dir,
      rawPath: '',
      startedAt: localMs(2026, 12, 30, 1, 0),
      updatedAt: localMs(2026, 12, 30, 1, 0),
      turns: [{ role: 'user', text: 'hello' }, { role: 'assistant', text: 'hi' }],
    },
  })

  // At 09:00, 03:00 was missed by 6 hours -> skipped.
  assert.equal((await runtime.maintain({ manual: false })).ran, false)
  assert.equal(runs, 0)

  // Editing schedule at 09:00 to include 08:50 (10m ago) must not misfire immediately.
  await runtime.updateSettings({ maintainSchedule: 'times', maintainTimes: ['08:50', '10:00'] })
  assert.equal((await runtime.maintain({ manual: false })).ran, false)
  assert.equal(runs, 0)

  // Advance to 10:05 (inside 30-min window for 10:00) -> runs once, then deduplicates.
  t.mock.timers.setTime(localMs(2026, 12, 30, 10, 5))
  assert.equal((await runtime.maintain({ manual: false })).ran, true)
  assert.equal(runs, 1)
  assert.equal((await runtime.maintain({ manual: false })).ran, false)
  assert.equal(runs, 1)
})

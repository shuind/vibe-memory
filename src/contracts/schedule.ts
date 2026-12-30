/** Pure local-time schedule helpers shared by host scheduler and client UI. */

export type MaintainScheduleMode = 'interval' | 'times'

export const DEFAULT_MAINTAIN_SCHEDULE: MaintainScheduleMode = 'interval'
export const DEFAULT_MAINTAIN_TIMES: readonly string[] = ['03:00']
export const MAX_MAINTAIN_TIMES = 6
/** Missed scheduled slots older than this grace window are skipped until the next slot. */
export const SCHEDULE_GRACE_WINDOW_MS = 30 * 60_000

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export function isValidMaintainTime(value: unknown): value is string {
  return typeof value === 'string' && TIME_RE.test(value.trim())
}

export function normalizeMaintainSchedule(raw: unknown): MaintainScheduleMode {
  return raw === 'times' ? 'times' : 'interval'
}

export function normalizeMaintainTimes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...DEFAULT_MAINTAIN_TIMES]
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!TIME_RE.test(trimmed)) continue
    seen.add(trimmed)
    if (seen.size >= MAX_MAINTAIN_TIMES) break
  }
  const sorted = [...seen].sort()
  return sorted.length > 0 ? sorted : [...DEFAULT_MAINTAIN_TIMES]
}

function parseMinutes(hhmm: string): [number, number] {
  const [h, m] = hhmm.split(':')
  return [Number(h), Number(m)]
}

function slotTimestamp(base: Date, dayOffset: number, hhmm: string): number {
  const [hours, minutes] = parseMinutes(hhmm)
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, hours, minutes, 0, 0).getTime()
}

/**
 * Return the most recent due scheduled slot timestamp (ms) if `now` is within the grace window
 * of a slot that has not been attempted since `baselineAt`, otherwise `null` (skip missed slots).
 */
export function dueScheduledSlot(
  now: number,
  times: readonly string[],
  baselineAt: number,
  graceWindowMs = SCHEDULE_GRACE_WINDOW_MS,
): number | null {
  const valid = times.filter(isValidMaintainTime)
  if (valid.length === 0) return null
  const date = new Date(now)
  let latest: number | null = null
  for (const dayOffset of [-1, 0]) {
    for (const hhmm of valid) {
      const at = slotTimestamp(date, dayOffset, hhmm)
      if (at <= now && (latest === null || at > latest)) latest = at
    }
  }
  if (latest === null) return null
  if (now - latest > graceWindowMs) return null
  if (baselineAt >= latest) return null
  return latest
}

/** Return the next upcoming local scheduled time strictly after `now`. */
export function nextScheduledSlot(
  now: number,
  times: readonly string[],
): { at: number; time: string; isToday: boolean } | null {
  const valid = [...new Set(times.filter(isValidMaintainTime))].sort()
  if (valid.length === 0) return null
  const date = new Date(now)
  let best: { at: number; time: string; isToday: boolean } | null = null
  for (const dayOffset of [0, 1]) {
    for (const hhmm of valid) {
      const at = slotTimestamp(date, dayOffset, hhmm)
      if (at > now && (best === null || at < best.at)) {
        best = { at, time: hhmm, isToday: dayOffset === 0 }
      }
    }
  }
  return best
}

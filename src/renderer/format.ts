import type { WeeklyMode } from '../core/blocks.js'
import type { WindowStats } from '../core/store.js'
import type { FetchUsageResult } from '../shared/ipc.js'

/** Display helpers. Everything here is presentation only — no rounding that
 *  would change a stored value. */

const INT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

export function formatInt(value: number): string {
  return INT.format(Math.round(value))
}

/** Compact form for figures that would otherwise crowd the panel. */
export function formatCompact(value: number): string {
  const n = Math.round(value)
  if (n < 1_000) return String(n)
  if (n < 1_000_000) return `${trim(n / 1_000)}K`
  if (n < 1_000_000_000) return `${trim(n / 1_000_000)}M`
  return `${trim(n / 1_000_000_000)}B`
}

function trim(value: number): string {
  return value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)
}

/**
 * Severity band for a usage bar.
 *
 * Thresholds are on the upper bound, so the bands are continuous: 50% is still
 * `ok`, 75% is still `warn`. Anything in between lands where you would expect
 * without a gap at the boundary.
 */
export type UsageLevel = 'ok' | 'warn' | 'danger'

export function usageLevel(ratio: number): UsageLevel {
  if (!Number.isFinite(ratio)) return 'ok'
  if (ratio <= 0.5) return 'ok'
  if (ratio <= 0.75) return 'warn'
  return 'danger'
}

export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return '—'
  return `${Math.round(ratio * 100)}%`
}

/** Coarse countdown: hours and minutes, or days once it runs long. */
export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '已重置'

  const totalMinutes = Math.floor(ms / 60_000)
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60

  if (days > 0) return `${days} 天 ${hours} 小時`
  if (hours > 0) return `${hours} 小時 ${minutes} 分`
  return `${minutes} 分`
}

/** Short month/day, for labelling the start of a rolling window. */
export function formatDate(ts: number): string {
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'] as const

/**
 * The instant a window resets, phrased relative to now.
 *
 * A bare clock time is ambiguous once a window runs past midnight, so anything
 * beyond tomorrow carries its date and weekday.
 */
export function formatResetAt(ts: number, now: number): string {
  if (!Number.isFinite(ts)) return '—'

  const d = new Date(ts)
  const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`

  // Compare calendar days, not elapsed hours: 23:00 -> 01:00 is "tomorrow"
  // even though only two hours separate them.
  const startOfDay = (t: number) => {
    const x = new Date(t)
    x.setHours(0, 0, 0, 0)
    return x.getTime()
  }
  const dayDelta = Math.round((startOfDay(ts) - startOfDay(now)) / (24 * 60 * 60 * 1000))

  if (dayDelta <= 0) return `今天 ${clock}`
  if (dayDelta === 1) return `明天 ${clock}`
  return `${d.getMonth() + 1}/${d.getDate()} (${WEEKDAYS[d.getDay()]}) ${clock}`
}

/**
 * Compact elapsed time for the session rows, where horizontal space is scarce:
 * "42秒", "12分", "1時05分", "2天3時".
 */
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'

  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}秒`

  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}分`

  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}時${String(minutes % 60).padStart(2, '0')}分`

  const days = Math.floor(hours / 24)
  return `${days}天${hours % 24}時`
}

export function formatClock(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/**
 * What the note under the fetch button says after a press.
 *
 * Every outcome carries the time to the second. Without it a repeated failure
 * rewrote the note with the very same text, and a press that answered looked
 * exactly like a press that did nothing.
 */
export function describeFetch(result: FetchUsageResult, at: number): { tone: 'ok' | 'warn'; text: string } {
  const d = new Date(at)
  const stamp = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  if (!result.ok) return { tone: 'warn', text: `${stamp} ${result.detail}` }

  const { session, weekly } = result.usage
  const pct = (q: { percent: number } | null) => (q ? `${q.percent}%` : '—')
  // A zero percentage cannot be divided by, so 套用 leaves that ceiling as it
  // was. Saying so beats leaving a field mysteriously blank.
  const zero = session?.percent === 0 || weekly?.percent === 0
  return {
    tone: 'ok',
    text:
      `${stamp} 已取得 Session ${pct(session)}、Weekly ${pct(weekly)},進度條已改用官方數字` +
      (zero ? '(0% 無法反推上限)' : ''),
  }
}

/** The detail line under a bar that is drawn from the provider's reading. */
export function formatReported(reported: NonNullable<WindowStats['reported']>): string {
  const base = `官方 ${reported.percent}% · ${formatClock(reported.fetchedAt)}`
  return reported.weightedSince > 0 ? `${base} +${formatCompact(reported.weightedSince)}` : base
}

/**
 * The line under the weekly bar.
 *
 * A rolling window ends at "now", so it has no reset instant to show and the
 * span being summed is reported instead of a countdown stuck at zero. A week
 * the provider reported is a real week with a real reset whatever the mode, so
 * it always shows that reset.
 */
export function weeklyResetLabel(
  weekly: Pick<WindowStats, 'start' | 'end' | 'reported'>,
  weeklyMode: WeeklyMode,
  now: number,
): string {
  return weeklyMode === 'rolling' && !weekly.reported
    ? `滾動 7 日 · 自 ${formatDate(weekly.start)} 起`
    : `Reset ${formatResetAt(weekly.end, now)}`
}

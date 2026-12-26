import type { TokenCounts, UsageEvent } from './types.js'
import { ZERO_COUNTS, addCounts } from './types.js'
import { weighted, type WeightMode } from './weights.js'

export const HOUR_MS = 60 * 60 * 1000
export const FIVE_HOURS_MS = 5 * HOUR_MS
export const DAY_MS = 24 * HOUR_MS
export const WEEK_MS = 7 * DAY_MS

/** Epoch-hour floor. Whole-hour UTC offsets (including Taiwan's UTC+8) land on
 *  the same instant as a local-hour floor, so plain arithmetic is fine here. */
export function floorToHour(ts: number): number {
  return Math.floor(ts / HOUR_MS) * HOUR_MS
}

export interface Block {
  /** First event's timestamp floored to the hour. */
  start: number
  /** `start + windowMs`. The block covers `[start, end)`. */
  end: number
  counts: TokenCounts
  weighted: number
  eventCount: number
  firstEventTs: number
  lastEventTs: number
}

export interface BuildBlocksOptions {
  windowMs?: number
  weightMode?: WeightMode
}

/**
 * Group events into usage blocks the way Claude's 5-hour window behaves: a
 * block opens on the first event after a gap, anchored to the top of that hour,
 * and stays open for `windowMs`. A new block starts when either the window has
 * elapsed since the block opened, or the user has been idle for a full window.
 *
 * Input is not mutated.
 */
export function buildBlocks(events: readonly UsageEvent[], opts: BuildBlocksOptions = {}): Block[] {
  const windowMs = opts.windowMs ?? FIVE_HOURS_MS
  const mode = opts.weightMode ?? 'price'

  const sorted = [...events].sort((a, b) => a.ts - b.ts)
  const blocks: Block[] = []
  let current: Block | null = null

  for (const e of sorted) {
    const needsNewBlock =
      current === null || e.ts - current.start >= windowMs || e.ts - current.lastEventTs >= windowMs

    if (needsNewBlock) {
      const start = floorToHour(e.ts)
      current = {
        start,
        end: start + windowMs,
        counts: { ...ZERO_COUNTS },
        weighted: 0,
        eventCount: 0,
        firstEventTs: e.ts,
        lastEventTs: e.ts,
      }
      blocks.push(current)
    }

    current!.counts = addCounts(current!.counts, e)
    current!.weighted += weighted(e, mode)
    current!.eventCount += 1
    current!.lastEventTs = e.ts
  }

  return blocks
}

/** The block covering `now`, or null when the last block has already expired. */
export function activeBlock(blocks: readonly Block[], now: number): Block | null {
  const last = blocks.at(-1)
  if (!last) return null
  return now >= last.start && now < last.end ? last : null
}

/**
 * A fixed window grid in phase with a known reset instant.
 *
 * The event-anchored `buildBlocks` is a reconstruction — it guesses where a
 * window began from the first message after a gap, rounded to the hour. When
 * the provider tells the user exactly when their window resets, that guess can
 * be replaced with the real thing: everything is then a 5-hour grid aligned to
 * that instant, and the displayed reset matches the provider's own.
 */
export function alignedWindow(
  now: number,
  phaseMs: number,
  windowMs: number = FIVE_HOURS_MS,
): { start: number; end: number } {
  // Math.floor (not trunc) so instants before the phase epoch still land on the
  // slot below them rather than jumping forward one.
  const start = Math.floor((now - phaseMs) / windowMs) * windowMs + phaseMs
  return { start, end: start + windowMs }
}

/** Reduces a known reset instant to its position within the window cycle. */
export function phaseOf(resetInstant: number, windowMs: number = FIVE_HOURS_MS): number {
  return ((resetInstant % windowMs) + windowMs) % windowMs
}

export type WeeklyMode = 'rolling' | 'anchored'

export interface WeeklyConfig {
  mode: WeeklyMode
  /** 0 = Sunday … 6 = Saturday, in local time. Used only when mode is 'anchored'. */
  anchorDay: number
  /** 0–23, local time. Used only when mode is 'anchored'. */
  anchorHour: number
  /** 0–59, local time. Providers do not reset on the hour. */
  anchorMinute?: number
}

export const DEFAULT_WEEKLY_CONFIG: WeeklyConfig = {
  mode: 'rolling',
  anchorDay: 1,
  anchorHour: 0,
  anchorMinute: 0,
}

/**
 * The weekly window in effect at `now`.
 *
 * Anthropic resets the weekly cap on a fixed per-account day that is not
 * discoverable locally, so 'rolling' (trailing 7 days) is the honest default.
 * 'anchored' is offered for users who have read their reset day off the web
 * dashboard and want the bar to line up with it.
 *
 * Anchored arithmetic goes through local calendar setters rather than adding
 * fixed millisecond counts, so it stays correct across DST transitions.
 */
export function weeklyRange(now: number, cfg: WeeklyConfig = DEFAULT_WEEKLY_CONFIG): { start: number; end: number } {
  if (cfg.mode === 'rolling') {
    return { start: now - WEEK_MS, end: now }
  }

  const anchor = new Date(now)
  anchor.setHours(cfg.anchorHour, cfg.anchorMinute ?? 0, 0, 0)
  const daysSinceAnchor = (anchor.getDay() - cfg.anchorDay + 7) % 7
  anchor.setDate(anchor.getDate() - daysSinceAnchor)
  if (anchor.getTime() > now) anchor.setDate(anchor.getDate() - 7)

  const end = new Date(anchor)
  end.setDate(end.getDate() + 7)

  return { start: anchor.getTime(), end: end.getTime() }
}

export interface RangeSummary {
  counts: TokenCounts
  weighted: number
  eventCount: number
}

/** Sums events falling in `[start, end)`. */
export function sumRange(
  events: readonly UsageEvent[],
  start: number,
  end: number,
  mode: WeightMode = 'price',
): RangeSummary {
  let counts: TokenCounts = { ...ZERO_COUNTS }
  let total = 0
  let n = 0

  for (const e of events) {
    if (e.ts < start || e.ts >= end) continue
    counts = addCounts(counts, e)
    total += weighted(e, mode)
    n += 1
  }

  return { counts, weighted: total, eventCount: n }
}

/** Highest weighted total across every historical block. Used to calibrate the
 *  5-hour bar against what this user has actually sustained. */
export function peakBlockWeighted(blocks: readonly Block[]): number {
  return blocks.reduce((max, b) => Math.max(max, b.weighted), 0)
}

/**
 * Highest weighted total across any trailing 7-day span, evaluated at each
 * event. A two-pointer sweep keeps this linear over the full history.
 */
export function peakWeeklyWeighted(events: readonly UsageEvent[], mode: WeightMode = 'price'): number {
  const sorted = [...events].sort((a, b) => a.ts - b.ts)
  let head = 0
  let running = 0
  let peak = 0

  for (let tail = 0; tail < sorted.length; tail++) {
    running += weighted(sorted[tail]!, mode)
    while (sorted[tail]!.ts - sorted[head]!.ts >= WEEK_MS) {
      running -= weighted(sorted[head]!, mode)
      head += 1
    }
    peak = Math.max(peak, running)
  }

  return peak
}

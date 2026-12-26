import { buildBlocks, peakBlockWeighted, peakWeeklyWeighted, type WeeklyConfig } from './blocks.js'
import type { UsageEvent } from './types.js'
import type { WeightMode } from './weights.js'

/**
 * Neither Anthropic nor OpenAI publishes the subscription quota in a form
 * readable on this machine, and Claude Code's session transcripts always carry
 * a null `rateLimits` field. So a "full bar" has to be inferred.
 *
 * The approach: take the heaviest 5-hour block and heaviest trailing week this
 * user has actually sustained, and treat that as full, plus a little headroom.
 * It is personal rather than nominal — the bar answers "how does this compare
 * with my own heavy days" rather than pretending to know an official ceiling.
 * A user who knows their real numbers can override either value.
 */
export interface Calibration {
  /** Heaviest weighted total seen in any 5-hour block. */
  peak5h: number
  /** Heaviest weighted total seen across any trailing 7 days. */
  peakWeekly: number
  /** Manual override; when set it wins over the observed peak. */
  override5h: number | null
  overrideWeekly: number | null
  /**
   * Encodes the window definitions the overrides were solved against.
   *
   * A ceiling only means anything paired with the window it was measured over.
   * The two are stored in different files — ceilings here, windows in
   * settings.json — so editing or resetting one without the other would leave
   * the bars confidently reporting nonsense. Recording the pairing lets a
   * mismatch be detected instead of silently believed.
   *
   * Null on calibrations written before this was tracked; those are trusted.
   */
  windowSignature: string | null
  /** When the peaks last moved. */
  updatedAt: number
}

/** Past peaks are treated as ~91% of full, so a record day does not sit pinned at 100%. */
export const CALIBRATION_HEADROOM = 1.1

/**
 * The ceilings a Claude subscription actually has, solved from `/usage` on a
 * real account and baked in so a fresh install is right immediately.
 *
 * These replace an earlier design that inferred the ceiling from the user's own
 * heaviest window. That inference is only sound once a heavy window has
 * happened, and it fails in the one direction that matters: a user whose peak
 * sits below their real quota gets a ceiling below their real quota, so the bar
 * reads far fuller than the truth. On this machine it produced 228M against a
 * real 409.7M, showing 78% where the provider said 52%.
 *
 * They are a starting point, not a claim about every account — plans differ,
 * and the settings panel exists so a user on a different one can correct them
 * from the percentage their own provider reports.
 */
export const DEFAULT_LIMIT_5H = 175_508_206
export const DEFAULT_LIMIT_WEEKLY = 409_729_357

export function emptyCalibration(now = 0): Calibration {
  return {
    peak5h: 0,
    peakWeekly: 0,
    override5h: null,
    overrideWeekly: null,
    windowSignature: null,
    updatedAt: now,
  }
}

/** Compact encoding of the windows a calibration applies to. */
export function windowSignature(weekly: WeeklyConfig, sessionPhaseMs: number | null): string {
  const weeklyPart =
    weekly.mode === 'anchored'
      ? `w:a:${weekly.anchorDay}:${weekly.anchorHour}:${weekly.anchorMinute ?? 0}`
      : 'w:rolling'
  return `${weeklyPart}|s:${sessionPhaseMs ?? 'auto'}`
}

/**
 * Whether the manual overrides still describe the windows in effect.
 *
 * A calibration with no recorded signature predates this check and is trusted;
 * one whose signature has since changed is stale, and its ceilings are ignored
 * in favour of the observed peaks rather than applied to the wrong windows.
 */
export function overridesApply(cal: Calibration, currentSignature: string): boolean {
  if (cal.override5h === null && cal.overrideWeekly === null) return true
  if (cal.windowSignature === null) return true
  return cal.windowSignature === currentSignature
}

export interface Peaks {
  peak5h: number
  peakWeekly: number
}

/** Derives both peaks from a full history. Run once, after backfill. */
export function peaksFrom(events: readonly UsageEvent[], mode: WeightMode = 'price'): Peaks {
  return {
    peak5h: peakBlockWeighted(buildBlocks(events, { weightMode: mode })),
    peakWeekly: peakWeeklyWeighted(events, mode),
  }
}

/**
 * Folds freshly measured peaks into an existing calibration.
 *
 * Deliberately a merge, not a replacement. Peaks are only the fallback estimate;
 * a manual override solved from the provider's own reported percentages is the
 * accurate figure, and re-measuring history must never silently discard it. An
 * earlier version returned a whole new Calibration with the overrides nulled,
 * so any repeat of the backfill quietly dropped the bars back to guesswork.
 *
 * Peaks only ever move up: a shorter retained history is not evidence that an
 * earlier heavy day did not happen.
 */
export function withPeaks(cal: Calibration, peaks: Peaks, now: number): Calibration {
  const peak5h = Math.max(cal.peak5h, peaks.peak5h)
  const peakWeekly = Math.max(cal.peakWeekly, peaks.peakWeekly)
  if (peak5h === cal.peak5h && peakWeekly === cal.peakWeekly) return cal
  return { ...cal, peak5h, peakWeekly, updatedAt: now }
}

/**
 * The observed peak is kept as a floor rather than discarded outright: a user
 * who has already sustained more than the built-in ceiling is demonstrably on a
 * larger plan, and pinning their bar at 100% would be worse than an estimate.
 * It can only ever raise the ceiling, never lower it, which is what made the
 * old peak-only behaviour wrong.
 */
export function limit5h(cal: Calibration, useOverride = true): number {
  if (useOverride && cal.override5h !== null && cal.override5h > 0) return cal.override5h
  return Math.max(DEFAULT_LIMIT_5H, cal.peak5h * CALIBRATION_HEADROOM)
}

export function limitWeekly(cal: Calibration, useOverride = true): number {
  if (useOverride && cal.overrideWeekly !== null && cal.overrideWeekly > 0) return cal.overrideWeekly
  return Math.max(DEFAULT_LIMIT_WEEKLY, cal.peakWeekly * CALIBRATION_HEADROOM)
}

/**
 * Solves for the ceiling that would make `currentWeighted` read as
 * `percentUsed`.
 *
 * This is the most accurate calibration available, because it anchors to a
 * figure the provider itself reported. The real quota percentage is only ever
 * shown inside the CLI — Claude Code's `/usage` — and never written to disk, so
 * the user reads it off and the app works backwards from it.
 *
 * Returns null when the inputs cannot produce a meaningful ceiling: a
 * percentage outside (0, 100] or an empty window would otherwise yield a
 * division by zero or a nonsensical limit.
 */
export function limitFromKnownPercent(currentWeighted: number, percentUsed: number): number | null {
  if (!Number.isFinite(percentUsed) || percentUsed <= 0 || percentUsed > 100) return null
  if (!Number.isFinite(currentWeighted) || currentWeighted <= 0) return null
  return currentWeighted / (percentUsed / 100)
}

/**
 * Raises the peaks when the current windows exceed them, so the calibration
 * keeps tracking a user whose habits grow. Returns the same object when
 * nothing moved, letting callers skip a write.
 *
 * A manual override wins over the observed peak, so once the user has
 * calibrated against a real percentage the peaks stop driving the bar — but
 * they keep being recorded, so clearing the override falls back to something
 * sensible.
 */
export function observePeaks(
  cal: Calibration,
  current5h: number,
  currentWeekly: number,
  now: number,
): Calibration {
  const peak5h = Math.max(cal.peak5h, current5h)
  const peakWeekly = Math.max(cal.peakWeekly, currentWeekly)
  if (peak5h === cal.peak5h && peakWeekly === cal.peakWeekly) return cal
  return { ...cal, peak5h, peakWeekly, updatedAt: now }
}

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DAY_MS,
  DEFAULT_WEEKLY_CONFIG,
  FIVE_HOURS_MS,
  WEEK_MS,
  activeBlock,
  alignedWindow,
  buildBlocks,
  peakBlockWeighted,
  peakWeeklyWeighted,
  sumRange,
  weeklyRange,
  type Block,
  type WeeklyConfig,
} from './blocks.js'
import {
  emptyCalibration,
  limit5h,
  limitWeekly,
  overridesApply,
  windowSignature,
  type Calibration,
} from './calibration.js'
import { parseJson, stripBom } from './json.js'
import { PROVIDER_IDS, ZERO_COUNTS, type ProviderId, type TokenCounts, type UsageEvent } from './types.js'
import { weighted, type WeightMode } from './weights.js'

export type FileOffsets = Record<string, number>

export interface WindowStats {
  start: number
  end: number
  counts: TokenCounts
  weighted: number
  eventCount: number
  /** Calibrated or overridden full-bar value. */
  limit: number
  /** `weighted / limit`. Can exceed 1 when a new record is being set. */
  ratio: number
  /** Milliseconds until this window resets. */
  msRemaining: number
  /**
   * Present when the window comes from the provider's own reading: `ratio` is
   * then its percentage plus `weightedSince` — what was logged here after the
   * reading — measured against `limit`.
   */
  reported?: { percent: number; fetchedAt: number; weightedSince: number }
}

/**
 * A quota reading the provider reported itself, pinned to the moment it was
 * read.
 *
 * Its percentage already counts every surface sharing the limit — claude.ai,
 * the desktop app, another machine — none of which writes anything locally.
 * So while its window lasts, the bar is that reading plus only what has been
 * logged here since, rather than a reconstruction of the whole window.
 */
export interface QuotaAnchor {
  /** 0–100, as the provider reported it. */
  percent: number
  /** Epoch milliseconds; the window is the span that ends here. */
  resetsAt: number
  /** Epoch milliseconds of the reading. */
  fetchedAt: number
}

export interface UsageAnchor {
  session: QuotaAnchor | null
  weekly: QuotaAnchor | null
}

export interface ProviderStats {
  provider: ProviderId
  /** Null when the last 5-hour block has already expired — nothing is running. */
  fiveHour: WindowStats | null
  weekly: WindowStats
  lastEventTs: number | null
  retainedEvents: number
  /** Weighted tokens ever seen — drives the cultivation rank. */
  lifetimeWeighted: number
  /** A manual calibration exists but was solved against different windows. */
  calibrationStale: boolean
}

const STATE_VERSION = 2

interface PersistedState {
  version: number
  offsets: Partial<Record<ProviderId, FileOffsets>>
  calibration: Partial<Record<ProviderId, Calibration>>
  backfilledAt: Partial<Record<ProviderId, number>>
  /**
   * Weighted tokens ever accepted, per provider. Survives retention pruning so
   * the cultivation rank keeps climbing instead of resetting every fortnight.
   */
  lifetimeWeighted: Partial<Record<ProviderId, number>>
  /**
   * The provider's last reading, per provider. Optional on disk: files written
   * before readings existed load with none, which needs no version bump.
   */
  anchors?: Partial<Record<ProviderId, UsageAnchor>>
}

/** Compact on-disk event shape — this file is appended to constantly. */
interface StoredEvent {
  i: string
  p: ProviderId
  t: number
  m: string
  a: number
  b: number
  c: number
  d: number
  /**
   * 1-hour share of `b`. Absent only on rows written before the split was
   * read; a row that knows the share is zero says `0`.
   */
  e?: number
}

function toStored(e: UsageEvent): StoredEvent {
  return {
    i: e.id,
    p: e.provider,
    t: e.ts,
    m: e.model,
    a: e.input,
    b: e.cacheWrite,
    c: e.cacheRead,
    d: e.output,
    ...(e.cacheWrite1h !== undefined ? { e: e.cacheWrite1h } : {}),
  }
}

/**
 * Rows from before the cache-write lifetime was recorded carry no `e`. Left
 * alone they would price at the 5-minute rate while every new row prices at
 * the 1-hour rate, and the retained window would spend a fortnight summing
 * two different units — the bars wrong for two weeks after the fix.
 *
 * For Claude the split is not in doubt: every one of 20,000 recent records
 * across every model had a 1-hour write and no 5-minute write, and retention
 * is 14 days, so every unsplit Claude row is recent. Other providers get no
 * such assumption; their rows keep the conservative rate until observed.
 */
function inferredLifetime(s: StoredEvent): { cacheWrite1h?: number } {
  if (s.e !== undefined) return { cacheWrite1h: s.e }
  if (s.p === 'claude' && s.b > 0) return { cacheWrite1h: s.b }
  return {}
}

function fromStored(s: StoredEvent): UsageEvent {
  return {
    id: s.i,
    provider: s.p,
    ts: s.t,
    model: s.m,
    input: s.a ?? 0,
    cacheWrite: s.b ?? 0,
    cacheRead: s.c ?? 0,
    output: s.d ?? 0,
    ...inferredLifetime(s),
  }
}

/** The parts of a block a session window reports. */
function blockSummary(
  block: Block | null,
): { start: number; end: number; counts: TokenCounts; weighted: number; eventCount: number } | null {
  return block
    ? {
        start: block.start,
        end: block.end,
        counts: block.counts,
        weighted: block.weighted,
        eventCount: block.eventCount,
      }
    : null
}

export interface StoreOptions {
  dir: string
  /** How much history to keep. Must exceed a week so the weekly bar stays whole. */
  retentionMs?: number
  weightMode?: WeightMode
}

/**
 * Owns the event history and everything persisted between runs.
 *
 * Two things live here rather than in the readers, because they are cross-
 * provider concerns:
 *
 *   - Dedup. Resume and fork replay earlier turns into new transcript files;
 *     on a real history that duplicates roughly 60% of records, so accepting
 *     them blindly would inflate every number the pet shows.
 *   - Retention. Only a little over a week is needed to draw both bars, so the
 *     on-disk log stays small no matter how long the app runs.
 */
export class UsageStore {
  private readonly dir: string
  private readonly retentionMs: number
  private readonly weightMode: WeightMode

  private events: UsageEvent[] = []
  private readonly ids = new Set<string>()
  private state: PersistedState = {
    version: STATE_VERSION,
    offsets: {},
    calibration: {},
    backfilledAt: {},
    lifetimeWeighted: {},
    anchors: {},
  }

  /** Invalidated whenever events change, so repeated ticks do not re-sort. */
  private blockCache = new Map<ProviderId, Block[]>()
  private sessionPhaseMs: number | null = null
  private dirtyEvents = false
  private dirtyState = false

  constructor(options: StoreOptions) {
    this.dir = options.dir
    this.retentionMs = options.retentionMs ?? 14 * DAY_MS
    this.weightMode = options.weightMode ?? 'price'
  }

  private get statePath(): string {
    return join(this.dir, 'state.json')
  }

  private get eventsPath(): string {
    return join(this.dir, 'events.jsonl')
  }

  async load(now: number): Promise<void> {
    await mkdir(this.dir, { recursive: true })

    try {
      const raw = parseJson<PersistedState>(await readFile(this.statePath, 'utf8'))
      // A version bump means the persisted shape changed; discarding offsets
      // costs one re-backfill and is safer than misreading old data.
      if (raw?.version === STATE_VERSION) this.state = { ...this.state, ...raw }
    } catch {
      // Missing or corrupt state: start fresh rather than refuse to launch.
    }

    try {
      const text = stripBom(await readFile(this.eventsPath, 'utf8'))
      const cutoff = now - this.retentionMs
      let dropped = 0

      for (const line of text.split('\n')) {
        if (line.length === 0) continue
        let stored: StoredEvent
        try {
          stored = JSON.parse(line)
        } catch {
          continue
        }
        if (typeof stored?.t !== 'number' || typeof stored?.i !== 'string') continue
        if (stored.t < cutoff) {
          dropped += 1
          continue
        }
        if (this.ids.has(stored.i)) continue
        this.ids.add(stored.i)
        this.events.push(fromStored(stored))
      }

      this.events.sort((a, b) => a.ts - b.ts)
      if (dropped > 0) this.dirtyEvents = true // rewrite without the aged-out rows
    } catch {
      // No event log yet.
    }
  }

  /**
   * Accepts events, dropping duplicates and anything already outside
   * retention. Returns only what was newly accepted, so callers can drive the
   * "+N" animation off real additions rather than replays.
   *
   * `creditLifetime` is false for the historical backfill. Cultivation starts
   * at 練氣 LV1 with zero experience on a fresh install: the months of history
   * already on disk are read to calibrate the bars, but they are not training
   * the user did with the pet watching, so they earn no rank.
   */
  addEvents(
    incoming: readonly UsageEvent[],
    now: number,
    options: { creditLifetime?: boolean } = {},
  ): UsageEvent[] {
    const creditLifetime = options.creditLifetime ?? true
    const cutoff = now - this.retentionMs
    const accepted: UsageEvent[] = []
    const lifetimeDelta = new Map<ProviderId, number>()

    for (const e of incoming) {
      if (this.ids.has(e.id)) continue
      this.ids.add(e.id)

      if (creditLifetime) {
        lifetimeDelta.set(e.provider, (lifetimeDelta.get(e.provider) ?? 0) + weighted(e, this.weightMode))
      }

      if (e.ts < cutoff) continue
      this.events.push(e)
      accepted.push(e)
    }

    for (const [provider, delta] of lifetimeDelta) {
      this.state.lifetimeWeighted[provider] = (this.state.lifetimeWeighted[provider] ?? 0) + delta
      this.dirtyState = true
    }

    if (accepted.length > 0) {
      this.events.sort((a, b) => a.ts - b.ts)
      this.blockCache.clear()
      this.dirtyEvents = true
    }

    return accepted
  }

  lifetimeWeightedFor(provider: ProviderId): number {
    return this.state.lifetimeWeighted[provider] ?? 0
  }

  /** Drops events that have aged past retention. */
  prune(now: number): number {
    const cutoff = now - this.retentionMs
    const before = this.events.length
    if (before === 0 || this.events[0]!.ts >= cutoff) return 0

    const kept = this.events.filter((e) => e.ts >= cutoff)
    for (const e of this.events) if (e.ts < cutoff) this.ids.delete(e.id)

    this.events = kept
    this.blockCache.clear()
    this.dirtyEvents = true
    return before - kept.length
  }

  eventsFor(provider: ProviderId): UsageEvent[] {
    return this.events.filter((e) => e.provider === provider)
  }

  private blocksFor(provider: ProviderId): Block[] {
    const cached = this.blockCache.get(provider)
    if (cached) return cached
    const blocks = buildBlocks(this.eventsFor(provider), { weightMode: this.weightMode })
    this.blockCache.set(provider, blocks)
    return blocks
  }

  /** Heaviest 5-hour block that has already closed. */
  private peakOfCompletedBlocks(provider: ProviderId, now: number): number {
    const blocks = this.blocksFor(provider)
    return peakBlockWeighted(blocks.filter((b) => b.end <= now))
  }

  /**
   * The 5-hour window in effect.
   *
   * A reading from the provider decides it outright while its window lasts.
   * Once that window has reset, the provider opens the next one at the first
   * message after it, so windows are reconstructed from there — never from the
   * phase grid. A grid assumes windows follow one another back to back; any
   * idle gap breaks that, and since a day is not a whole number of five-hour
   * windows the grid drifts an hour a day from the real thing.
   *
   * Without a reading, a phase from a typed-in reset time gives a plain grid,
   * and with neither, window starts are inferred from message timestamps,
   * which can be off by up to an hour because they round to the top of the
   * hour.
   */
  private sessionWindowFor(
    provider: ProviderId,
    events: readonly UsageEvent[],
    now: number,
  ): {
    start: number
    end: number
    counts: TokenCounts
    weighted: number
    eventCount: number
    anchor?: QuotaAnchor
  } | null {
    const anchor = this.state.anchors?.[provider]?.session ?? null
    if (anchor && now < anchor.resetsAt) {
      const start = anchor.resetsAt - FIVE_HOURS_MS
      return { start, end: anchor.resetsAt, ...sumRange(events, start, anchor.resetsAt, this.weightMode), anchor }
    }
    if (anchor) {
      // Only what came after the reset: an earlier message belongs to the
      // window that ended there and must not drag the next one's start back.
      const after = events.filter((e) => e.ts >= anchor.resetsAt)
      return blockSummary(activeBlock(buildBlocks(after, { weightMode: this.weightMode }), now))
    }

    if (this.sessionPhaseMs !== null) {
      const range = alignedWindow(now, this.sessionPhaseMs)
      const summary = sumRange(events, range.start, range.end, this.weightMode)
      // A grid slot always exists, even when empty — the countdown to the next
      // reset is meaningful whether or not anything has been used yet.
      return { start: range.start, end: range.end, ...summary }
    }

    return blockSummary(activeBlock(this.blocksFor(provider), now))
  }

  usageAnchorFor(provider: ProviderId): UsageAnchor | null {
    return this.state.anchors?.[provider] ?? null
  }

  /** Records the provider's own reading; null forgets it. */
  setUsageAnchor(provider: ProviderId, anchor: UsageAnchor | null): void {
    const anchors = { ...this.state.anchors }
    if (anchor) anchors[provider] = anchor
    else delete anchors[provider]
    this.state.anchors = anchors
    this.dirtyState = true
  }

  /**
   * Current 5-hour and weekly figures for one provider, with limits applied.
   * Also ratchets the calibration when the user beats their own record.
   */
  /** Locks the 5-hour grid to a phase learned from a real reset time. Null
   *  reverts to reconstructing window starts from message timestamps. */
  setSessionPhase(phaseMs: number | null): void {
    this.sessionPhaseMs = phaseMs
    this.blockCache.clear()
  }

  get currentSessionPhase(): number | null {
    return this.sessionPhaseMs
  }

  statsFor(provider: ProviderId, now: number, weeklyCfg: WeeklyConfig = DEFAULT_WEEKLY_CONFIG): ProviderStats {
    const events = this.eventsFor(provider)
    const session = this.sessionWindowFor(provider, events, now)

    // The provider's reading names the week precisely; the configured anchor
    // takes over again only once that week has reset.
    const weeklyAnchor = this.state.anchors?.[provider]?.weekly ?? null
    const liveWeekly = weeklyAnchor && now < weeklyAnchor.resetsAt ? weeklyAnchor : null
    const week = liveWeekly
      ? { start: liveWeekly.resetsAt - WEEK_MS, end: liveWeekly.resetsAt }
      : weeklyRange(now, weeklyCfg)
    const weekSummary = sumRange(events, week.start, week.end, this.weightMode)

    // Compare against the stored object by identity: observePeaks hands back
    // the same reference when nothing moved, so an idle tick marks no dirty
    // state and triggers no write.
    // Peaks are taken from *completed* windows only.
    //
    // Ratcheting from the window in progress is self-defeating: raising the
    // peak to match current usage makes the ratio `peak / (peak * headroom)` —
    // a constant 91%, on both bars at once, regardless of actual consumption.
    // Excluding the live window lets the ratio pass 1 and show the striped
    // "new record" state, which is the honest reading.
    const stored = this.state.calibration[provider] ?? emptyCalibration(now)
    const cal: Calibration = {
      ...stored,
      peak5h: Math.max(stored.peak5h, this.peakOfCompletedBlocks(provider, now)),
      peakWeekly: Math.max(stored.peakWeekly, peakWeeklyWeighted(
        events.filter((e) => e.ts < week.start),
        this.weightMode,
      )),
    }
    if (cal.peak5h !== stored.peak5h || cal.peakWeekly !== stored.peakWeekly) {
      this.setCalibration(provider, { ...cal, updatedAt: now })
    }

    // A ceiling only means something paired with the window it was solved
    // against. If the windows have changed since, applying it anyway would
    // report a confident but wrong percentage — fall back to the peaks.
    const signature = windowSignature(weeklyCfg, this.sessionPhaseMs)
    const useOverride = overridesApply(cal, signature)

    const l5 = limit5h(cal, useOverride)
    const lw = limitWeekly(cal, useOverride)

    // With a reading, the ceiling only scales what happened after it, so an
    // imprecise ceiling can no longer swing the whole bar.
    const measure = (
      weightedInWindow: number,
      limit: number,
      end: number,
      anchor: QuotaAnchor | null | undefined,
    ): Pick<WindowStats, 'ratio' | 'reported'> => {
      if (!anchor) return { ratio: weightedInWindow / limit }
      const weightedSince = sumRange(events, anchor.fetchedAt, end, this.weightMode).weighted
      return {
        ratio: anchor.percent / 100 + weightedSince / limit,
        reported: { percent: anchor.percent, fetchedAt: anchor.fetchedAt, weightedSince },
      }
    }

    return {
      provider,
      fiveHour: session
        ? {
            start: session.start,
            end: session.end,
            counts: session.counts,
            weighted: session.weighted,
            eventCount: session.eventCount,
            limit: l5,
            ...measure(session.weighted, l5, session.end, session.anchor),
            msRemaining: Math.max(0, session.end - now),
          }
        : null,
      weekly: {
        start: week.start,
        end: week.end,
        counts: weekSummary.counts,
        weighted: weekSummary.weighted,
        eventCount: weekSummary.eventCount,
        limit: lw,
        ...measure(weekSummary.weighted, lw, week.end, liveWeekly),
        msRemaining: Math.max(0, week.end - now),
      },
      lastEventTs: events.at(-1)?.ts ?? null,
      retainedEvents: events.length,
      lifetimeWeighted: this.lifetimeWeightedFor(provider),
      // True when a manual calibration exists but no longer matches the windows
      // in effect, so the bars are back on estimates.
      calibrationStale: !useOverride,
    }
  }

  /** Totals for one provider across everything retained. */
  retainedTotals(provider: ProviderId): { counts: TokenCounts; weighted: number } {
    let counts: TokenCounts = { ...ZERO_COUNTS }
    let total = 0
    for (const e of this.eventsFor(provider)) {
      counts = {
        input: counts.input + e.input,
        cacheWrite: counts.cacheWrite + e.cacheWrite,
        cacheRead: counts.cacheRead + e.cacheRead,
        output: counts.output + e.output,
      }
      total += weighted(e, this.weightMode)
    }
    return { counts, weighted: total }
  }

  calibrationFor(provider: ProviderId): Calibration {
    return this.state.calibration[provider] ?? emptyCalibration()
  }

  setCalibration(provider: ProviderId, cal: Calibration): void {
    this.state.calibration[provider] = cal
    this.dirtyState = true
  }

  offsetsFor(provider: ProviderId): FileOffsets {
    return this.state.offsets[provider] ?? {}
  }

  setOffsets(provider: ProviderId, offsets: FileOffsets): void {
    this.state.offsets[provider] = offsets
    this.dirtyState = true
  }

  isBackfilled(provider: ProviderId): boolean {
    return typeof this.state.backfilledAt[provider] === 'number'
  }

  markBackfilled(provider: ProviderId, now: number): void {
    this.state.backfilledAt[provider] = now
    this.dirtyState = true
  }

  /** Writes anything that changed. Safe to call on a timer. */
  /**
   * `force` writes the state file even when nothing has changed, so a fresh
   * install materialises it immediately instead of leaving the user with no
   * visible evidence of where their data is kept until the first token arrives.
   */
  async flush(force = false): Promise<void> {
    if (this.dirtyState || force) {
      await this.writeAtomic(this.statePath, JSON.stringify(this.state, null, 2))
      this.dirtyState = false
    }
    if (this.dirtyEvents) {
      const body = this.events.map((e) => JSON.stringify(toStored(e))).join('\n')
      await this.writeAtomic(this.eventsPath, body.length > 0 ? body + '\n' : '')
      this.dirtyEvents = false
    }
  }

  /** Write to a sibling temp file then rename, so a crash mid-write cannot
   *  leave a half-written file that fails to parse on next launch. */
  private async writeAtomic(path: string, contents: string): Promise<void> {
    const tmp = `${path}.tmp`
    await writeFile(tmp, contents, 'utf8')
    await rename(tmp, path)
  }
}

export { PROVIDER_IDS }

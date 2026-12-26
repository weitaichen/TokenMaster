import { EventEmitter } from 'node:events'
import { DEFAULT_WEEKLY_CONFIG, phaseOf, type WeeklyConfig } from '../core/blocks.js'
import { limitFromKnownPercent, peaksFrom, windowSignature, withPeaks } from '../core/calibration.js'
import type { QuotaAnchor, UsageAnchor, UsageStore, WindowStats } from '../core/store.js'
import { ZERO_COUNTS, type ProviderId, type TokenCounts, type UsageEvent } from '../core/types.js'
import { weighted, type WeightMode } from '../core/weights.js'
import type { DetectResult } from '../core/types.js'
import type { TokenSource, Watcher } from '../sources/TokenSource.js'
import {
  compareSessions,
  isSessionDismissible,
  type AppSnapshot,
  type GainEvent,
  type ProviderView,
  type ReportedQuota,
} from '../shared/ipc.js'
import type { CodexRateLimits } from '../sources/codex.js'
import { SessionAlerts, type SessionAlert } from './session-alerts.js'

export interface TrackerOptions {
  store: UsageStore
  sources: TokenSource[]
  weightMode?: WeightMode
  weeklyConfig?: WeeklyConfig
  activeProvider?: ProviderId
  now?: () => number
  /** How often to re-emit a snapshot so countdowns tick. */
  snapshotIntervalMs?: number
  /** How often to persist and prune. */
  flushIntervalMs?: number
}

/**
 * How far a reset time typed into the form may sit from a reading's own and
 * still name the same window. The form keeps whole minutes while the endpoint
 * reports milliseconds, so a round trip through it moves the instant by up to
 * a minute.
 */
const SAME_RESET_TOLERANCE_MS = 90_000

/** How long new usage may wait before the bars redraw for it. Short enough to
 *  feel immediate; long enough to fold a burst of batches into one redraw. */
const INGEST_SNAPSHOT_DELAY_MS = 150

/** Quota windows shorter than a day are the session limit; the rest weekly. */
const SESSION_WINDOW_MAX_MINUTES = 24 * 60

/**
 * Pulls out quota the provider published for itself.
 *
 * Only Codex does this today, so rather than widen `TokenSource` for one
 * provider, the capability is detected structurally.
 */
function reportedQuotasFor(source: TokenSource): {
  reportedSession: ReportedQuota | null
  reportedWeekly: ReportedQuota | null
} {
  const withLimits = source as TokenSource & { latestRateLimits?: () => CodexRateLimits | null }
  const limits = withLimits.latestRateLimits?.() ?? null
  if (!limits) return { reportedSession: null, reportedWeekly: null }

  const buckets = [limits.primary, limits.secondary].filter((l): l is NonNullable<typeof l> => l !== null)
  const session = buckets.find((l) => l.windowMinutes <= SESSION_WINDOW_MAX_MINUTES) ?? null
  const weekly = buckets.find((l) => l.windowMinutes > SESSION_WINDOW_MAX_MINUTES) ?? null

  return { reportedSession: session, reportedWeekly: weekly }
}

export interface TrackerEvents {
  gain: (gain: GainEvent) => void
  snapshot: (snapshot: AppSnapshot) => void
  alert: (alert: SessionAlert) => void
}

/**
 * Wires the readers to the store and turns both into something the UI can
 * render.
 *
 * Startup is deliberately staged so the pet appears immediately: detection and
 * watching come first, and the historical scan (which calibrates the bars) runs
 * behind a `backfilling` flag rather than blocking the window.
 */
export class Tracker extends EventEmitter {
  private readonly store: UsageStore
  private readonly sources: TokenSource[]
  private readonly weightMode: WeightMode
  private readonly now: () => number
  private readonly snapshotIntervalMs: number
  private readonly flushIntervalMs: number

  private weeklyConfig: WeeklyConfig
  private activeProvider: ProviderId

  private readonly detections = new Map<ProviderId, DetectResult>()
  private readonly dismissed = new Set<string>()
  private readonly alerts = new SessionAlerts()
  private readonly watchers: Watcher[] = []
  private snapshotTimer: NodeJS.Timeout | null = null
  private flushTimer: NodeJS.Timeout | null = null
  /** A redraw already queued for newly read usage; see scheduleSnapshot. */
  private pendingSnapshot: NodeJS.Timeout | null = null
  private backfilling = false
  private stopped = false
  /** Resolves once the historical scan has finished. Callers that need
   *  populated windows — calibration, notably — await this. */
  private backfillDone: Promise<void> = Promise.resolve()

  constructor(options: TrackerOptions) {
    super()
    this.store = options.store
    this.sources = options.sources
    this.weightMode = options.weightMode ?? 'price'
    this.weeklyConfig = options.weeklyConfig ?? DEFAULT_WEEKLY_CONFIG
    this.activeProvider = options.activeProvider ?? 'claude'
    this.now = options.now ?? (() => Date.now())
    this.snapshotIntervalMs = options.snapshotIntervalMs ?? 1000
    this.flushIntervalMs = options.flushIntervalMs ?? 30_000
  }

  /** The store must already be loaded — readers need its saved offsets at
   *  construction time, which happens before this runs. */
  async start(): Promise<void> {
    await Promise.all(
      this.sources.map(async (source) => {
        try {
          this.detections.set(source.id, await source.detect())
        } catch (error) {
          this.detections.set(source.id, {
            status: 'not-installed',
            root: null,
            detail: `Detection failed: ${(error as Error).message}`,
          })
        }
      }),
    )

    // Watch before backfilling: anything written during the scan is then
    // captured by the watcher rather than falling into the gap between them.
    for (const source of this.sources) {
      if (this.detections.get(source.id)?.status !== 'ready') continue
      try {
        this.watchers.push(await source.watch((events) => this.ingest(source.id, events)))
      } catch {
        // A failed watcher must not take down the others.
      }
    }

    this.startTimers()
    this.emitSnapshot()

    // Deliberately not awaited: the pet must appear immediately rather than
    // after a scan of every transcript on disk.
    this.backfillDone = this.runBackfills()
  }

  /** Resolves when the first-run history scan has finished. */
  whenBackfilled(): Promise<void> {
    return this.backfillDone
  }

  private async runBackfills(): Promise<void> {
    const pending = this.sources.filter(
      (s) => this.detections.get(s.id)?.status === 'ready' && !this.store.isBackfilled(s.id),
    )
    if (pending.length === 0) return

    this.backfilling = true
    this.emitSnapshot()

    for (const source of pending) {
      if (this.stopped) break
      try {
        // The full history is needed to calibrate, but only the retention
        // window is kept afterwards — the store discards the rest on insert.
        const all: UsageEvent[] = []
        for await (const event of source.backfill()) all.push(event)

        const unique = [...new Map(all.map((e) => [e.id, e])).values()]
        const now = this.now()

        // Merge, never replace: a calibration solved from the provider's own
        // reported percentages must survive a re-run of the history scan.
        this.store.setCalibration(
          source.id,
          withPeaks(this.store.calibrationFor(source.id), peaksFrom(unique, this.weightMode), now),
        )
        // No lifetime credit: history calibrates the bars, but rank is earned
        // from here on, starting at 練氣 LV1.
        this.store.addEvents(unique, now, { creditLifetime: false })
        this.store.markBackfilled(source.id, now)
        if ('getOffsets' in source && typeof source.getOffsets === 'function') {
          this.store.setOffsets(source.id, (source as { getOffsets(): Record<string, number> }).getOffsets())
        }
      } catch {
        // Leave this provider uncalibrated; it will retry next launch.
      }
    }

    this.backfilling = false
    await this.store.flush()
    this.emitSnapshot()
  }

  /** Folds a batch of newly read events into the store and announces the gain. */
  private ingest(provider: ProviderId, events: readonly UsageEvent[]): void {
    if (this.stopped || events.length === 0) return

    const now = this.now()
    const accepted = this.store.addEvents(events, now)
    if (accepted.length === 0) return // all replays

    // One floater per batch, not per record: a single turn can append several
    // records and separate numbers for each would read as noise.
    let counts: TokenCounts = { ...ZERO_COUNTS }
    let amount = 0
    for (const e of accepted) {
      counts = {
        input: counts.input + e.input,
        cacheWrite: counts.cacheWrite + e.cacheWrite,
        cacheRead: counts.cacheRead + e.cacheRead,
        output: counts.output + e.output,
      }
      amount += weighted(e, this.weightMode)
    }

    const gain: GainEvent = {
      provider,
      amount,
      counts,
      model: accepted.at(-1)!.model,
      ts: accepted.at(-1)!.ts,
    }

    this.emit('gain', gain)
    this.scheduleSnapshot()
  }

  /**
   * Redraws the bars soon, once, however many batches arrive meanwhile.
   *
   * Reading a backlog after the app was closed delivers batch after batch, and
   * a full redraw for each kept the main thread busy for seconds. The window's
   * click-through mouse hook runs on that thread, so the cursor stuttered
   * across the whole desktop for as long as it lasted. The floater still goes
   * out per batch — it is cheap — and the bars follow within a fraction of a
   * second.
   */
  private scheduleSnapshot(): void {
    if (this.pendingSnapshot || this.stopped) return
    this.pendingSnapshot = setTimeout(() => {
      this.pendingSnapshot = null
      this.emitSnapshot()
    }, INGEST_SNAPSHOT_DELAY_MS)
    this.pendingSnapshot.unref?.()
  }

  private startTimers(): void {
    this.snapshotTimer = setInterval(() => this.emitSnapshot(), this.snapshotIntervalMs)
    this.flushTimer = setInterval(() => {
      this.store.prune(this.now())
      void this.store.flush()
    }, this.flushIntervalMs)

    // Timers must not hold the process open on their own.
    this.snapshotTimer.unref?.()
    this.flushTimer.unref?.()
  }

  snapshot(): AppSnapshot {
    const now = this.now()
    this.reviveDismissed(now)

    const providers: ProviderView[] = this.sources.map((source) => {
      const stats = this.store.statsFor(source.id, now, this.weeklyConfig)
      return {
        provider: source.id,
        displayName: source.displayName,
        detect: this.detections.get(source.id) ?? {
          status: 'not-installed',
          root: null,
          detail: 'Not yet detected',
        },
        fiveHour: stats.fiveHour,
        weekly: stats.weekly,
        lastEventTs: stats.lastEventTs,
        lifetimeWeighted: stats.lifetimeWeighted,
        calibrationStale: stats.calibrationStale,
        ...reportedQuotasFor(source),
      }
    })

    // Sessions from every provider share one list: the question the user is
    // asking is "what is running right now", not "what is Claude running".
    // What needs the user comes first — a question, then finished work.
    const sessions = this.sources
      .flatMap((source) => source.listSessions?.() ?? [])
      .filter((session) => !this.dismissed.has(session.sessionId))
      .sort(compareSessions(now))

    return {
      now,
      activeProvider: this.activeProvider,
      providers,
      backfilling: this.backfilling,
      weeklyMode: this.weeklyConfig.mode,
      totalLifetimeWeighted: providers.reduce((sum, p) => sum + p.lifetimeWeighted, 0),
      sessions,
    }
  }

  private emitSnapshot(): void {
    if (this.stopped) return
    const snapshot = this.snapshot()
    this.emit('snapshot', snapshot)
    const alert = this.alerts.observe(snapshot.sessions, snapshot.now)
    if (alert) this.emit('alert', alert)
  }

  /**
   * Rewrites the active provider's limits so the current windows read as the
   * percentages the user copied from the provider's own usage screen.
   *
   * Returns what was applied, so the caller can clear the one-shot settings
   * and report back. A window with nothing in it is skipped rather than
   * producing a division by zero.
   */
  /**
   * Locks both windows to reset instants the provider reported, so the
   * displayed countdowns match its own rather than a reconstruction.
   *
   * Applied before the percentages, because moving a window boundary changes
   * how much usage falls inside it — and therefore what ceiling those
   * percentages imply.
   */
  applyKnownResets(
    sessionResetInMinutes: number | null,
    weeklyResetInMinutes: number | null,
  ): { sessionPhaseMs: number | null; weeklyAnchor: { day: number; hour: number; minute: number } | null } {
    const now = this.now()
    let sessionPhaseMs: number | null = null
    let weeklyAnchor: { day: number; hour: number; minute: number } | null = null

    if (sessionResetInMinutes !== null && sessionResetInMinutes >= 0) {
      const resetAt = now + sessionResetInMinutes * 60_000
      sessionPhaseMs = phaseOf(resetAt)
      this.store.setSessionPhase(sessionPhaseMs)
      this.keepReadingOnlyFor('session', resetAt)
    }

    if (weeklyResetInMinutes !== null && weeklyResetInMinutes >= 0) {
      // One reset instant fully determines a weekly anchor: its weekday and
      // time of day are all the schedule needs.
      const reset = new Date(now + weeklyResetInMinutes * 60_000)
      this.keepReadingOnlyFor('weekly', reset.getTime())
      weeklyAnchor = { day: reset.getDay(), hour: reset.getHours(), minute: reset.getMinutes() }
      this.weeklyConfig = {
        mode: 'anchored',
        anchorDay: weeklyAnchor.day,
        anchorHour: weeklyAnchor.hour,
        anchorMinute: weeklyAnchor.minute,
      }
    }

    if (sessionPhaseMs !== null || weeklyAnchor !== null) this.emitSnapshot()
    return { sessionPhaseMs, weeklyAnchor }
  }

  applyKnownPercentages(
    sessionPercent: number | null,
    weeklyPercent: number | null,
  ): { session: number | null; weekly: number | null } {
    const stats = this.store.statsFor(this.activeProvider, this.now(), this.weeklyConfig)
    const cal = this.store.calibrationFor(this.activeProvider)

    // A typed percentage is a reading too, and the newest one: where a reading
    // pins the window, a different figure takes its place, dated now. The same
    // figure is the fetched reading coming back through the prefilled form —
    // still dated at the fetch, or everything used since would vanish from the
    // bar — and its ceiling is solved from what had been logged by then.
    const now = this.now()
    const reading = this.store.usageAnchorFor(this.activeProvider)
    const sameReading = (anchor: QuotaAnchor | null | undefined, percent: number | null) =>
      !!anchor && percent !== null && now < anchor.resetsAt && anchor.percent === percent
    const retake = (anchor: QuotaAnchor | null, percent: number | null): QuotaAnchor | null =>
      anchor && percent !== null && now < anchor.resetsAt && anchor.percent !== percent
        ? { ...anchor, percent, fetchedAt: now }
        : anchor
    if (reading) {
      this.store.setUsageAnchor(this.activeProvider, {
        session: retake(reading.session, sessionPercent),
        weekly: retake(reading.weekly, weeklyPercent),
      })
    }
    const loggedFor = (window: WindowStats, anchor: QuotaAnchor | null | undefined, percent: number | null) =>
      window.weighted - (sameReading(anchor, percent) ? (window.reported?.weightedSince ?? 0) : 0)

    const session =
      sessionPercent !== null && stats.fiveHour
        ? limitFromKnownPercent(loggedFor(stats.fiveHour, reading?.session, sessionPercent), sessionPercent)
        : null
    const weekly =
      weeklyPercent !== null
        ? limitFromKnownPercent(loggedFor(stats.weekly, reading?.weekly, weeklyPercent), weeklyPercent)
        : null

    if (session === null && weekly === null) return { session: null, weekly: null }

    this.store.setCalibration(this.activeProvider, {
      ...cal,
      override5h: session ?? cal.override5h,
      overrideWeekly: weekly ?? cal.overrideWeekly,
      // Records which windows these ceilings describe, so a later change to the
      // window settings is detected rather than silently mis-applied.
      windowSignature: windowSignature(this.weeklyConfig, this.store.currentSessionPhase),
      updatedAt: this.now(),
    })

    this.emitSnapshot()
    return { session, weekly }
  }

  /**
   * Drops a stored reading whose window disagrees with a reset time the user
   * has just applied.
   *
   * The applied time is the newer information, so it decides the window; a
   * reading for some other window would otherwise keep overriding it and the
   * form would appear to do nothing. The time the fetch itself filled in comes
   * back truncated to the minute, so anything within the tolerance is the same
   * window and the reading stays.
   */
  private keepReadingOnlyFor(kind: 'session' | 'weekly', resetAt: number): void {
    const reading = this.store.usageAnchorFor('claude')
    const anchor = reading?.[kind]
    if (!reading || !anchor || Math.abs(anchor.resetsAt - resetAt) <= SAME_RESET_TOLERANCE_MS) return
    this.store.setUsageAnchor('claude', { ...reading, [kind]: null })
  }

  /**
   * Takes Claude's own reading as the starting point for both bars.
   *
   * Always Claude's: the endpoint it comes from is Claude's, whichever
   * provider the pet happens to be showing.
   */
  applyUsageAnchor(anchor: UsageAnchor): void {
    this.store.setUsageAnchor('claude', anchor)
    this.emitSnapshot()
  }

  /**
   * Hides a stopped conversation.
   *
   * Dismissals are kept in memory only, and cleared if the conversation starts
   * producing tokens again — a session that comes back to life is news worth
   * showing, not something the user already acknowledged.
   */
  dismissSession(sessionId: string): void {
    this.dismissed.add(sessionId)
    this.emitSnapshot()
  }

  /**
   * Un-dismisses anything that has become active since it was dismissed.
   *
   * Judged by `isSessionDismissible` — the same predicate that decides whether
   * the row can be clicked away at all, so a question to the user, which cannot
   * be dismissed, also brings a dismissed row back. An earlier version compared
   * `lastActivityTs` against the activity window directly, which stopped
   * agreeing once a finished turn marker began
   * ending a session immediately: a conversation that had just finished was
   * drawn as stopped and invited the click, while this still counted it active
   * and deleted the dismissal inside the very same snapshot. The click did
   * nothing whatsoever.
   *
   * One predicate for both is what keeps that from drifting apart again.
   */
  private reviveDismissed(now: number): void {
    if (this.dismissed.size === 0) return
    for (const source of this.sources) {
      for (const session of source.listSessions?.() ?? []) {
        if (this.dismissed.has(session.sessionId) && !isSessionDismissible(session, now)) {
          this.dismissed.delete(session.sessionId)
        }
      }
    }
  }

  setActiveProvider(provider: ProviderId): void {
    this.activeProvider = provider
    this.emitSnapshot()
  }

  setWeeklyConfig(config: WeeklyConfig): void {
    this.weeklyConfig = config
    this.emitSnapshot()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.snapshotTimer) clearInterval(this.snapshotTimer)
    if (this.flushTimer) clearInterval(this.flushTimer)
    if (this.pendingSnapshot) clearTimeout(this.pendingSnapshot)
    await Promise.all(this.watchers.map((w) => w.close().catch(() => undefined)))
    await this.store.flush()
  }
}

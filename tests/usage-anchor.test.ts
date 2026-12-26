import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DAY_MS, FIVE_HOURS_MS, HOUR_MS, WEEK_MS, weeklyRange, type WeeklyConfig } from '../src/core/blocks.js'
import { DEFAULT_LIMIT_5H, DEFAULT_LIMIT_WEEKLY } from '../src/core/calibration.js'
import { UsageStore, type UsageAnchor } from '../src/core/store.js'
import type { UsageEvent } from '../src/core/types.js'

/** On the hour, so window starts floored to the hour are easy to state. */
const NOW = Date.UTC(2026, 9, 12, 7, 0, 0)
const MINUTE = 60_000

const WEEKLY: WeeklyConfig = { mode: 'anchored', anchorDay: 4, anchorHour: 11, anchorMinute: 0 }

let seq = 0
/** Opus 5 output weighs 5 per token, so `weight` is the weighted total. */
function ev(ts: number, weight: number): UsageEvent {
  return {
    id: `a${seq++}`,
    provider: 'claude',
    ts,
    model: 'claude-opus-5',
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output: weight / 5,
  }
}

function sessionAnchor(percent: number, resetsAt: number, fetchedAt: number): UsageAnchor {
  return { session: { percent, resetsAt, fetchedAt }, weekly: null }
}

describe('bars anchored to the provider’s own reading', () => {
  let dir: string
  let store: UsageStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-anchor-'))
    store = new UsageStore({ dir })
    await store.load(NOW)
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('shows the reported session percentage rather than the local estimate', () => {
    // Local transcripts alone would put this at ~57%; the provider said 44%.
    store.addEvents([ev(NOW - 2 * HOUR_MS, 100_000_000)], NOW)
    store.setUsageAnchor('claude', sessionAnchor(44, NOW + 3 * HOUR_MS, NOW))

    const s = store.statsFor('claude', NOW + 1, WEEKLY).fiveHour!

    expect(s.ratio).toBeCloseTo(0.44, 10)
    expect(s.reported).toEqual({ percent: 44, fetchedAt: NOW, weightedSince: 0 })
  })

  it('uses the provider’s window instead of a fixed grid', () => {
    // A phase learned days ago puts the grid an hour off the real window —
    // the 16:59-versus-18:00 mismatch this replaces.
    store.setSessionPhase(59 * MINUTE)
    store.setUsageAnchor('claude', sessionAnchor(44, NOW + 3 * HOUR_MS, NOW))

    const s = store.statsFor('claude', NOW + 1, WEEKLY).fiveHour!

    expect(s.start).toBe(NOW + 3 * HOUR_MS - FIVE_HOURS_MS)
    expect(s.end).toBe(NOW + 3 * HOUR_MS)
    expect(s.msRemaining).toBe(3 * HOUR_MS - 1)
  })

  it('reports local usage inside the provider’s window, so a ceiling can be solved against it', () => {
    store.addEvents([ev(NOW - 3 * HOUR_MS, 7), ev(NOW - 2 * HOUR_MS, 11)], NOW)
    store.setUsageAnchor('claude', sessionAnchor(44, NOW + 3 * HOUR_MS, NOW))

    // Only the second event falls inside [NOW - 2h, NOW + 3h).
    expect(store.statsFor('claude', NOW + 1, WEEKLY).fiveHour!.weighted).toBe(11)
  })

  it('adds only what was logged after the reading, measured against the ceiling', () => {
    store.addEvents([ev(NOW - 2 * HOUR_MS, 100_000_000)], NOW)
    store.setUsageAnchor('claude', sessionAnchor(44, NOW + 3 * HOUR_MS, NOW))
    const fivePercent = DEFAULT_LIMIT_5H * 0.05
    store.addEvents([ev(NOW + 10 * MINUTE, fivePercent)], NOW + 10 * MINUTE)

    const s = store.statsFor('claude', NOW + 20 * MINUTE, WEEKLY).fiveHour!

    expect(s.ratio).toBeCloseTo(0.49, 6)
    expect(s.reported!.weightedSince).toBeCloseTo(fivePercent, 3)
  })

  it('opens the next window at the first message after the reset, not on the grid', () => {
    store.setSessionPhase(59 * MINUTE)
    store.setUsageAnchor('claude', sessionAnchor(80, NOW, NOW - HOUR_MS))
    // The event before the reset belongs to the window that already ended; it
    // must not pull the next window's start back across the reset.
    store.addEvents([ev(NOW - 30 * MINUTE, 5), ev(NOW + 2 * HOUR_MS + 10 * MINUTE, 7)], NOW + 3 * HOUR_MS)

    const s = store.statsFor('claude', NOW + 3 * HOUR_MS, WEEKLY).fiveHour!

    expect(s.start).toBe(NOW + 2 * HOUR_MS)
    expect(s.end).toBe(NOW + 2 * HOUR_MS + FIVE_HOURS_MS)
    expect(s.weighted).toBe(7)
    expect(s.reported).toBeUndefined()
  })

  it('shows no running session when nothing has been used since the reset', () => {
    store.setSessionPhase(59 * MINUTE)
    store.addEvents([ev(NOW - 30 * MINUTE, 5)], NOW)
    store.setUsageAnchor('claude', sessionAnchor(80, NOW, NOW - HOUR_MS))

    expect(store.statsFor('claude', NOW + HOUR_MS, WEEKLY).fiveHour).toBeNull()
  })

  it('shows the reported weekly percentage until the week resets', () => {
    const resetsAt = NOW + 2 * DAY_MS
    store.addEvents([ev(NOW - DAY_MS, 300_000_000)], NOW)
    store.setUsageAnchor('claude', { session: null, weekly: { percent: 48, resetsAt, fetchedAt: NOW } })
    const tenPercent = DEFAULT_LIMIT_WEEKLY * 0.1
    store.addEvents([ev(NOW + HOUR_MS, tenPercent)], NOW + HOUR_MS)

    const w = store.statsFor('claude', NOW + 2 * HOUR_MS, WEEKLY).weekly

    expect(w.start).toBe(resetsAt - WEEK_MS)
    expect(w.end).toBe(resetsAt)
    expect(w.ratio).toBeCloseTo(0.58, 6)
    expect(w.reported).toEqual({ percent: 48, fetchedAt: NOW, weightedSince: tenPercent })
  })

  it('returns to the configured week once the reported one has reset', () => {
    store.setUsageAnchor('claude', {
      session: null,
      weekly: { percent: 48, resetsAt: NOW - HOUR_MS, fetchedAt: NOW - DAY_MS },
    })

    const w = store.statsFor('claude', NOW, WEEKLY).weekly

    expect(w.start).toBe(weeklyRange(NOW, WEEKLY).start)
    expect(w.reported).toBeUndefined()
  })

  it('keeps the reading across a restart', async () => {
    store.setUsageAnchor('claude', sessionAnchor(44, NOW + 3 * HOUR_MS, NOW))
    await store.flush()

    const reopened = new UsageStore({ dir })
    await reopened.load(NOW)

    expect(reopened.statsFor('claude', NOW + 1, WEEKLY).fiveHour!.ratio).toBeCloseTo(0.44, 10)
  })

  it('anchors only the provider the reading came from', () => {
    store.setUsageAnchor('claude', sessionAnchor(44, NOW + 3 * HOUR_MS, NOW))

    expect(store.statsFor('codex', NOW + 1, WEEKLY).fiveHour).toBeNull()
  })
})

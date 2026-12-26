import { describe, expect, it } from 'vitest'
import {
  DAY_MS,
  FIVE_HOURS_MS,
  HOUR_MS,
  WEEK_MS,
  activeBlock,
  alignedWindow,
  buildBlocks,
  floorToHour,
  phaseOf,
  peakBlockWeighted,
  peakWeeklyWeighted,
  sumRange,
  weeklyRange,
} from '../src/core/blocks.js'
import type { UsageEvent } from '../src/core/types.js'

const BASE = Date.UTC(2026, 7, 5, 9, 37, 12) // 2026-08-05T09:37:12Z

let seq = 0
function ev(ts: number, output = 100): UsageEvent {
  return {
    id: `e${seq++}`,
    provider: 'claude',
    ts,
    model: 'claude-opus-5',
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output,
  }
}

describe('floorToHour', () => {
  it('snaps to the top of the hour', () => {
    expect(floorToHour(BASE)).toBe(Date.UTC(2026, 7, 5, 9, 0, 0))
  })

  it('is idempotent', () => {
    const once = floorToHour(BASE)
    expect(floorToHour(once)).toBe(once)
  })
})

describe('buildBlocks', () => {
  it('returns nothing for no events', () => {
    expect(buildBlocks([])).toEqual([])
  })

  it('anchors a block to the hour containing its first event', () => {
    const [block] = buildBlocks([ev(BASE)])
    expect(block!.start).toBe(Date.UTC(2026, 7, 5, 9, 0, 0))
    expect(block!.end).toBe(block!.start + FIVE_HOURS_MS)
    expect(block!.firstEventTs).toBe(BASE)
    expect(block!.eventCount).toBe(1)
  })

  it('keeps events inside the same window together, including across hour boundaries', () => {
    const blocks = buildBlocks([ev(BASE), ev(BASE + 25 * 60 * 1000), ev(BASE + 2 * HOUR_MS)])
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.eventCount).toBe(3)
    expect(blocks[0]!.counts.output).toBe(300)
  })

  it('opens a new block once the window has elapsed since the block start', () => {
    // The block is anchored at 09:00, so 14:00 is exactly its expiry.
    const anchor = Date.UTC(2026, 7, 5, 9, 0, 0)
    const blocks = buildBlocks([ev(BASE), ev(anchor + FIVE_HOURS_MS)])
    expect(blocks).toHaveLength(2)
    expect(blocks[1]!.start).toBe(anchor + FIVE_HOURS_MS)
  })

  it('keeps an event one millisecond before expiry in the same block', () => {
    const anchor = Date.UTC(2026, 7, 5, 9, 0, 0)
    const blocks = buildBlocks([ev(BASE), ev(anchor + FIVE_HOURS_MS - 1)])
    expect(blocks).toHaveLength(1)
  })

  it('opens a new block after a full window of idleness', () => {
    // Second event is inside the first block's clock window is irrelevant here:
    // the gap since the previous event is what trips it.
    const blocks = buildBlocks([ev(BASE), ev(BASE + FIVE_HOURS_MS + HOUR_MS)])
    expect(blocks).toHaveLength(2)
  })

  it('sorts unordered input without mutating the caller array', () => {
    const input = [ev(BASE + HOUR_MS), ev(BASE)]
    const snapshot = [...input]
    const blocks = buildBlocks(input)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.firstEventTs).toBe(BASE)
    expect(input).toEqual(snapshot)
  })

  it('accumulates weighted totals per block', () => {
    const blocks = buildBlocks([ev(BASE, 10), ev(BASE + 60_000, 20)])
    expect(blocks[0]!.weighted).toBeCloseTo(150, 6) // (10 + 20) output x5
  })
})

describe('activeBlock', () => {
  it('finds the block covering now', () => {
    const blocks = buildBlocks([ev(BASE)])
    expect(activeBlock(blocks, BASE + HOUR_MS)).toBe(blocks[0])
  })

  it('returns null once the last block has expired', () => {
    const blocks = buildBlocks([ev(BASE)])
    expect(activeBlock(blocks, blocks[0]!.end)).toBeNull()
    expect(activeBlock(blocks, BASE + DAY_MS)).toBeNull()
  })

  it('returns null when there are no blocks', () => {
    expect(activeBlock([], BASE)).toBeNull()
  })
})

describe('sumRange', () => {
  const events = [ev(BASE, 1), ev(BASE + HOUR_MS, 2), ev(BASE + 2 * HOUR_MS, 4)]

  it('treats the range as half-open [start, end)', () => {
    const r = sumRange(events, BASE, BASE + 2 * HOUR_MS)
    expect(r.eventCount).toBe(2)
    expect(r.counts.output).toBe(3)
  })

  it('is empty when the range excludes everything', () => {
    const r = sumRange(events, BASE - DAY_MS, BASE - HOUR_MS)
    expect(r.eventCount).toBe(0)
    expect(r.weighted).toBe(0)
  })
})

describe('weeklyRange', () => {
  it('rolling mode trails now by exactly seven days', () => {
    const r = weeklyRange(BASE, { mode: 'rolling', anchorDay: 0, anchorHour: 0 })
    expect(r.end).toBe(BASE)
    expect(r.end - r.start).toBe(WEEK_MS)
  })

  it('anchored mode lands on the configured local weekday and hour, at or before now', () => {
    for (const anchorDay of [0, 1, 3, 6]) {
      const r = weeklyRange(BASE, { mode: 'anchored', anchorDay, anchorHour: 4 })
      const start = new Date(r.start)
      expect(start.getDay()).toBe(anchorDay)
      expect(start.getHours()).toBe(4)
      expect(start.getMinutes()).toBe(0)
      expect(r.start).toBeLessThanOrEqual(BASE)
      expect(r.end).toBeGreaterThan(BASE)
    }
  })

  it('anchored windows are seven calendar days long', () => {
    const r = weeklyRange(BASE, { mode: 'anchored', anchorDay: 1, anchorHour: 0 })
    const days = (r.end - r.start) / DAY_MS
    // Whole days even across a DST boundary, since it steps the calendar date.
    expect(Math.round(days)).toBe(7)
  })
})

describe('alignedWindow', () => {
  it('produces a slot containing now', () => {
    const phase = phaseOf(Date.UTC(2026, 7, 5, 18, 30, 0))
    const w = alignedWindow(BASE, phase)
    expect(w.start).toBeLessThanOrEqual(BASE)
    expect(w.end).toBeGreaterThan(BASE)
    expect(w.end - w.start).toBe(FIVE_HOURS_MS)
  })

  it('ends exactly at the reset instant it was derived from', () => {
    // "Resets in 2 hr 22 min" from a provider's own panel.
    const reset = BASE + 142 * 60_000
    const w = alignedWindow(BASE, phaseOf(reset))
    expect(w.end).toBe(reset)
  })

  it('steps forward by exactly one window at the boundary', () => {
    const reset = BASE + 60 * 60_000
    const phase = phaseOf(reset)
    const before = alignedWindow(reset - 1, phase)
    const after = alignedWindow(reset, phase)
    expect(after.start).toBe(before.end)
    expect(after.start).toBe(reset)
  })

  it('tiles without gaps or overlaps across a full day', () => {
    const phase = phaseOf(BASE + 77 * 60_000)
    let cursor = alignedWindow(BASE, phase)
    for (let i = 0; i < 12; i++) {
      const next = alignedWindow(cursor.end, phase)
      expect(next.start).toBe(cursor.end)
      cursor = next
    }
  })

  it('handles instants before the phase epoch without jumping forward', () => {
    const phase = phaseOf(BASE)
    const w = alignedWindow(BASE - FIVE_HOURS_MS - 1000, phase)
    expect(w.start).toBeLessThanOrEqual(BASE - FIVE_HOURS_MS - 1000)
    expect(w.end).toBeGreaterThan(BASE - FIVE_HOURS_MS - 1000)
  })

  it('phaseOf is always within one window and stable across cycles', () => {
    const reset = Date.UTC(2026, 7, 5, 18, 30, 0)
    const phase = phaseOf(reset)
    expect(phase).toBeGreaterThanOrEqual(0)
    expect(phase).toBeLessThan(FIVE_HOURS_MS)
    // Any later reset on the same grid yields the same phase.
    expect(phaseOf(reset + 4 * FIVE_HOURS_MS)).toBe(phase)
  })
})

describe('anchored weekly with minutes', () => {
  it('honours a non-zero anchor minute', () => {
    // A provider resetting at 11:07 on Thursdays.
    const r = weeklyRange(BASE, { mode: 'anchored', anchorDay: 4, anchorHour: 11, anchorMinute: 7 })
    const start = new Date(r.start)
    expect(start.getDay()).toBe(4)
    expect(start.getHours()).toBe(11)
    expect(start.getMinutes()).toBe(7)
    expect(r.start).toBeLessThanOrEqual(BASE)
    expect(r.end).toBeGreaterThan(BASE)
  })

  it('defaults the minute to zero when omitted', () => {
    const r = weeklyRange(BASE, { mode: 'anchored', anchorDay: 1, anchorHour: 9 })
    expect(new Date(r.start).getMinutes()).toBe(0)
  })
})

describe('calibration peaks', () => {
  it('peakBlockWeighted picks the heaviest block', () => {
    const blocks = buildBlocks([
      ev(BASE, 10),
      ev(BASE + 10 * HOUR_MS, 100),
      ev(BASE + 20 * HOUR_MS, 50),
    ])
    expect(blocks).toHaveLength(3)
    expect(peakBlockWeighted(blocks)).toBeCloseTo(500, 6)
  })

  it('peakBlockWeighted is zero with no blocks', () => {
    expect(peakBlockWeighted([])).toBe(0)
  })

  it('peakWeeklyWeighted finds the densest trailing seven days', () => {
    // Three events packed into one week, then a lone event far later.
    const events = [
      ev(BASE, 10),
      ev(BASE + DAY_MS, 10),
      ev(BASE + 2 * DAY_MS, 10),
      ev(BASE + 60 * DAY_MS, 5),
    ]
    expect(peakWeeklyWeighted(events)).toBeCloseTo(150, 6) // 30 output x5
  })

  it('peakWeeklyWeighted drops events that age out of the window', () => {
    const events = [ev(BASE, 100), ev(BASE + WEEK_MS, 1)]
    // The second event is exactly a week later, so the first has aged out.
    expect(peakWeeklyWeighted(events)).toBeCloseTo(500, 6)
  })

  it('peakWeeklyWeighted is zero with no events', () => {
    expect(peakWeeklyWeighted([])).toBe(0)
  })
})

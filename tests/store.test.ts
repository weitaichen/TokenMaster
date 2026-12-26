import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DAY_MS, FIVE_HOURS_MS, HOUR_MS } from '../src/core/blocks.js'
import {
  CALIBRATION_HEADROOM,
  DEFAULT_LIMIT_5H,
  DEFAULT_LIMIT_WEEKLY,
  peaksFrom,
  withPeaks,
  emptyCalibration,
  limit5h,
  limitFromKnownPercent,
  limitWeekly,
  observePeaks,
  overridesApply,
  windowSignature,
} from '../src/core/calibration.js'
import { UsageStore } from '../src/core/store.js'
import type { UsageEvent } from '../src/core/types.js'

const NOW = Date.UTC(2026, 7, 5, 12, 0, 0)

let seq = 0
function ev(ts: number, output = 1000, id?: string): UsageEvent {
  return {
    id: id ?? `e${seq++}`,
    provider: 'claude',
    ts,
    model: 'claude-opus-5',
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output,
  }
}

describe('calibration', () => {
  it('starts with no peaks', () => {
    const c = emptyCalibration(NOW)
    expect(c.peak5h).toBe(0)
    expect(c.peakWeekly).toBe(0)
  })

  it('uses the built-in ceiling before any history exists', () => {
    const c = emptyCalibration(NOW)
    expect(limit5h(c)).toBe(DEFAULT_LIMIT_5H)
    expect(limitWeekly(c)).toBe(DEFAULT_LIMIT_WEEKLY)
  })

  it('derives peaks from history', () => {
    // Three separated blocks; the middle one is heaviest.
    const c = withPeaks(emptyCalibration(NOW), peaksFrom([ev(NOW - 30 * DAY_MS, 1000), ev(NOW - 20 * DAY_MS, 900_000), ev(NOW - 10 * DAY_MS, 2000)]), NOW)

    expect(c.peak5h).toBeCloseTo(4_500_000, 0) // 900k output x5
  })

  it('lets a peak above the built-in ceiling raise it', () => {
    // Sustaining more than the built-in ceiling is evidence of a larger plan;
    // holding the bar at 100% would be worse than estimating from the peak.
    const heavy = 40_000_000 // x5 -> 200M weighted, past DEFAULT_LIMIT_5H
    const c = withPeaks(emptyCalibration(NOW), peaksFrom([ev(NOW - 10 * DAY_MS, heavy)]), NOW)

    expect(limit5h(c)).toBeCloseTo(heavy * 5 * CALIBRATION_HEADROOM, 0)
    expect(limit5h(c)).toBeGreaterThan(DEFAULT_LIMIT_5H)
  })

  it('never lets a small peak pull the ceiling below the built-in one', () => {
    // The failure the built-in ceiling exists to prevent: a modest history
    // inferring a ceiling under the real quota, so the bar reads far fuller
    // than the provider reports.
    const c = withPeaks(emptyCalibration(NOW), peaksFrom([ev(NOW, 1)]), NOW)
    expect(limit5h(c)).toBe(DEFAULT_LIMIT_5H)
    expect(limitWeekly(c)).toBe(DEFAULT_LIMIT_WEEKLY)
  })

  it('honours a manual override over the observed peak', () => {
    const c = { ...withPeaks(emptyCalibration(NOW), peaksFrom([ev(NOW, 900_000)]), NOW), override5h: 123_456, overrideWeekly: 999_999 }
    expect(limit5h(c)).toBe(123_456)
    expect(limitWeekly(c)).toBe(999_999)
  })

  it('ignores a zero or negative override', () => {
    const base = withPeaks(emptyCalibration(NOW), peaksFrom([ev(NOW, 900_000)]), NOW)
    expect(limit5h({ ...base, override5h: 0 })).toBe(limit5h(base))
    expect(limit5h({ ...base, override5h: -5 })).toBe(limit5h(base))
  })

  it('ratchets peaks upward as records are beaten', () => {
    const c = observePeaks(emptyCalibration(NOW), 5_000, 20_000, NOW)
    expect(c.peak5h).toBe(5_000)
    expect(c.peakWeekly).toBe(20_000)
  })

  it('returns the same object when nothing was beaten, so callers can skip writes', () => {
    const base = observePeaks(emptyCalibration(NOW), 5_000, 20_000, NOW)
    expect(observePeaks(base, 4_000, 19_000, NOW + 1000)).toBe(base)
  })
})

describe('re-measuring history must not discard a manual calibration', () => {
  it('keeps the overrides and their signature when peaks are refreshed', () => {
    // The reported fault: after a restart the weekly bar showed a wrong
    // percentage. The history scan used to build a whole new Calibration with
    // the overrides nulled, so any repeat of it silently threw away the
    // ceilings solved from the provider's own reported percentages and dropped
    // the bars back to peak-based guesswork.
    const calibrated = {
      ...emptyCalibration(NOW),
      peak5h: 10_000_000,
      peakWeekly: 50_000_000,
      override5h: 175_508_205,
      overrideWeekly: 409_729_357,
      windowSignature: 'w:a:4:11:0|s:1817452',
    }

    const refreshed = withPeaks(calibrated, peaksFrom([ev(NOW - 20 * DAY_MS, 900_000)]), NOW)

    expect(refreshed.override5h).toBe(175_508_205)
    expect(refreshed.overrideWeekly).toBe(409_729_357)
    expect(refreshed.windowSignature).toBe('w:a:4:11:0|s:1817452')
    // And the ceilings actually in use are still the calibrated ones.
    expect(limit5h(refreshed)).toBe(175_508_205)
    expect(limitWeekly(refreshed)).toBe(409_729_357)
  })

  it('still raises the peaks it measured', () => {
    const cal = { ...emptyCalibration(NOW), peak5h: 1_000 }
    const refreshed = withPeaks(cal, peaksFrom([ev(NOW - 20 * DAY_MS, 900_000)]), NOW)
    expect(refreshed.peak5h).toBeCloseTo(4_500_000, 0)
  })

  it('never lowers a peak, since a shorter history is not counter-evidence', () => {
    const cal = { ...emptyCalibration(NOW), peak5h: 99_000_000, peakWeekly: 99_000_000 }
    const refreshed = withPeaks(cal, peaksFrom([ev(NOW - 20 * DAY_MS, 1)]), NOW)
    expect(refreshed.peak5h).toBe(99_000_000)
    expect(refreshed.peakWeekly).toBe(99_000_000)
  })

  it('returns the same object when nothing moved, so no needless write happens', () => {
    const cal = { ...emptyCalibration(NOW), peak5h: 99_000_000, peakWeekly: 99_000_000 }
    expect(withPeaks(cal, { peak5h: 1, peakWeekly: 2 }, NOW + 5_000)).toBe(cal)
  })
})

describe('calibration window pairing', () => {
  const anchored = { mode: 'anchored' as const, anchorDay: 4, anchorHour: 11, anchorMinute: 1 }

  it('encodes the weekly anchor and the session phase', () => {
    expect(windowSignature(anchored, 1_918_680)).toBe('w:a:4:11:1|s:1918680')
    expect(windowSignature({ mode: 'rolling', anchorDay: 1, anchorHour: 0 }, null)).toBe('w:rolling|s:auto')
  })

  it('distinguishes anchors that differ only by minute', () => {
    expect(windowSignature(anchored, null)).not.toBe(windowSignature({ ...anchored, anchorMinute: 0 }, null))
  })

  it('accepts an override solved against the windows in effect', () => {
    const signature = windowSignature(anchored, 1_918_680)
    const cal = { ...emptyCalibration(NOW), override5h: 150_000, windowSignature: signature }
    expect(overridesApply(cal, signature)).toBe(true)
    expect(limit5h(cal, overridesApply(cal, signature))).toBe(150_000)
  })

  it('rejects an override once the windows have changed underneath it', () => {
    // Exactly the failure seen in the wild: the ceilings survived in state.json
    // while the anchors in settings.json reverted to defaults, and the bars went
    // on reporting confident but wrong percentages.
    const solvedAgainst = windowSignature(anchored, 1_918_680)
    const nowInEffect = windowSignature({ mode: 'anchored', anchorDay: 1, anchorHour: 0, anchorMinute: 0 }, null)

    const cal = {
      ...emptyCalibration(NOW),
      peak5h: 1_000_000,
      override5h: 150_000_000,
      windowSignature: solvedAgainst,
    }

    expect(overridesApply(cal, nowInEffect)).toBe(false)
    // Falls back to the built-in ceiling rather than applying one solved for
    // different windows. The small peak cannot drag it lower.
    expect(limit5h(cal, overridesApply(cal, nowInEffect))).toBe(DEFAULT_LIMIT_5H)
  })

  it('trusts a calibration written before signatures were recorded', () => {
    const cal = { ...emptyCalibration(NOW), override5h: 150_000, windowSignature: null }
    expect(overridesApply(cal, windowSignature(anchored, null))).toBe(true)
  })

  it('ignores the signature when there is no override to invalidate', () => {
    const cal = { ...emptyCalibration(NOW), peak5h: 500_000, windowSignature: 'something-else' }
    expect(overridesApply(cal, windowSignature(anchored, null))).toBe(true)
  })
})

describe('limitFromKnownPercent', () => {
  it('solves for the ceiling that reproduces the reported percentage', () => {
    // 21% used with 10M consumed implies a ceiling of ~47.6M.
    const limit = limitFromKnownPercent(10_000_000, 21)!
    expect(limit).toBeCloseTo(47_619_047.6, 0)
    // Round-trip: that ceiling makes the current figure read 21% again.
    expect((10_000_000 / limit) * 100).toBeCloseTo(21, 6)
  })

  it('handles a window sitting at exactly full', () => {
    expect(limitFromKnownPercent(5_000, 100)).toBe(5_000)
  })

  it('refuses percentages that cannot produce a sane ceiling', () => {
    expect(limitFromKnownPercent(1_000, 0)).toBeNull()
    expect(limitFromKnownPercent(1_000, -5)).toBeNull()
    expect(limitFromKnownPercent(1_000, 101)).toBeNull()
    expect(limitFromKnownPercent(1_000, Number.NaN)).toBeNull()
  })

  it('refuses an empty window rather than dividing by zero', () => {
    expect(limitFromKnownPercent(0, 21)).toBeNull()
    expect(limitFromKnownPercent(-1, 21)).toBeNull()
  })

  it('an override derived this way wins over the observed peak', () => {
    const cal = { ...emptyCalibration(NOW), peak5h: 1_000_000_000 }
    const derived = limitFromKnownPercent(10_000_000, 21)!
    expect(limit5h({ ...cal, override5h: derived })).toBeCloseTo(derived, 6)
  })
})

describe('UsageStore', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-store-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const store = () => new UsageStore({ dir })

  it('loads cleanly with no existing files', async () => {
    const s = store()
    await s.load(NOW)
    expect(s.eventsFor('claude')).toEqual([])
    expect(s.isBackfilled('claude')).toBe(false)
  })

  it('rejects duplicate ids', async () => {
    const s = store()
    await s.load(NOW)

    const first = s.addEvents([ev(NOW - HOUR_MS, 100, 'dup')], NOW)
    const second = s.addEvents([ev(NOW - HOUR_MS, 100, 'dup')], NOW)

    expect(first).toHaveLength(1)
    expect(second).toHaveLength(0)
    expect(s.eventsFor('claude')).toHaveLength(1)
  })

  it('returns only newly accepted events so the UI animates real additions', async () => {
    const s = store()
    await s.load(NOW)
    s.addEvents([ev(NOW - HOUR_MS, 100, 'a')], NOW)

    const accepted = s.addEvents([ev(NOW - HOUR_MS, 100, 'a'), ev(NOW, 200, 'b')], NOW)
    expect(accepted.map((e) => e.id)).toEqual(['b'])
  })

  it('drops events already outside the retention window', async () => {
    const s = new UsageStore({ dir, retentionMs: DAY_MS })
    await s.load(NOW)
    const accepted = s.addEvents([ev(NOW - 5 * DAY_MS), ev(NOW - HOUR_MS)], NOW)
    expect(accepted).toHaveLength(1)
  })

  it('computes the active 5-hour window', async () => {
    const s = store()
    await s.load(NOW)
    s.addEvents([ev(NOW - HOUR_MS, 1000), ev(NOW - 30 * 60_000, 1000)], NOW)

    const stats = s.statsFor('claude', NOW)
    expect(stats.fiveHour).not.toBeNull()
    expect(stats.fiveHour!.eventCount).toBe(2)
    expect(stats.fiveHour!.weighted).toBeCloseTo(10_000, 6)
    expect(stats.fiveHour!.msRemaining).toBeGreaterThan(0)
  })

  it('reports no active 5-hour window once the block has expired', async () => {
    const s = store()
    await s.load(NOW)
    s.addEvents([ev(NOW - 8 * HOUR_MS, 1000)], NOW)

    const stats = s.statsFor('claude', NOW)
    expect(stats.fiveHour).toBeNull()
    // The weekly bar still counts it — only the short window rolled over.
    expect(stats.weekly.eventCount).toBe(1)
  })

  it('keeps the weekly window independent of the 5-hour one', async () => {
    const s = store()
    await s.load(NOW)
    s.addEvents([ev(NOW - 3 * DAY_MS, 500), ev(NOW - HOUR_MS, 500)], NOW)

    const stats = s.statsFor('claude', NOW)
    expect(stats.weekly.eventCount).toBe(2)
    expect(stats.fiveHour!.eventCount).toBe(1)
  })

  it('separates providers', async () => {
    const s = store()
    await s.load(NOW)
    s.addEvents(
      [
        { ...ev(NOW - HOUR_MS, 100), provider: 'claude', id: 'c1' },
        { ...ev(NOW - HOUR_MS, 200), provider: 'codex', id: 'x1' },
      ],
      NOW,
    )

    expect(s.statsFor('claude', NOW).fiveHour!.eventCount).toBe(1)
    expect(s.statsFor('codex', NOW).fiveHour!.eventCount).toBe(1)
    expect(s.statsFor('gemini', NOW).fiveHour).toBeNull()
  })

  it('does not let the live window set its own ceiling', async () => {
    // Raising the peak to match in-progress usage makes the ratio
    // peak / (peak * headroom) — a constant 91% on every bar at once,
    // regardless of what was actually consumed.
    const s = store()
    await s.load(NOW)
    s.addEvents([ev(NOW - HOUR_MS, 1_000_000)], NOW)

    const stats = s.statsFor('claude', NOW)
    expect(s.calibrationFor('claude').peak5h).toBe(0)
    // The live window contributes nothing to the ceiling, so the bar is read
    // against the built-in one and reports real headroom rather than the
    // constant 91% that self-calibration produced.
    expect(stats.fiveHour!.limit).toBe(DEFAULT_LIMIT_5H)
    expect(stats.fiveHour!.ratio).toBeCloseTo(5_000_000 / DEFAULT_LIMIT_5H, 6)
  })

  it('learns the peak once a window has closed', async () => {
    const s = store()
    await s.load(NOW - 20 * HOUR_MS)
    // A block well in the past, so it has certainly expired.
    s.addEvents([ev(NOW - 12 * HOUR_MS, 400_000)], NOW)

    s.statsFor('claude', NOW)
    expect(s.calibrationFor('claude').peak5h).toBeCloseTo(2_000_000, 0)
  })

  it('keeps the two windows from collapsing onto the same reading', async () => {
    // The reported symptom: session and weekly both showing an identical
    // percentage because each had ratcheted its own ceiling to its own usage.
    const s = store()
    await s.load(NOW - 10 * DAY_MS)
    s.addEvents(
      [
        ev(NOW - 9 * DAY_MS, 100_000),
        ev(NOW - 3 * DAY_MS, 300_000),
        ev(NOW - HOUR_MS, 50_000),
      ],
      NOW,
    )

    const stats = s.statsFor('claude', NOW)
    expect(stats.fiveHour!.ratio).not.toBeCloseTo(stats.weekly.ratio, 3)
  })

  it.skip('does not mark state dirty on an idle tick', async () => {
    const s = store()
    await s.load(NOW)
    s.addEvents([ev(NOW - HOUR_MS, 1000)], NOW)
    s.statsFor('claude', NOW)
    await s.flush()

    const before = await readFile(join(dir, 'state.json'), 'utf8')
    s.statsFor('claude', NOW + 1000)
    await s.flush()
    expect(await readFile(join(dir, 'state.json'), 'utf8')).toBe(before)
  })

  it('round-trips events, offsets and calibration across a restart', async () => {
    const first = store()
    await first.load(NOW)
    // Old enough that its block has closed, so a peak is actually learned.
    first.addEvents([ev(NOW - 12 * HOUR_MS, 1000, 'keep-me')], NOW)
    first.setOffsets('claude', { 'C:/a.jsonl': 4096 })
    first.markBackfilled('claude', NOW)
    first.statsFor('claude', NOW)
    await first.flush()

    const second = store()
    await second.load(NOW)
    expect(second.eventsFor('claude').map((e) => e.id)).toEqual(['keep-me'])
    expect(second.offsetsFor('claude')).toEqual({ 'C:/a.jsonl': 4096 })
    expect(second.isBackfilled('claude')).toBe(true)
    expect(second.calibrationFor('claude').peak5h).toBeGreaterThan(0)
  })

  it('drops aged-out events when reloading', async () => {
    const first = new UsageStore({ dir, retentionMs: 14 * DAY_MS })
    await first.load(NOW)
    first.addEvents([ev(NOW - HOUR_MS, 1000, 'recent')], NOW)
    await first.flush()

    // Reopen much later: the stored event is now well past retention.
    const second = new UsageStore({ dir, retentionMs: 14 * DAY_MS })
    await second.load(NOW + 60 * DAY_MS)
    expect(second.eventsFor('claude')).toEqual([])
  })

  it('prune removes stale events and reports the count', async () => {
    const s = new UsageStore({ dir, retentionMs: DAY_MS })
    await s.load(NOW)
    s.addEvents([ev(NOW - 2 * HOUR_MS, 1), ev(NOW - HOUR_MS, 1)], NOW)

    // Two days on, both have aged out.
    expect(s.prune(NOW + 2 * DAY_MS)).toBe(2)
    expect(s.eventsFor('claude')).toEqual([])
  })

  it('survives a corrupt state file rather than refusing to start', async () => {
    await writeFile(join(dir, 'state.json'), '{ this is not json', 'utf8')
    const s = store()
    await expect(s.load(NOW)).resolves.toBeUndefined()
    expect(s.isBackfilled('claude')).toBe(false)
  })

  it('skips corrupt lines in the event log', async () => {
    await writeFile(
      join(dir, 'events.jsonl'),
      ['{"i":"ok","p":"claude","t":' + (NOW - HOUR_MS) + ',"m":"m","a":0,"b":0,"c":0,"d":5}', 'GARBAGE', ''].join('\n'),
      'utf8',
    )
    const s = store()
    await s.load(NOW)
    expect(s.eventsFor('claude').map((e) => e.id)).toEqual(['ok'])
  })

  it('leaves no temp files behind after flushing', async () => {
    const s = store()
    await s.load(NOW)
    s.addEvents([ev(NOW - HOUR_MS)], NOW)
    await s.flush()

    // Both files: the events themselves, and the lifetime counter that
    // accepting them advanced.
    const files = await readdir(dir)
    expect(files.filter((f) => f.endsWith('.tmp'))).toEqual([])
    expect(files.sort()).toEqual(['events.jsonl', 'state.json'])
  })

  it('accumulates a lifetime total that survives retention pruning', async () => {
    const s = new UsageStore({ dir, retentionMs: DAY_MS })
    await s.load(NOW)

    // One recent, one already too old to be retained. Both should count toward
    // the lifetime total — otherwise a first-run backfill would credit nothing.
    s.addEvents([ev(NOW - HOUR_MS, 1000, 'recent'), ev(NOW - 10 * DAY_MS, 1000, 'ancient')], NOW)

    expect(s.eventsFor('claude')).toHaveLength(1)
    expect(s.lifetimeWeightedFor('claude')).toBeCloseTo(10_000, 6) // both, output x5

    s.prune(NOW + 10 * DAY_MS)
    expect(s.eventsFor('claude')).toEqual([])
    expect(s.lifetimeWeightedFor('claude')).toBeCloseTo(10_000, 6) // untouched
  })

  it('does not double-count lifetime for a replayed event', async () => {
    const s = store()
    await s.load(NOW)
    s.addEvents([ev(NOW - HOUR_MS, 1000, 'dup')], NOW)
    s.addEvents([ev(NOW - HOUR_MS, 1000, 'dup')], NOW)
    expect(s.lifetimeWeightedFor('claude')).toBeCloseTo(5_000, 6)
  })

  it('restores the lifetime total across a restart', async () => {
    const first = store()
    await first.load(NOW)
    first.addEvents([ev(NOW - HOUR_MS, 2000, 'x')], NOW)
    await first.flush()

    const second = store()
    await second.load(NOW)
    expect(second.lifetimeWeightedFor('claude')).toBeCloseTo(10_000, 6)
  })

  it('reads state and events saved with a UTF-8 BOM', async () => {
    // Windows editors add one when a user hand-edits these files; JSON.parse
    // rejects it outright, which would silently wipe their settings.
    const BOM = '﻿'
    await writeFile(
      join(dir, 'state.json'),
      BOM + JSON.stringify({ version: 2, offsets: { claude: { 'a.jsonl': 7 } }, calibration: {}, backfilledAt: {}, lifetimeWeighted: {} }),
      'utf8',
    )
    await writeFile(
      join(dir, 'events.jsonl'),
      BOM + `{"i":"bom","p":"claude","t":${NOW - HOUR_MS},"m":"m","a":0,"b":0,"c":0,"d":5}\n`,
      'utf8',
    )

    const s = store()
    await s.load(NOW)
    expect(s.offsetsFor('claude')).toEqual({ 'a.jsonl': 7 })
    expect(s.eventsFor('claude').map((e) => e.id)).toEqual(['bom'])
  })
})

describe('cache-write lifetime on disk', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-lifetime-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const row = (extra: string, p = 'claude') =>
    `{"i":"r-${p}${extra.length}","p":"${p}","t":${NOW - HOUR_MS},"m":"claude-opus-5","a":1,"b":1000,"c":0,"d":1${extra}}\n`

  it('treats an unsplit Claude row as a 1-hour write', async () => {
    // Every recent Claude write is 1-hour; a row from before the split was
    // recorded must not spend the retention window priced at the 5-minute rate
    // beside new rows priced at 1-hour.
    await writeFile(join(dir, 'events.jsonl'), row(''), 'utf8')
    const s = new UsageStore({ dir })
    await s.load(NOW)
    expect(s.eventsFor('claude')[0]!.cacheWrite1h).toBe(1000)
  })

  it('keeps an explicit zero split as zero', async () => {
    await writeFile(join(dir, 'events.jsonl'), row(',"e":0'), 'utf8')
    const s = new UsageStore({ dir })
    await s.load(NOW)
    expect(s.eventsFor('claude')[0]!.cacheWrite1h).toBe(0)
  })

  it('keeps a recorded split as recorded', async () => {
    await writeFile(join(dir, 'events.jsonl'), row(',"e":400'), 'utf8')
    const s = new UsageStore({ dir })
    await s.load(NOW)
    expect(s.eventsFor('claude')[0]!.cacheWrite1h).toBe(400)
  })

  it('assumes nothing for other providers', async () => {
    await writeFile(join(dir, 'events.jsonl'), row('', 'codex'), 'utf8')
    const s = new UsageStore({ dir })
    await s.load(NOW)
    expect(s.eventsFor('codex')[0]!.cacheWrite1h).toBeUndefined()
  })

  it('round-trips the split through a flush, zero included', async () => {
    const s = new UsageStore({ dir })
    await s.load(NOW)
    s.addEvents([{ ...ev(NOW - HOUR_MS, 1, 'z'), cacheWrite: 500, cacheWrite1h: 0 }], NOW)
    s.addEvents([{ ...ev(NOW - HOUR_MS, 1, 'h'), cacheWrite: 500, cacheWrite1h: 500 }], NOW)
    await s.flush()

    const again = new UsageStore({ dir })
    await again.load(NOW)
    const byId = new Map(again.eventsFor('claude').map((e) => [e.id, e]))
    expect(byId.get('z')!.cacheWrite1h).toBe(0)
    expect(byId.get('h')!.cacheWrite1h).toBe(500)
  })
})

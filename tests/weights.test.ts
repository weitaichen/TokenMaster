import { describe, expect, it } from 'vitest'
import { rawTotal, type TokenCounts } from '../src/core/types.js'
import {
  BASE_PRICE,
  FABLE_5_1,
  HAIKU_4_5,
  OPUS_5,
  SONNET_5,
  pricesFor,
  weighted,
  weightedBreakdown,
  weightsFor,
} from '../src/core/weights.js'

/**
 * Golden case: the full lifetime totals read off a real ~/.claude/stats-cache.json
 * (2026-01 through 2026-07). These numbers anchor the weighting scheme against
 * data that actually exists rather than a synthetic fixture.
 *
 * They carry no model and no cache-lifetime split, so they weigh as Opus 5 with
 * 5-minute writes — the exact arithmetic of the first version. Holding these
 * steady is what proves the per-model change did not move an Opus user's
 * numbers.
 */
const REAL_HISTORY: TokenCounts = {
  input: 4_803_904,
  cacheWrite: 268_911_699,
  cacheRead: 7_614_262_293,
  output: 32_736_539,
}

describe('weighted totals against real history', () => {
  it('produces the expected weighted total', () => {
    expect(weighted(REAL_HISTORY)).toBeCloseTo(1_266_052_452.05, 1)
  })

  it('keeps cacheRead the majority share even after weighting', () => {
    const total = weighted(REAL_HISTORY)
    const parts = weightedBreakdown(REAL_HISTORY)
    const pct = (n: number) => (n / total) * 100

    // Weighting compresses cacheRead from 96.1% of raw tokens to 60.1% of
    // weighted tokens — it does not dethrone it. cacheRead outnumbers output
    // 233:1 while being only 50x cheaper per token.
    expect(pct(parts.input)).toBeCloseTo(0.38, 1)
    expect(pct(parts.cacheWrite)).toBeCloseTo(26.55, 1)
    expect(pct(parts.cacheRead)).toBeCloseTo(60.14, 1)
    expect(pct(parts.output)).toBeCloseTo(12.93, 1)
  })

  it('raises output visibility ~31x relative to its raw share', () => {
    const rawShare = REAL_HISTORY.output / rawTotal(REAL_HISTORY)
    const weightedShare = weightedBreakdown(REAL_HISTORY).output / weighted(REAL_HISTORY)
    expect(weightedShare / rawShare).toBeCloseTo(31.3, 0)
  })

  it('compresses a single real message ~9x versus the raw sum', () => {
    // An actual assistant record: mostly cache reads on a long conversation.
    const message: TokenCounts = { input: 2, cacheWrite: 491, cacheRead: 384_406, output: 608 }
    expect(rawTotal(message)).toBe(385_507)
    expect(weighted(message)).toBeCloseTo(42_096.35, 2)
    expect(rawTotal(message) / weighted(message)).toBeCloseTo(9.16, 1)
  })

  it('weighs an explicit Opus 5 event identically to a model-less one', () => {
    // The compatibility promise in one line: naming the model that almost all
    // usage is must change nothing.
    expect(weighted({ ...REAL_HISTORY, model: 'claude-opus-5' })).toBe(weighted(REAL_HISTORY))
  })
})

describe('per-model prices', () => {
  it('normalises Opus 5 input to exactly 1', () => {
    expect(BASE_PRICE).toBe(OPUS_5.input)
    const w = weightsFor('claude-opus-5')
    expect(w.input).toBe(1)
    expect(w.cacheWrite5m).toBeCloseTo(1.25, 10)
    expect(w.cacheWrite1h).toBeCloseTo(2, 10)
    expect(w.cacheRead).toBeCloseTo(0.1, 10)
    expect(w.output).toBeCloseTo(5, 10)
  })

  it('gives Fable 5.1 double the price on everything but cache reads', () => {
    const w = weightsFor('claude-fable-5-1')
    expect(w.input).toBe(2)
    expect(w.cacheWrite5m).toBeCloseTo(2.5, 10)
    expect(w.cacheWrite1h).toBe(4)
    expect(w.output).toBe(10)
    // The 0.025x cache-read multiplier: the one place Fable is cheaper.
    expect(w.cacheRead).toBeCloseTo(0.05, 10)
    expect(w.cacheRead).toBeLessThan(weightsFor('claude-opus-5').cacheRead)
  })

  it('corrects the old overcount of the smaller models', () => {
    // The first version priced everything as Opus, so Sonnet read 2.5x too high
    // and Haiku 5x.
    expect(weightsFor('claude-sonnet-5').output).toBeCloseTo(2, 10)
    expect(weightsFor('claude-haiku-4-5-20251001').output).toBeCloseTo(1, 10)
    expect(pricesFor('claude-sonnet-5')).toBe(SONNET_5)
    expect(pricesFor('claude-haiku-4-5-20251001')).toBe(HAIKU_4_5)
  })

  it('reprices a real Fable 5.1 record', () => {
    // The first Fable assistant record on this machine: an hour-long cache write
    // of the whole context, a little cache read, and a reply that was 46%
    // thinking. Model-blind, 5-minute pricing undercounts it more than 3x.
    const record = {
      model: 'claude-fable-5-1',
      input: 32,
      cacheWrite: 420_956,
      cacheWrite1h: 420_956,
      cacheRead: 42_376,
      output: 1_773,
    }
    const modelBlind = weighted({ ...record, model: undefined, cacheWrite1h: undefined })
    const priced = weighted(record)

    expect(modelBlind).toBeCloseTo(539_329.6, 1)
    expect(priced).toBeCloseTo(1_703_736.8, 1)
    expect(priced / modelBlind).toBeGreaterThan(3)
  })

  it('matches dated model ids by prefix, longest first', () => {
    expect(pricesFor('claude-haiku-4-5-20251001')).toBe(HAIKU_4_5)
    // Opus 4.8 shares a prefix with the retired Opus 4 but not its price.
    expect(pricesFor('claude-opus-4-8')).toBe(OPUS_5)
    expect(pricesFor('claude-opus-4-1-20250805').input).toBe(15)
    expect(pricesFor('claude-opus-4').input).toBe(15)
  })

  it('falls back by family, then to Opus 5', () => {
    expect(pricesFor('claude-fable-6')).toBe(FABLE_5_1)
    expect(pricesFor('claude-mythos-9')).toBe(FABLE_5_1)
    expect(pricesFor('claude-sonnet-7')).toBe(SONNET_5)
    expect(pricesFor('claude-haiku-9')).toBe(HAIKU_4_5)
    expect(pricesFor('something-else')).toBe(OPUS_5)
    expect(pricesFor(undefined)).toBe(OPUS_5)
    expect(pricesFor('')).toBe(OPUS_5)
  })

  it('is case-insensitive about the id', () => {
    expect(pricesFor('Claude-Fable-5-1')).toBe(FABLE_5_1)
  })
})

describe('cache-write lifetime', () => {
  const base = { model: 'claude-opus-5', input: 0, cacheRead: 0, output: 0 }

  it('prices a 1-hour write at 2x and a 5-minute write at 1.25x', () => {
    expect(weighted({ ...base, cacheWrite: 1000, cacheWrite1h: 1000 })).toBe(2000)
    expect(weighted({ ...base, cacheWrite: 1000, cacheWrite1h: 0 })).toBe(1250)
    expect(weighted({ ...base, cacheWrite: 1000 })).toBe(1250)
  })

  it('splits a mixed write between the two rates', () => {
    // 400 at 2x plus 600 at 1.25x.
    expect(weighted({ ...base, cacheWrite: 1000, cacheWrite1h: 400 })).toBe(800 + 750)
  })

  it('never lets a malformed split go negative', () => {
    // More 1-hour tokens than were written at all: clamp to the total rather
    // than subtracting into a negative 5-minute share.
    expect(weighted({ ...base, cacheWrite: 1000, cacheWrite1h: 5000 })).toBe(2000)
    expect(weighted({ ...base, cacheWrite: 1000, cacheWrite1h: -50 })).toBe(1250)
  })

  it('folds both lifetimes into the one cacheWrite category on the breakdown', () => {
    const parts = weightedBreakdown({ ...base, cacheWrite: 1000, cacheWrite1h: 400 })
    expect(parts.cacheWrite).toBe(800 + 750)
    expect(parts.input + parts.cacheRead + parts.output).toBe(0)
  })
})

describe('weight modes', () => {
  const fable = { model: 'claude-fable-5-1', input: 10, cacheWrite: 20, cacheWrite1h: 20, cacheRead: 30, output: 40 }

  it("'raw' reduces to a plain sum whatever the model", () => {
    expect(weighted(fable, 'raw')).toBe(rawTotal(fable))
    expect(weighted(REAL_HISTORY, 'raw')).toBe(rawTotal(REAL_HISTORY))
  })

  it("'no-cache-read' drops cache reads and keeps the model's other prices", () => {
    const withReads = weighted(fable, 'no-cache-read')
    const noReads = weighted({ ...fable, cacheRead: 0 }, 'no-cache-read')
    expect(withReads).toBe(noReads)
    expect(weightsFor('claude-fable-5-1', 'no-cache-read').output).toBe(10)
  })

  it('is zero for zero counts in every mode', () => {
    const zero = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }
    for (const mode of ['price', 'raw', 'no-cache-read'] as const) {
      expect(weighted(zero, mode)).toBe(0)
    }
  })
})

describe('weightsFor is computed once per model', () => {
  // The bars re-weigh every retained record once a second; looking the price
  // up afresh each time was most of what made startup stall the mouse.
  it('hands back the same frozen weights for the same model and mode', () => {
    const first = weightsFor('claude-opus-5-5', 'price')
    expect(weightsFor('claude-opus-5-5', 'price')).toBe(first)
    expect(Object.isFrozen(first)).toBe(true)
  })

  it('keeps modes and models apart', () => {
    expect(weightsFor('claude-opus-5-5', 'no-cache-read')).not.toBe(weightsFor('claude-opus-5-5', 'price'))
    expect(weightsFor('claude-opus-5-5', 'no-cache-read').cacheRead).toBe(0)
    expect(weightsFor('claude-fable-5-1', 'price').output).toBe(10)
    expect(weightsFor('claude-opus-5-5', 'price').output).toBe(5)
  })
})

import type { TokenCounts } from './types.js'

/**
 * How a raw token count becomes one "how much of my quota did that cost"
 * number.
 *
 * Weights track list price, because spend is the closest local proxy for
 * subscription quota burn: Anthropic exposes no quota state on disk, so this
 * is a reconstruction, not a reading.
 *
 * Two things the first version got wrong, both found by reading real records:
 *
 *  - It applied one price vector — Opus 4.1's — to every model. The ratios
 *    happen to match Opus 5, so an Opus-only history read correctly and the
 *    error stayed hidden. It surfaced the moment Fable 5.1 appeared: Fable's
 *    cache reads cost 0.025x input rather than 0.1x while everything else costs
 *    2x, so a model-blind weight undercounted Fable usage by about a quarter.
 *    Sonnet and Haiku went the other way, overcounted 2.5x and 5x.
 *
 *  - It priced every cache write at the 5-minute rate, 1.25x input. Claude
 *    Code writes 1-hour entries — every one of 20,000 recent records — and
 *    those cost 2x input. A 37.5% undercount on the whole category.
 *
 * Prices are normalised so Opus 5 input is 1.0. That is deliberate: Opus 5 is
 * nearly all real usage, and pinning it to the weight it always had means an
 * existing calibration, cultivation total and level thresholds stay valid
 * across the change. Only what was being mis-weighted moves.
 *
 * Effort level needs no term of its own. Higher effort produces more thinking,
 * and the API bills thinking as output — `output_tokens` already includes it
 * (the transcript's `output_tokens_details.thinking_tokens` is a subset, not
 * an addition). At `xhigh` on Fable 5.1 it is 47% of output; at `max` on Opus
 * 5 about 17%. Either way it is counted.
 */

/** List price in USD per million tokens. */
export interface ModelPrices {
  input: number
  cacheWrite5m: number
  cacheWrite1h: number
  cacheRead: number
  output: number
}

const P = (
  input: number,
  cacheWrite5m: number,
  cacheWrite1h: number,
  cacheRead: number,
  output: number,
): ModelPrices => Object.freeze({ input, cacheWrite5m, cacheWrite1h, cacheRead, output })

export const FABLE_5_1 = P(10, 12.5, 20, 0.25, 50)
export const OPUS_5 = P(5, 6.25, 10, 0.5, 25)
export const SONNET_5 = P(2, 2.5, 4, 0.2, 10)
export const HAIKU_4_5 = P(1, 1.25, 2, 0.1, 5)

const FABLE_5 = P(10, 12.5, 20, 1, 50)
const OPUS_4_LEGACY = P(15, 18.75, 30, 1.5, 75)
const SONNET_4 = P(3, 3.75, 6, 0.3, 15)
const HAIKU_3_5 = P(0.8, 1, 1.6, 0.08, 4)

/**
 * From platform.claude.com/docs/en/about-claude/pricing. Keyed by model-id
 * prefix so a dated id such as `claude-haiku-4-5-20251001` still matches.
 * Longest prefix wins, so `claude-opus-4-8` is never swallowed by the retired
 * `claude-opus-4`.
 */
const MODEL_PRICES: ReadonlyArray<readonly [prefix: string, prices: ModelPrices]> = [
  ['claude-fable-5-1', FABLE_5_1],
  ['claude-mythos-5-1', FABLE_5_1],
  ['claude-fable-5', FABLE_5],
  ['claude-mythos-5', FABLE_5],
  ['claude-opus-5', OPUS_5],
  ['claude-opus-4-8', OPUS_5],
  ['claude-opus-4-7', OPUS_5],
  ['claude-opus-4-6', OPUS_5],
  ['claude-opus-4-5', OPUS_5],
  ['claude-opus-4-1', OPUS_4_LEGACY],
  ['claude-opus-4', OPUS_4_LEGACY],
  ['claude-sonnet-5', SONNET_5],
  ['claude-sonnet-4-6', SONNET_4],
  ['claude-sonnet-4-5', SONNET_4],
  ['claude-sonnet-4', SONNET_4],
  ['claude-haiku-4-5', HAIKU_4_5],
  ['claude-haiku-3-5', HAIKU_3_5],
]

const BY_LONGEST_PREFIX = [...MODEL_PRICES].sort((a, b) => b[0].length - a[0].length)

/** Prices for a model id, falling back by family and then to Opus 5. */
export function pricesFor(model: string | undefined): ModelPrices {
  const m = (model ?? '').toLowerCase()
  for (const [prefix, prices] of BY_LONGEST_PREFIX) {
    if (m.startsWith(prefix)) return prices
  }
  // Unknown id: the family name is still the best signal there is, and Opus 5
  // is the safest guess for anything else — it is what almost all usage is.
  if (m.includes('fable') || m.includes('mythos')) return FABLE_5_1
  if (m.includes('haiku')) return HAIKU_4_5
  if (m.includes('sonnet')) return SONNET_5
  return OPUS_5
}

/** The unit everything is measured in: Opus 5 input, $5/MTok. */
export const BASE_PRICE = OPUS_5.input

export type WeightMode = 'price' | 'raw' | 'no-cache-read'

/** Per-token weights for one model under one mode, in base-price units. */
export interface Weights {
  input: number
  cacheWrite5m: number
  cacheWrite1h: number
  cacheRead: number
  output: number
}

/** Every token counts the same. Biggest numbers, weakest signal. */
const RAW: Readonly<Weights> = Object.freeze({
  input: 1,
  cacheWrite5m: 1,
  cacheWrite1h: 1,
  cacheRead: 1,
  output: 1,
})

/**
 * Weights already worked out, by mode and model id.
 *
 * Every retained record is re-weighed whenever the bars are drawn — tens of
 * thousands a second, and many times that while a backlog is read in. A fresh
 * price lookup each time was most of that work, on the main thread, for a
 * handful of distinct models. Bounded only against a pathological stream of
 * distinct ids.
 */
const WEIGHTS_CACHE = new Map<WeightMode, Map<string, Readonly<Weights>>>()
const WEIGHTS_CACHE_LIMIT = 256

export function weightsFor(model: string | undefined, mode: WeightMode = 'price'): Readonly<Weights> {
  if (mode === 'raw') return RAW
  // Two levels rather than one combined key: building a key string per record
  // allocated as much as the lookup it was meant to save.
  let byModel = WEIGHTS_CACHE.get(mode)
  if (!byModel) WEIGHTS_CACHE.set(mode, (byModel = new Map()))
  const cached = byModel.get(model ?? '')
  if (cached) return cached

  const p = pricesFor(model)
  const weights = Object.freeze({
    input: p.input / BASE_PRICE,
    cacheWrite5m: p.cacheWrite5m / BASE_PRICE,
    cacheWrite1h: p.cacheWrite1h / BASE_PRICE,
    // Dropping cache reads understates real quota use by well over half; it
    // exists for people who want to see only what they typed and got back.
    cacheRead: mode === 'no-cache-read' ? 0 : p.cacheRead / BASE_PRICE,
    output: p.output / BASE_PRICE,
  })
  if (byModel.size >= WEIGHTS_CACHE_LIMIT) byModel.clear()
  byModel.set(model ?? '', weights)
  return weights
}

/**
 * What `weighted` needs: the four counts, plus which model and how much of the
 * cache write had the 1-hour lifetime. Both extras are optional so a bare
 * `TokenCounts` still weighs as Opus 5 with 5-minute writes — exactly what the
 * first version computed, which is what keeps old figures comparable.
 */
export interface Weighable extends TokenCounts {
  model?: string
  cacheWrite1h?: number
}

/** Splits a cache-write total into its two lifetimes. A record claiming more
 *  1-hour tokens than it wrote at all is malformed; clamp rather than go
 *  negative on the 5-minute share. */
function cacheSplit(e: Weighable): { fiveMin: number; oneHour: number } {
  const oneHour = Math.max(0, Math.min(e.cacheWrite, e.cacheWrite1h ?? 0))
  return { fiveMin: e.cacheWrite - oneHour, oneHour }
}

export function weighted(e: Weighable, mode: WeightMode = 'price'): number {
  const w = weightsFor(e.model, mode)
  const { fiveMin, oneHour } = cacheSplit(e)
  return (
    e.input * w.input +
    fiveMin * w.cacheWrite5m +
    oneHour * w.cacheWrite1h +
    e.cacheRead * w.cacheRead +
    e.output * w.output
  )
}

/** Per-category weighted breakdown, for the expanded tooltip. Both cache-write
 *  lifetimes fold into `cacheWrite`, the category the panel shows. */
export function weightedBreakdown(e: Weighable, mode: WeightMode = 'price'): TokenCounts {
  const w = weightsFor(e.model, mode)
  const { fiveMin, oneHour } = cacheSplit(e)
  return {
    input: e.input * w.input,
    cacheWrite: fiveMin * w.cacheWrite5m + oneHour * w.cacheWrite1h,
    cacheRead: e.cacheRead * w.cacheRead,
    output: e.output * w.output,
  }
}

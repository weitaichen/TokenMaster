import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildBlocks, peakBlockWeighted, peakWeeklyWeighted } from '../src/core/blocks.js'
import { addCounts, rawTotal, ZERO_COUNTS, type TokenCounts, type UsageEvent } from '../src/core/types.js'
import { weighted } from '../src/core/weights.js'
import { ClaudeSource, claudeConfigDir } from '../src/sources/claude.js'
import { CodexSource } from '../src/sources/codex.js'

/**
 * Verification against this machine's actual Claude Code history.
 *
 * Skipped unless TT_REAL_DATA=1, since it depends on local state that other
 * machines will not have. Run with:
 *
 *   TT_REAL_DATA=1 npx vitest run tests/real-data.test.ts
 */
const enabled = process.env.TT_REAL_DATA === '1'

describe.skipIf(!enabled)('Claude backfill against real local history', () => {
  it('parses the full history and cross-checks it', async () => {
    const source = new ClaudeSource()
    const detection = await source.detect()
    expect(detection.status).toBe('ready')

    const events: UsageEvent[] = []
    const started = Date.now()
    for await (const e of source.backfill()) events.push(e)
    const elapsedMs = Date.now() - started

    expect(events.length).toBeGreaterThan(0)

    // Duplicate ids are expected across files (resume/fork replays the same
    // API call); the store dedups. Measure how much, to confirm it matters.
    const unique = new Map<string, UsageEvent>()
    for (const e of events) unique.set(e.id, e)
    const deduped = [...unique.values()]

    const total = deduped.reduce<TokenCounts>((acc, e) => addCounts(acc, e), { ...ZERO_COUNTS })
    const weightedTotal = weighted(total)
    const blocks = buildBlocks(deduped)

    const times = deduped.map((e) => e.ts).sort((a, b) => a - b)
    const iso = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ')

    console.log(`
─── Claude backfill ────────────────────────────────────────
  files scanned        ${Object.keys(source.getOffsets()).length}
  records parsed       ${events.length.toLocaleString()}
  after dedup          ${deduped.length.toLocaleString()}  (${(events.length - deduped.length).toLocaleString()} duplicates removed)
  elapsed              ${elapsedMs} ms
  date range           ${iso(times[0]!)} .. ${iso(times.at(-1)!)} UTC

─── Token totals ───────────────────────────────────────────
  input                ${total.input.toLocaleString().padStart(18)}
  cacheWrite           ${total.cacheWrite.toLocaleString().padStart(18)}
  cacheRead            ${total.cacheRead.toLocaleString().padStart(18)}
  output               ${total.output.toLocaleString().padStart(18)}
  raw sum              ${rawTotal(total).toLocaleString().padStart(18)}
  weighted             ${Math.round(weightedTotal).toLocaleString().padStart(18)}

─── Calibration inputs ─────────────────────────────────────
  5h blocks found      ${blocks.length.toLocaleString()}
  peak 5h weighted     ${Math.round(peakBlockWeighted(blocks)).toLocaleString()}
  peak weekly weighted ${Math.round(peakWeeklyWeighted(deduped)).toLocaleString()}
────────────────────────────────────────────────────────────`)

    // Sanity: every category non-negative, ordering as expected for real usage.
    expect(total.cacheRead).toBeGreaterThan(total.output)
    expect(blocks.length).toBeGreaterThan(0)
    expect(peakBlockWeighted(blocks)).toBeGreaterThan(0)
    expect(peakWeeklyWeighted(deduped)).toBeGreaterThanOrEqual(peakBlockWeighted(blocks))
  }, 300_000)

  it('confirms stats-cache.json is unusable as a live source', async () => {
    // Documents WHY the transcripts are parsed rather than reading the number
    // Claude Code already computed. Two independent problems:
    //
    //   1. It is a snapshot refreshed on its own schedule, so it lags reality.
    //   2. It accumulates across transcripts that have since been pruned, so
    //      its lifetime totals cover days with no session files left on disk.
    //
    // Together those make it impossible to reconcile against, in either
    // direction — which is exactly why it cannot drive a live gauge.
    const cache = JSON.parse(await readFile(join(claudeConfigDir(), 'stats-cache.json'), 'utf8'))
    const cacheComputedAt = Date.parse(`${cache.lastComputedDate}T00:00:00Z`)

    const source = new ClaudeSource()
    const unique = new Map<string, UsageEvent>()
    for await (const e of source.backfill()) unique.set(e.id, e)

    const newestEvent = Math.max(...[...unique.values()].map((e) => e.ts))
    const stalenessDays = (newestEvent - cacheComputedAt) / (24 * 60 * 60 * 1000)

    const cachedDays: string[] = cache.dailyModelTokens.map((d: { date: string }) => d.date)
    const daysWeHave = new Set(
      [...unique.values()].map((e) => {
        const d = new Date(e.ts)
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      }),
    )
    const orphanedDays = cachedDays.filter((d) => !daysWeHave.has(d))

    console.log(`
─── Why stats-cache.json is not the source of truth ────────
  cache lastComputedDate   ${cache.lastComputedDate}
  newest local event       ${new Date(newestEvent).toISOString().slice(0, 10)}
  cache is behind by       ${stalenessDays.toFixed(1)} days
  days in cache            ${cachedDays.length}
  ...with no transcript    ${orphanedDays.length}  ${orphanedDays.slice(0, 4).join(', ')}${orphanedDays.length > 4 ? ' …' : ''}
────────────────────────────────────────────────────────────`)

    expect(stalenessDays).toBeGreaterThan(1)
    expect(orphanedDays.length).toBeGreaterThan(0)
  }, 300_000)

  it('parses real Codex rollout files', async () => {
    const source = new CodexSource()
    const detection = await source.detect()

    const events: UsageEvent[] = []
    for await (const e of source.backfill()) events.push(e)

    const total = events.reduce<TokenCounts>((acc, e) => addCounts(acc, e), { ...ZERO_COUNTS })

    console.log(`
─── Codex backfill ─────────────────────────────────────────
  detect               ${detection.status} — ${detection.detail}
  root                 ${detection.root}
  files scanned        ${Object.keys(source.getOffsets()).length}
  events parsed        ${events.length}
  input                ${total.input.toLocaleString()}
  cacheWrite           ${total.cacheWrite.toLocaleString()}
  cacheRead            ${total.cacheRead.toLocaleString()}
  output               ${total.output.toLocaleString()}
  weighted             ${Math.round(weighted(total)).toLocaleString()}
  first ts             ${events[0] ? new Date(events[0].ts).toISOString() : '—'}
  last ts              ${events.at(-1) ? new Date(events.at(-1)!.ts).toISOString() : '—'}
  models               ${[...new Set(events.map((e) => e.model))].join(', ') || '—'}
────────────────────────────────────────────────────────────`)

    const limits = source.latestRateLimits()
    console.log(`
─── Codex's own reported quota ─────────────────────────────
  plan                 ${limits?.planType ?? '—'}
  primary              ${limits?.primary ? `${limits.primary.usedPercent}% used · ${limits.primary.windowMinutes} min window · resets ${new Date(limits.primary.resetsAt).toLocaleString()}` : '—'}
  secondary            ${limits?.secondary ? `${limits.secondary.usedPercent}% used · ${limits.secondary.windowMinutes} min window` : '—'}
────────────────────────────────────────────────────────────`)

    expect(detection.status).toBe('ready')
    expect(events.length).toBeGreaterThan(0)
    // Codex publishes real quota state; nothing here needs to be estimated.
    expect(limits?.primary).not.toBeUndefined()
  }, 120_000)

  it('recovers the real Codex quota on a restart with nothing new to parse', async () => {
    // Reproduces the reported fault: after relaunching, Codex still showed a
    // "Current Session Limit" bar because the quota had never been re-read.
    const { CodexSource: Source } = await import('../src/sources/codex.js')

    const primed = new Source()
    for await (const _ of primed.backfill()) {
      /* establishes end-of-file offsets */
    }

    const restarted = new Source({ offsets: primed.getOffsets() })
    expect(restarted.latestRateLimits()).toBeNull()

    const watcher = await restarted.watch(() => {})
    try {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && restarted.latestRateLimits() === null) {
        await new Promise((r) => setTimeout(r, 50))
      }

      const limits = restarted.latestRateLimits()
      console.log(`
─── Quota recovered without parsing anything new ───────────
  plan                 ${limits?.planType ?? '—'}
  weekly bucket        ${limits?.primary ? `${limits.primary.usedPercent}% used, resets ${new Date(limits.primary.resetsAt).toLocaleString()}` : '—'}
  session bucket       ${limits?.secondary ? `${limits.secondary.usedPercent}% used` : 'none — session bar must stay hidden'}
────────────────────────────────────────────────────────────`)

      expect(limits).not.toBeNull()
      expect(limits!.primary).not.toBeNull()
      expect(limits!.secondary).toBeNull()
    } finally {
      await watcher.close()
    }
  }, 60_000)

  it('depends on dedup — without it totals are badly inflated', async () => {
    // Resume and fork replay earlier turns into new transcript files. On this
    // machine that duplicates the majority of records, so dropping dedup would
    // roughly double every number the pet displays.
    const source = new ClaudeSource()
    const all: UsageEvent[] = []
    for await (const e of source.backfill()) all.push(e)

    const unique = new Map(all.map((e) => [e.id, e]))
    const naive = all.reduce((sum, e) => sum + weighted(e), 0)
    const deduped = [...unique.values()].reduce((sum, e) => sum + weighted(e), 0)

    console.log(
      `\n  dedup impact: ${all.length.toLocaleString()} records -> ${unique.size.toLocaleString()} unique` +
        ` (weighted ${Math.round(naive).toLocaleString()} -> ${Math.round(deduped).toLocaleString()},` +
        ` ${((1 - deduped / naive) * 100).toFixed(1)}% removed)\n`,
    )

    expect(unique.size).toBeLessThan(all.length)
    expect(deduped).toBeLessThan(naive)
  }, 300_000)
})

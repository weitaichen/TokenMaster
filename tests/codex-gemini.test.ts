import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { UsageEvent } from '../src/core/types.js'
import { CodexSource } from '../src/sources/codex.js'
import { GeminiSource } from '../src/sources/gemini.js'

/**
 * These two providers had no data on the development machine ??Codex CLI was
 * installed but had never produced a session, and Gemini CLI was not installed
 * at all. The fixtures below therefore encode the documented record shapes
 * rather than captured output, and the readers are written to tolerate
 * variation. Treat both as unverified against a live CLI.
 */

const TS = '2026-08-05T09:00:00.000Z'

function tokenCount(total: { input: number; cached: number; output: number }, last?: { input: number; cached: number; output: number }) {
  return JSON.stringify({
    timestamp: TS,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        model: 'gpt-5.6-codex',
        total_token_usage: {
          input_tokens: total.input,
          cached_input_tokens: total.cached,
          output_tokens: total.output,
        },
        ...(last
          ? {
              last_token_usage: {
                input_tokens: last.input,
                cached_input_tokens: last.cached,
                output_tokens: last.output,
              },
            }
          : {}),
      },
    },
  })
}

describe('CodexSource', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-codex-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const source = () => new CodexSource({ home: dir, debounceMs: 10 })

  async function seed(lines: string[]): Promise<string> {
    const day = join(dir, 'sessions', '2026', '08', '05')
    await mkdir(day, { recursive: true })
    const file = join(day, 'rollout-2026-08-05T09-00-00-abc123.jsonl')
    await writeFile(file, lines.join('\n') + '\n', 'utf8')
    return file
  }

  async function collect(src: CodexSource): Promise<UsageEvent[]> {
    const out: UsageEvent[] = []
    for await (const e of src.backfill()) out.push(e)
    return out
  }

  it('differences consecutive cumulative totals into per-turn usage', async () => {
    await seed([
      tokenCount({ input: 1000, cached: 800, output: 100 }),
      tokenCount({ input: 2500, cached: 2000, output: 350 }),
    ])

    const events = await collect(source())
    expect(events).toHaveLength(2)

    // First turn: 1000 prompt of which 800 cached -> 200 fresh input.
    expect(events[0]).toMatchObject({ input: 200, cacheRead: 800, output: 100, cacheWrite: 0 })
    // Second turn is the delta, not the running total.
    expect(events[1]).toMatchObject({ input: 300, cacheRead: 1200, output: 250 })
  })

  it('prefers the per-turn figure when the record carries one', async () => {
    await seed([
      tokenCount({ input: 5000, cached: 4000, output: 900 }, { input: 400, cached: 300, output: 60 }),
    ])

    const events = await collect(source())
    // Uses last_token_usage, so no differencing against a zero baseline.
    expect(events[0]).toMatchObject({ input: 100, cacheRead: 300, output: 60 })
  })

  it('ignores records that are not token_count events', async () => {
    await seed([
      JSON.stringify({ timestamp: TS, type: 'event_msg', payload: { type: 'agent_message', text: 'hi' } }),
      JSON.stringify({ timestamp: TS, type: 'response_item', payload: { type: 'message' } }),
      tokenCount({ input: 100, cached: 0, output: 10 }),
    ])

    expect(await collect(source())).toHaveLength(1)
  })

  it('drops a turn that consumed nothing', async () => {
    await seed([
      tokenCount({ input: 1000, cached: 0, output: 100 }),
      tokenCount({ input: 1000, cached: 0, output: 100 }), // unchanged totals
    ])

    expect(await collect(source())).toHaveLength(1)
  })

  it('does not emit negative usage when totals go backwards', async () => {
    await seed([
      tokenCount({ input: 5000, cached: 0, output: 900 }),
      tokenCount({ input: 100, cached: 0, output: 10 }), // a new session reused the file
    ])

    const events = await collect(source())
    expect(events).toHaveLength(1)
    expect(events.every((e) => e.input >= 0 && e.output >= 0 && e.cacheRead >= 0)).toBe(true)
  })

  it('only reads rollout-*.jsonl files', async () => {
    const day = join(dir, 'sessions', '2026', '08', '05')
    await mkdir(day, { recursive: true })
    await writeFile(join(day, 'history.jsonl'), tokenCount({ input: 9, cached: 0, output: 9 }) + '\n', 'utf8')

    expect(await collect(source())).toHaveLength(0)
  })

  it('picks up appends to an existing rollout while watching', async () => {
    // Mirrors the real layout: sessions/YYYY/MM/DD/rollout-*.jsonl, already
    // present when watching starts, then appended to.
    const file = await seed([tokenCount({ input: 1000, cached: 800, output: 100 })])

    const src = source()
    for await (const _ of src.backfill()) {
      /* consume what exists */
    }

    const seen: UsageEvent[] = []
    const watcher = await src.watch((batch) => seen.push(...batch))
    try {
      await appendFile(file, tokenCount({ input: 2500, cached: 2000, output: 350 }) + '\n', 'utf8')
      await waitFor(() => seen.length > 0, 5000)

      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ provider: 'codex', input: 300, cacheRead: 1200, output: 250 })
    } finally {
      await watcher.close()
    }
  })

  it('picks up a rollout file created after watching began', async () => {
    // The common case: the app is already running when a Codex session starts.
    await mkdir(join(dir, 'sessions', '2026', '08', '05'), { recursive: true })

    const src = source()
    const seen: UsageEvent[] = []
    const watcher = await src.watch((batch) => seen.push(...batch))
    try {
      const file = join(dir, 'sessions', '2026', '08', '05', 'rollout-2026-08-05T18-00-00-new.jsonl')
      await writeFile(file, tokenCount({ input: 500, cached: 100, output: 50 }) + '\n', 'utf8')
      await waitFor(() => seen.length > 0, 5000)

      expect(seen[0]).toMatchObject({ provider: 'codex', input: 400, cacheRead: 100, output: 50 })
    } finally {
      await watcher.close()
    }
  })

  it('picks up a session started in a day directory that did not exist yet', async () => {
    // Midnight rollover, or the very first Codex session ever: the dated
    // directories are created after the watcher is already running.
    await mkdir(join(dir, 'sessions'), { recursive: true })

    const src = source()
    const seen: UsageEvent[] = []
    const watcher = await src.watch((batch) => seen.push(...batch))
    try {
      const day = join(dir, 'sessions', '2026', '08', '06')
      await mkdir(day, { recursive: true })
      await writeFile(
        join(day, 'rollout-2026-08-06T09-00-00-fresh.jsonl'),
        tokenCount({ input: 700, cached: 200, output: 70 }) + '\n',
        'utf8',
      )
      await waitFor(() => seen.length > 0, 5000)

      expect(seen[0]).toMatchObject({ provider: 'codex', input: 500, cacheRead: 200, output: 70 })
    } finally {
      await watcher.close()
    }
  })

  it('recovers appends whose file-system event never arrived', async () => {
    // The failure seen in the wild: Windows dropped the change notification for
    // the last write of a burst, and Codex then went idle, so nothing ever
    // triggered a catch-up read. The periodic reconcile sweep must find it
    // without any event at all.
    const file = await seed([tokenCount({ input: 1000, cached: 800, output: 100 })])

    const src = source()
    for await (const _ of src.backfill()) {
      /* consume what exists */
    }

    const seen: UsageEvent[] = []
    const watcher = await src.watch((batch) => seen.push(...batch))
    try {
      // Append with the watcher torn down, so no change event can ever fire for
      // it. Real records carry last_token_usage, which needs no baseline.
      await watcher.close()
      await appendFile(
        file,
        tokenCount(
          { input: 4000, cached: 3000, output: 500 },
          { input: 900, cached: 700, output: 120 },
        ) + '\n',
        'utf8',
      )

      // A fresh watcher with the same stale offsets: only the sweep can find it.
      const resumed = new CodexSource({ home: dir, offsets: src.getOffsets(), debounceMs: 10 })
      const recovered: UsageEvent[] = []
      const watcher2 = await resumed.watch((batch) => recovered.push(...batch))
      try {
        await waitFor(() => recovered.length > 0, 8000)
        expect(recovered[0]).toMatchObject({ provider: 'codex', input: 200, cacheRead: 700, output: 120 })
      } finally {
        await watcher2.close()
      }
    } finally {
      await watcher.close().catch(() => undefined)
    }
  }, 20_000)

  it('does not charge a whole session to one turn when resuming mid-file', async () => {
    // Without a baseline, the next cumulative total looks like an enormous
    // single turn. Resuming must establish the baseline instead.
    const file = await seed([
      tokenCount({ input: 1000, cached: 0, output: 100 }),
      tokenCount({ input: 500_000, cached: 400_000, output: 9_000 }),
    ])
    const { size } = await stat(file)

    // Pretend the previous run stopped after the first record.
    const resumed = new CodexSource({ home: dir, offsets: { [file]: 60 }, debounceMs: 10 })
    const seen: UsageEvent[] = []
    const watcher = await resumed.watch((batch) => seen.push(...batch))
    try {
      await appendFile(file, tokenCount({ input: 520_000, cached: 415_000, output: 9_400 }) + '\n', 'utf8')
      await waitFor(() => seen.length > 0, 8000)

      // The 500k total established the baseline; only the 20k delta is charged.
      expect(seen[0]!.input + seen[0]!.cacheRead).toBeLessThan(50_000)
      expect(seen[0]).toMatchObject({ cacheRead: 15_000, output: 400 })
      expect(size).toBeGreaterThan(60)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('captures the quota Codex reports for itself', async () => {
    // Codex writes rate_limits alongside every token_count — the real used
    // percentage, window length and reset instant. Claude Code writes nothing
    // equivalent, so where this exists it replaces all estimation.
    await seed([
      JSON.stringify({
        timestamp: TS,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 },
          },
          rate_limits: {
            primary: { used_percent: 4.0, window_minutes: 10080, resets_at: 1786324845 },
            secondary: { used_percent: 21.5, window_minutes: 300, resets_at: 1785930000 },
            plan_type: 'pro',
          },
        },
      }),
    ])

    const src = source()
    for await (const _ of src.backfill()) {
      /* consume */
    }

    const limits = src.latestRateLimits()
    expect(limits).not.toBeNull()
    expect(limits!.planType).toBe('pro')
    // resets_at is epoch seconds on the wire, milliseconds everywhere here.
    expect(limits!.primary).toMatchObject({ usedPercent: 4, windowMinutes: 10080, resetsAt: 1786324845000 })
    expect(limits!.secondary).toMatchObject({ usedPercent: 21.5, windowMinutes: 300 })
  })

  it('recovers the reported quota after a restart, with nothing new to parse', async () => {
    // The quota rides along on token_count records, so it is only learned by
    // parsing. On restart the offsets sit at end-of-file and nothing is parsed
    // until Codex writes again — which left the panel showing an estimated
    // session bar for a plan that has no session limit.
    const file = await seed([
      JSON.stringify({
        timestamp: TS,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } },
          rate_limits: {
            primary: { used_percent: 4, window_minutes: 10080, resets_at: 1786324845 },
            secondary: null,
            plan_type: 'pro',
          },
        },
      }),
    ])
    const { size } = await stat(file)

    // A fresh source resuming at end-of-file: watching alone parses nothing.
    const resumed = new CodexSource({ home: dir, offsets: { [file]: size }, debounceMs: 10 })
    expect(resumed.latestRateLimits()).toBeNull()

    const watcher = await resumed.watch(() => {})
    try {
      await waitFor(() => resumed.latestRateLimits() !== null, 5000)
      const limits = resumed.latestRateLimits()!
      expect(limits.planType).toBe('pro')
      expect(limits.primary).toMatchObject({ usedPercent: 4, windowMinutes: 10080 })
      // No session bucket — the panel must not draw an estimated one.
      expect(limits.secondary).toBeNull()
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('reads cache_write_input_tokens rather than assuming zero', async () => {
    await seed([
      JSON.stringify({
        timestamp: TS,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 5000,
              cached_input_tokens: 3000,
              cache_write_input_tokens: 800,
              output_tokens: 400,
            },
          },
        },
      }),
    ])

    const events = await collect(source())
    expect(events[0]).toMatchObject({ input: 2000, cacheRead: 3000, cacheWrite: 800, output: 400 })
  })

  it('honours a configured sweep interval', async () => {
    // The sweep is the safety net for file-system events that never arrive, so
    // its cadence has to be settable: too slow and a finished session lingers,
    // too fast and every transcript gets stat-ed constantly.
    const file = await seed([tokenCount({ input: 1000, cached: 0, output: 100 })])
    const { size } = await stat(file)

    const src = new CodexSource({
      home: dir,
      offsets: { [file]: size },
      debounceMs: 10,
      reconcileIntervalMs: 300,
    })

    const seen: UsageEvent[] = []
    const watcher = await src.watch((batch) => seen.push(...batch))
    try {
      // Appended with the watcher blind to it, so only the sweep can find it.
      await watcher.close()
      await appendFile(
        file,
        tokenCount({ input: 4000, cached: 0, output: 500 }, { input: 900, cached: 0, output: 120 }) + '\n',
        'utf8',
      )

      const fast = new CodexSource({ home: dir, offsets: src.getOffsets(), debounceMs: 10, reconcileIntervalMs: 300 })
      const recovered: UsageEvent[] = []
      const watcher2 = await fast.watch((batch) => recovered.push(...batch))
      try {
        const started = Date.now()
        await waitFor(() => recovered.length > 0, 5000)
        // Found by the sweep, well inside the default 5-second cadence.
        expect(Date.now() - started).toBeLessThan(3000)
      } finally {
        await watcher2.close()
      }
    } finally {
      await watcher.close().catch(() => undefined)
    }
  }, 20_000)

  it('reports not-installed when ~/.codex is absent', async () => {
    const src = new CodexSource({ home: join(dir, 'nope') })
    expect((await src.detect()).status).toBe('not-installed')
  })

  it('reports no-data when Codex exists but has never run a session', async () => {
    // Matches this machine's actual state: installed, zero sessions.
    await writeFile(join(dir, 'config.toml'), '', 'utf8')
    const d = await source().detect()
    expect(d.status).toBe('no-data')
    expect(d.detail).toContain('has not recorded any sessions')
  })
})

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('timed out waiting for condition')
}

describe('GeminiSource', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-gemini-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const source = () => new GeminiSource({ home: dir, debounceMs: 10 })

  async function seed(lines: string[], name = 'session.jsonl'): Promise<void> {
    const chats = join(dir, 'tmp', 'a1b2c3', 'chats')
    await mkdir(chats, { recursive: true })
    await writeFile(join(chats, name), lines.join('\n') + '\n', 'utf8')
  }

  async function collect(): Promise<UsageEvent[]> {
    const out: UsageEvent[] = []
    for await (const e of source().backfill()) out.push(e)
    return out
  }

  it('splits usageMetadata into the shared categories', async () => {
    await seed([
      JSON.stringify({
        timestamp: TS,
        model: 'gemini-3-pro',
        usageMetadata: {
          promptTokenCount: 1000,
          cachedContentTokenCount: 600,
          candidatesTokenCount: 200,
          thoughtsTokenCount: 50,
        },
      }),
    ])

    const events = await collect()
    expect(events).toHaveLength(1)
    // Prompt minus the cached portion; thinking tokens fold into output.
    expect(events[0]).toMatchObject({
      provider: 'gemini',
      input: 400,
      cacheRead: 600,
      output: 250,
      cacheWrite: 0,
      model: 'gemini-3-pro',
    })
  })

  it('accepts the usage block at alternative depths', async () => {
    await seed([
      JSON.stringify({ timestamp: TS, tokens: { promptTokenCount: 10, candidatesTokenCount: 5 } }),
      JSON.stringify({ timestamp: TS, metadata: { usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 7 } } }),
    ])

    const events = await collect()
    expect(events).toHaveLength(2)
    expect(events.map((e) => e.output)).toEqual([5, 7])
  })

  it('skips records with no usage block', async () => {
    await seed([
      JSON.stringify({ role: 'user', parts: [{ text: 'hello' }] }),
      JSON.stringify({ timestamp: TS, usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 } }),
    ])

    expect(await collect()).toHaveLength(1)
  })

  it('ignores telemetry logs living outside chats/', async () => {
    const otel = join(dir, 'tmp', 'a1b2c3', 'otel')
    await mkdir(otel, { recursive: true })
    await writeFile(
      join(otel, 'collector.jsonl'),
      JSON.stringify({ usageMetadata: { promptTokenCount: 999, candidatesTokenCount: 999 } }) + '\n',
      'utf8',
    )

    expect(await collect()).toHaveLength(0)
  })

  it('gives records without an id a stable per-turn key', async () => {
    await seed([
      JSON.stringify({ timestamp: TS, usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }),
      JSON.stringify({ timestamp: TS, usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }),
    ])

    const events = await collect()
    // Identical payloads must not collapse into one via dedup.
    expect(events).toHaveLength(2)
    expect(events[0]!.id).not.toBe(events[1]!.id)
  })

  it('reports not-installed when ~/.gemini is absent', async () => {
    // The development machine's actual state.
    const src = new GeminiSource({ home: join(dir, 'nope') })
    expect((await src.detect()).status).toBe('not-installed')
  })
})


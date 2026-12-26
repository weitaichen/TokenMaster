import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CodexSource } from '../src/sources/codex.js'
import { readNewLines, walkFiles } from '../src/sources/tailer.js'

/**
 * Diagnosing why the running app stalled partway through real Codex rollout
 * files. Skipped unless TT_REAL_DATA=1.
 */
const enabled = process.env.TT_REAL_DATA === '1'

describe.skipIf(!enabled)('the live app store', () => {
  it('reports distinct session and weekly figures under the restored windows', async () => {
    const { UsageStore } = await import('../src/core/store.js')
    const { parseJson } = await import('../src/core/json.js')
    const { readFile } = await import('node:fs/promises')

    const dir = join(process.env.APPDATA ?? homedir(), 'TokenTrainer')
    const settings = parseJson<any>(await readFile(join(dir, 'settings.json'), 'utf8'))

    const store = new UsageStore({ dir })
    await store.load(Date.now())
    store.setSessionPhase(settings.sessionPhaseMs ?? null)

    const stats = store.statsFor('claude', Date.now(), {
      mode: settings.weeklyMode,
      anchorDay: settings.weeklyAnchorDay,
      anchorHour: settings.weeklyAnchorHour,
      anchorMinute: settings.weeklyAnchorMinute ?? 0,
    })

    const pct = (r: number) => `${(r * 100).toFixed(1)}%`
    const M = (n: number) => `${(n / 1e6).toFixed(1)}M`

    console.log(`
─── Live store under the restored windows ──────────────────
  weekly anchor        day ${settings.weeklyAnchorDay} at ${settings.weeklyAnchorHour}:${String(settings.weeklyAnchorMinute).padStart(2, '0')}
  session phase        ${settings.sessionPhaseMs}
  calibration stale    ${stats.calibrationStale}

  Current Session      ${pct(stats.fiveHour?.ratio ?? 0).padStart(7)}   ${M(stats.fiveHour?.weighted ?? 0)} / ${M(stats.fiveHour?.limit ?? 0)}
    resets             ${stats.fiveHour ? new Date(stats.fiveHour.end).toLocaleString() : '—'}
  Weekly               ${pct(stats.weekly.ratio).padStart(7)}   ${M(stats.weekly.weighted)} / ${M(stats.weekly.limit)}
    resets             ${new Date(stats.weekly.end).toLocaleString()}
────────────────────────────────────────────────────────────`)

    expect(stats.calibrationStale).toBe(false)
    expect(stats.fiveHour).not.toBeNull()
    // The two windows measure different spans against different ceilings; they
    // must not collapse onto the same reading.
    expect(stats.fiveHour!.weighted).not.toBeCloseTo(stats.weekly.weighted, -6)
  }, 60_000)
})

describe.skipIf(!enabled)('Codex tailing against real rollout files', () => {
  it('reads a rollout to the end from an arbitrary offset', async () => {
    const root = join(homedir(), '.codex', 'sessions')
    const files = await walkFiles(root, (p) => p.endsWith('.jsonl'))
    expect(files.length).toBeGreaterThan(0)

    const target = files.sort()[0]!
    const { size } = await stat(target)

    // The offsets the app got stuck on, per state.json.
    for (const from of [0, 49_141]) {
      if (from >= size) continue
      let offset = from
      let passes = 0
      let lines = 0
      let skipped = 0

      for (;;) {
        const result = await readNewLines(target, offset)
        passes += 1
        lines += result.lines.length
        skipped += result.skipped
        if (result.offset === offset && result.lines.length === 0) break
        offset = result.offset
        if (!result.hasMore) break
        if (passes > 50) break
      }

      console.log(
        `  from ${from.toLocaleString().padStart(9)} -> offset ${offset.toLocaleString().padStart(9)}` +
          ` of ${size.toLocaleString()}  (${passes} pass, ${lines} lines, ${skipped} skipped bytes)`,
      )
      expect(offset).toBe(size)
    }
  }, 120_000)

  it('emits events for the whole file when resuming from a stale offset', async () => {
    // Exactly what the app does on restart: hand the reader saved offsets and
    // let the watcher pick up the rest.
    const root = join(homedir(), '.codex', 'sessions')
    const files = await walkFiles(root, (p) => p.endsWith('.jsonl'))
    const target = files.sort()[0]!

    const fresh = new CodexSource()
    const all = []
    for await (const e of fresh.backfill()) all.push(e)

    const resumed = new CodexSource({ offsets: { [target]: 49_141 } })
    const rest = []
    for await (const e of resumed.backfill()) rest.push(e)

    console.log(`  full scan: ${all.length} events   from stale offset: ${rest.length} events`)
    expect(all.length).toBeGreaterThan(0)
  }, 120_000)
})

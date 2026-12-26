import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FETCH_COOLDOWN_MS, anchorFrom, cooldownRemaining, fetchUsage, parseUsage } from '../src/main/usage-api.js'

/**
 * The real response, captured from the endpoint on a Max (20x) account. Keeping
 * the actual shape — including the keys this app ignores and the ones that came
 * back null — means a change in the response is caught here rather than in the
 * panel.
 */
const REAL = {
  five_hour: { utilization: 7, resets_at: '2026-09-11T05:00:00.723399+00:00', limit_dollars: null },
  seven_day: { utilization: 19, resets_at: '2026-09-17T03:00:00.723423+00:00', limit_dollars: null },
  seven_day_opus: null,
  seven_day_sonnet: null,
  nimbus_quill: { utilization: 0, resets_at: null },
  extra_usage: { is_enabled: false, monthly_limit: null },
  limits: [
    { kind: 'session', group: 'session', percent: 7, severity: 'normal', resets_at: '2026-09-11T05:00:00.723399+00:00', scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: 19, severity: 'normal', resets_at: '2026-09-17T03:00:00.723423+00:00', scope: null },
    { kind: 'weekly_scoped', group: 'weekly', percent: 20, severity: 'normal', resets_at: '2026-09-17T02:59:59.723669+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
  ],
  seven_day_breakdown: {
    as_of: '2026-09-11T01:11:09.352273+00:00',
    rows: [
      { key: 'claude_code', display_name: 'Claude Code', percent: 91 },
      { key: 'chat', display_name: 'Chats', percent: 0 },
      { key: 'cowork', display_name: 'Cowork', percent: 9 },
      { key: 'other', display_name: 'Other', percent: 0 },
    ],
  },
}

describe('parseUsage', () => {
  it('reads both windows with their exact reset instants', () => {
    const u = parseUsage(REAL)
    expect(u.session).toEqual({ percent: 7, resetsAt: Date.parse('2026-09-11T05:00:00.723399+00:00') })
    expect(u.weekly).toEqual({ percent: 19, resetsAt: Date.parse('2026-09-17T03:00:00.723423+00:00') })
  })

  it('picks up the model-scoped weekly sub-limit', () => {
    const scoped = parseUsage(REAL).scoped
    expect(scoped).toHaveLength(1)
    expect(scoped[0]!.label).toBe('Fable')
    expect(scoped[0]!.percent).toBe(20)
  })

  it('reports where the week went, which is the gap no estimate can close', () => {
    const surfaces = parseUsage(REAL).surfaces
    expect(surfaces.map((s) => s.key)).toEqual(['claude_code', 'chat', 'cowork', 'other'])
    expect(surfaces.find((s) => s.key === 'cowork')!.percent).toBe(9)
  })

  it('prefers limits[] over the top-level keys when they disagree', () => {
    // limits[] is the newer shape and the only one carrying scoped sub-limits,
    // so it wins rather than being a fallback.
    const skewed = { ...REAL, five_hour: { utilization: 99, resets_at: REAL.five_hour.resets_at } }
    expect(parseUsage(skewed).session!.percent).toBe(7)
  })

  it('falls back to the top-level keys when limits[] is absent', () => {
    const { limits, ...rest } = REAL
    const u = parseUsage(rest)
    expect(u.session!.percent).toBe(7)
    expect(u.weekly!.percent).toBe(19)
    expect(u.scoped).toEqual([])
  })

  it('survives an empty or unfamiliar response rather than throwing', () => {
    const empty = parseUsage({})
    expect(empty.session).toBeNull()
    expect(empty.weekly).toBeNull()
    expect(empty.scoped).toEqual([])
    expect(empty.surfaces).toEqual([])
    expect(() => parseUsage({ limits: 'not an array', seven_day_breakdown: 7 })).not.toThrow()
  })

  it('treats a missing reset instant as unknown rather than as epoch zero', () => {
    const noReset = { limits: [{ kind: 'session', percent: 5, scope: null }] }
    expect(parseUsage(noReset).session).toEqual({ percent: 5, resetsAt: null })
  })

  it('keeps a genuine zero percentage instead of dropping the window', () => {
    // 0% is real information — it means the window has not been touched yet.
    const zero = { limits: [{ kind: 'weekly_all', percent: 0, resets_at: '2026-09-17T03:00:00Z', scope: null }] }
    expect(parseUsage(zero).weekly!.percent).toBe(0)
  })
})

describe('fetchUsage with an expired login', () => {
  // Each test sends at most one request, an hour apart, so the shared
  // three-minute cooldown never interferes between them.
  const HOUR = 3_600_000
  const BASE = Date.UTC(2026, 9, 14, 6, 0, 0)
  let dir: string
  let clock = BASE

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-usage-'))
    clock += HOUR
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function writeLogin(accessToken: string, expiresAt: number): Promise<void> {
    await writeFile(join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } }))
  }

  /** Records the bearer token each request carried. */
  function recordingFetch(seen: string[]): typeof fetch {
    return (async (_url: unknown, init?: RequestInit) => {
      seen.push(String((init?.headers as Record<string, string>).Authorization))
      return new Response(JSON.stringify(REAL), { status: 200 })
    }) as typeof fetch
  }

  it('lets the CLI renew the login, then uses the renewed token', async () => {
    // Claude Code in the desktop app never rewrites the file, so an expired
    // token there is the normal case, not an edge case.
    await writeLogin('stale', clock - HOUR)
    const seen: string[] = []

    const result = await fetchUsage(dir, clock, {
      refreshLogin: async () => {
        await writeLogin('fresh', clock + 8 * HOUR)
        return 'done'
      },
      fetch: recordingFetch(seen),
    })

    expect(result.ok).toBe(true)
    expect(seen).toEqual(['Bearer fresh'])
  })

  it('does not run the CLI while the token is still valid', async () => {
    await writeLogin('valid', clock + HOUR)
    let refreshes = 0
    const seen: string[] = []

    await fetchUsage(dir, clock, {
      refreshLogin: async () => {
        refreshes += 1
        return 'done'
      },
      fetch: recordingFetch(seen),
    })

    expect(refreshes).toBe(0)
    expect(seen).toEqual(['Bearer valid'])
  })

  it('says what to run when the CLI cannot be found', async () => {
    await writeLogin('stale', clock - HOUR)
    const seen: string[] = []

    const result = await fetchUsage(dir, clock, {
      refreshLogin: async () => 'not-found',
      fetch: recordingFetch(seen),
    })

    expect(result).toMatchObject({ ok: false, reason: 'expired' })
    // Running Claude Code interactively is what reliably renews; `auth status`
    // exits before its own refresh completes.
    expect(!result.ok && result.detail).toContain('執行一次 claude')
    expect(!result.ok && result.detail).not.toContain('auth status')
    expect(seen).toEqual([])
  })

  it('starts the cooldown when the request goes out, not when the button was pressed', async () => {
    // Renewal can take up to half a minute. Dating the request back to the
    // press would let the next one through early and risk a 429 lockout.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(clock)
    try {
      await writeLogin('stale', clock - HOUR)
      await fetchUsage(dir, clock, {
        refreshLogin: async () => {
          await writeLogin('fresh', clock + 8 * HOUR)
          vi.setSystemTime(clock + 25_000)
          return 'done'
        },
        fetch: recordingFetch([]),
      })

      expect(cooldownRemaining(clock + FETCH_COOLDOWN_MS)).toBe(25_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives the CLI a check that turns true once the renewed login is on disk', async () => {
    // The CLI is stopped the moment the file shows a renewed token, so the
    // check must read the file itself, not trust the process exiting.
    await writeLogin('stale', clock - HOUR)
    const checks: boolean[] = []

    await fetchUsage(dir, clock, {
      refreshLogin: async (isFresh) => {
        checks.push(await isFresh())
        await writeLogin('fresh', clock + 8 * HOUR)
        checks.push(await isFresh())
        return 'done'
      },
      fetch: recordingFetch([]),
    })

    expect(checks).toEqual([false, true])
  })

  it('suggests opening Claude Code when renewal timed out', async () => {
    await writeLogin('stale', clock - HOUR)
    const result = await fetchUsage(dir, clock, { refreshLogin: async () => 'timeout', fetch: recordingFetch([]) })
    expect(!result.ok && result.detail).toContain('執行一次 claude')
  })

  it('points at signing in again when the CLI ended without renewing', async () => {
    // The refresh token itself can be dead; only a fresh sign-in fixes that.
    await writeLogin('stale', clock - HOUR)
    const seen: string[] = []

    const result = await fetchUsage(dir, clock, {
      refreshLogin: async () => 'exited',
      fetch: recordingFetch(seen),
    })

    expect(result).toMatchObject({ ok: false, reason: 'expired' })
    expect(!result.ok && result.detail).toContain('claude auth login')
    expect(seen).toEqual([])
  })
})

describe('anchorFrom', () => {
  it('keeps each window the provider gave a reset instant for, stamped with when it was read', () => {
    const anchor = anchorFrom(
      { session: { percent: 44, resetsAt: 2_000 }, weekly: { percent: 48, resetsAt: 9_000 } },
      1_000,
    )
    expect(anchor).toEqual({
      session: { percent: 44, resetsAt: 2_000, fetchedAt: 1_000 },
      weekly: { percent: 48, resetsAt: 9_000, fetchedAt: 1_000 },
    })
  })

  it('records a session with no reset as a boundary at the reading', () => {
    // An untouched session comes back as 0% with no reset: no window is running
    // as of the reading, so the next one opens at the first message after it.
    // Recording nothing instead would hand the session back to the phase grid
    // — the drifting reconstruction the reading exists to replace.
    const anchor = anchorFrom({ session: { percent: 0, resetsAt: null }, weekly: null }, 1_000)
    expect(anchor.session).toEqual({ percent: 0, resetsAt: 1_000, fetchedAt: 1_000 })
  })

  it('drops a week with no reset instant, since it cannot be placed in time', () => {
    const anchor = anchorFrom({ session: null, weekly: { percent: 0, resetsAt: null } }, 1_000)
    expect(anchor.weekly).toBeNull()
  })
})

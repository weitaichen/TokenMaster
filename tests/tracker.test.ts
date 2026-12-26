import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UsageStore } from '../src/core/store.js'
import type { DetectResult, UsageEvent } from '../src/core/types.js'
import type { TokenSource, Watcher } from '../src/sources/TokenSource.js'
import { Tracker } from '../src/main/tracker.js'
import { SESSION_ACTIVE_WINDOW_MS, type SessionMeta } from '../src/shared/ipc.js'

const NOW = Date.UTC(2026, 7, 6, 12, 0, 0)

/** Only the parts `snapshot()` touches; `start()` is never called. */
function sourceWith(sessions: SessionMeta[]): TokenSource {
  return {
    id: 'claude',
    displayName: 'Claude Code',
    detect: async (): Promise<DetectResult> => ({ status: 'ready', root: null, detail: '' }),
    backfill: async function* (): AsyncIterable<UsageEvent> {},
    watch: async (): Promise<Watcher> => ({ close: async () => undefined }),
    listSessions: () => sessions,
  }
}

function session(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: 'sess-a',
    provider: 'claude',
    title: 'PDF 報表版面調整',
    project: 'TokenTrainer',
    lastActivityTs: NOW - 30_000,
    startedAt: NOW - 600_000,
    turnState: 'finished',
    ...overrides,
  }
}

describe('Tracker session dismissal', () => {
  let dir: string
  let store: UsageStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-tracker-'))
    store = new UsageStore({ dir })
    await store.load(NOW)
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function tracker(sessions: SessionMeta[]): Tracker {
    return new Tracker({ store, sources: [sourceWith(sessions)], now: () => NOW })
  }

  it('announces a conversation finishing as snapshots go out, and only then', () => {
    let now = NOW
    let list = [session({ turnState: 'working', lastActivityTs: NOW })]
    const source = { ...sourceWith([]), listSessions: () => list }
    const t = new Tracker({ store, sources: [source], now: () => now })
    const alerts: string[] = []
    t.on('alert', (kind: string) => alerts.push(kind))

    t.setActiveProvider('claude')
    list = [session({ turnState: 'finished', lastActivityTs: NOW })]
    // Merely reading the state, as the renderer asks to, announces nothing.
    t.snapshot()
    now += 1_000
    t.setActiveProvider('claude')
    now += 5_000
    t.snapshot()
    expect(alerts).toEqual([])
    t.setActiveProvider('claude')
    expect(alerts).toEqual(['finished'])
  })

  it('removes a session whose turn has just finished', () => {
    // The exact case the user hits: a conversation ends, the row turns red
    // immediately because the turn marker says so, and clicking it must clear
    // it. Revival previously judged "still active" from the timestamp alone, so
    // it un-dismissed the row in the very same snapshot and the click did
    // nothing at all.
    const t = tracker([session({ lastActivityTs: NOW - 30_000, turnState: 'finished' })])

    expect(t.snapshot().sessions).toHaveLength(1)
    t.dismissSession('sess-a')
    expect(t.snapshot().sessions).toHaveLength(0)
  })

  it('keeps a dismissal after the activity window has passed', () => {
    const t = tracker([
      session({ lastActivityTs: NOW - 2 * SESSION_ACTIVE_WINDOW_MS, turnState: 'finished' }),
    ])

    t.dismissSession('sess-a')
    expect(t.snapshot().sessions).toHaveLength(0)
  })

  it('revives a dismissed session that starts working again', () => {
    // A conversation coming back to life is news the user has not acknowledged,
    // so it must reappear rather than stay hidden behind an old dismissal.
    const live = session({ sessionId: 'sess-b', lastActivityTs: NOW - 5_000, turnState: 'working' })
    const t = tracker([live])

    t.dismissSession('sess-b')
    expect(t.snapshot().sessions).toHaveLength(1)
  })

  it('brings a dismissed conversation back when it asks the user something', () => {
    // A question is news the user has not seen, whatever they cleared before.
    const sessions = [session({ sessionId: 'sess-q', turnState: 'finished' })]
    const t = tracker(sessions)
    t.dismissSession('sess-q')
    expect(t.snapshot().sessions).toHaveLength(0)

    sessions[0] = session({ sessionId: 'sess-q', turnState: 'working', askingSince: NOW - 5_000 })
    expect(t.snapshot().sessions.map((s) => s.sessionId)).toEqual(['sess-q'])
  })

  it('lists questions to the user first, then finished work, then work still going', () => {
    const t = tracker([
      session({ sessionId: 'working', lastActivityTs: NOW - 1_000, turnState: 'working' }),
      session({ sessionId: 'finished', lastActivityTs: NOW - 30_000, turnState: 'finished' }),
      session({ sessionId: 'asking', lastActivityTs: NOW - 60_000, turnState: 'working', askingSince: NOW - 60_000 }),
    ])

    expect(t.snapshot().sessions.map((s) => s.sessionId)).toEqual(['asking', 'finished', 'working'])
  })

  it('leaves other sessions alone', () => {
    const t = tracker([
      session({ sessionId: 'sess-a', turnState: 'finished' }),
      session({ sessionId: 'sess-b', lastActivityTs: NOW - 5_000, turnState: 'working' }),
    ])

    t.dismissSession('sess-a')
    const ids = t.snapshot().sessions.map((s) => s.sessionId)
    expect(ids).toEqual(['sess-b'])
  })
})

describe('Tracker usage reading', () => {
  let dir: string
  let store: UsageStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-tracker-'))
    store = new UsageStore({ dir })
    await store.load(NOW)
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('redraws the bars from the reading at once, without waiting for the next tick', () => {
    const t = new Tracker({ store, sources: [sourceWith([])], now: () => NOW })
    const drawn: number[] = []
    t.on('snapshot', (s) => drawn.push(s.providers[0]!.fiveHour?.ratio ?? -1))

    t.applyUsageAnchor({
      session: { percent: 44, resetsAt: NOW + 3_600_000, fetchedAt: NOW },
      weekly: null,
    })

    expect(drawn.at(-1)).toBeCloseTo(0.44, 10)
  })
})

describe('Tracker calibration typed after a reading', () => {
  // What 套用 does with values typed — or prefilled — after a fetch. The newest
  // information has to win, or the form silently does nothing.
  const HOUR = 3_600_000
  let dir: string
  let store: UsageStore
  let seq = 0

  function ev(ts: number, weight: number): UsageEvent {
    return {
      id: `c${seq++}`,
      provider: 'claude',
      ts,
      model: 'claude-opus-5',
      input: 0,
      cacheWrite: 0,
      cacheRead: 0,
      output: weight / 5,
    }
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-tracker-'))
    store = new UsageStore({ dir })
    await store.load(NOW)
    store.addEvents([ev(NOW - HOUR, 10_000_000)], NOW)
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function trackerWithReading(): Tracker {
    const t = new Tracker({ store, sources: [sourceWith([])], now: () => NOW })
    t.applyUsageAnchor({
      // The endpoint's instants carry milliseconds; the form keeps only minutes.
      session: { percent: 44, resetsAt: NOW + 3 * HOUR + 700, fetchedAt: NOW - 600_000 },
      weekly: { percent: 48, resetsAt: NOW + 48 * HOUR + 700, fetchedAt: NOW - 600_000 },
    })
    return t
  }

  const claudeView = (t: Tracker) => t.snapshot().providers[0]!

  it('shows a session percentage typed after the fetch', () => {
    const t = trackerWithReading()
    t.applyKnownPercentages(30, null)

    expect(claudeView(t).fiveHour!.ratio).toBeCloseTo(0.3, 10)
    expect(claudeView(t).fiveHour!.reported!.percent).toBe(30)
  })

  it('shows a weekly percentage typed after the fetch', () => {
    const t = trackerWithReading()
    t.applyKnownPercentages(null, 61)

    expect(claudeView(t).weekly.ratio).toBeCloseTo(0.61, 10)
  })

  it('keeps usage since the fetch when 套用 resubmits the fetched percentage unchanged', () => {
    // Fetch, keep working, then press 套用 on the prefilled form: the figure is
    // still the one taken at the fetch, and the work since must stay counted.
    const t = trackerWithReading()
    store.addEvents([ev(NOW - 300_000, 5_000_000)], NOW)

    t.applyKnownPercentages(44, 48)

    const session = claudeView(t).fiveHour!
    expect(session.reported!.fetchedAt).toBe(NOW - 600_000)
    expect(session.ratio).toBeCloseTo(0.44 + 5_000_000 / session.limit, 10)
  })

  it('solves the ceiling from the usage logged up to the reading, not after it', () => {
    // 44% described the 10M logged before the fetch. Dividing everything
    // logged since by it too would set the ceiling a third too low.
    const t = trackerWithReading()
    store.addEvents([ev(NOW - 300_000, 5_000_000)], NOW)

    t.applyKnownPercentages(44, null)

    expect(claudeView(t).fiveHour!.limit).toBeCloseTo(10_000_000 / 0.44, 0)
  })

  it('keeps the reading when the reset times are the ones the fetch filled in', () => {
    const t = trackerWithReading()
    t.applyKnownResets(3 * 60, 48 * 60)

    const view = claudeView(t)
    expect(view.fiveHour!.ratio).toBeCloseTo(0.44, 10)
    expect(view.fiveHour!.end).toBe(NOW + 3 * HOUR + 700)
    expect(view.weekly.reported!.percent).toBe(48)
  })

  it('lets a session reset typed for a different window take over', () => {
    const t = trackerWithReading()
    t.applyKnownResets(60, null)

    const session = claudeView(t).fiveHour!
    expect(session.end).toBe(NOW + HOUR)
    expect(session.reported).toBeUndefined()
  })

  it('lets a weekly reset typed for a different week take over', () => {
    const t = trackerWithReading()
    t.applyKnownResets(null, 72 * 60)

    expect(claudeView(t).weekly.reported).toBeUndefined()
    expect(claudeView(t).weekly.end).toBe(NOW + 72 * HOUR)
  })
})

describe('Tracker reading a backlog', () => {
  // Catching up after the app was closed delivers batch after batch. Redrawing
  // the bars for each one kept the main thread busy for seconds — and the
  // window's mouse hook made the whole desktop's cursor stutter with it.
  let dir: string
  let store: UsageStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-tracker-'))
    store = new UsageStore({ dir })
    await store.load(NOW)
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(dir, { recursive: true, force: true })
  })

  function streamingSource(): { source: TokenSource; push: (events: UsageEvent[]) => void } {
    let deliver: (events: UsageEvent[]) => void = () => {}
    const source: TokenSource = {
      id: 'claude',
      displayName: 'Claude Code',
      detect: async (): Promise<DetectResult> => ({ status: 'ready', root: null, detail: '' }),
      backfill: async function* (): AsyncIterable<UsageEvent> {},
      watch: async (onEvents): Promise<Watcher> => {
        deliver = onEvents
        return { close: async () => undefined }
      },
      listSessions: () => [],
    }
    return { source, push: (events) => deliver(events) }
  }

  const ev = (id: string): UsageEvent => ({
    id,
    provider: 'claude',
    ts: NOW - 1_000,
    model: 'claude-opus-5',
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output: 100,
  })

  it('announces every batch at once but redraws the bars once for a burst', async () => {
    vi.useFakeTimers()
    const { source, push } = streamingSource()
    store.markBackfilled('claude', NOW)
    const t = new Tracker({ store, sources: [source], now: () => NOW, snapshotIntervalMs: 60_000 })
    await t.start()

    let gains = 0
    let snapshots = 0
    t.on('gain', () => (gains += 1))
    t.on('snapshot', () => (snapshots += 1))

    for (let i = 0; i < 5; i++) push([ev(`burst-${i}`)])
    expect(gains).toBe(5)
    expect(snapshots).toBe(0)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(snapshots).toBe(1)

    await t.stop()
  })
})

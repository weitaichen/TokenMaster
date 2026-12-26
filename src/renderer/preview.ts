/**
 * Browser harness for the renderer.
 *
 * The pet normally only exists inside a transparent Electron window, which
 * makes the interactive parts — drag, rename, click-to-open — awkward to
 * exercise. This stubs the IPC bridge with realistic data so the exact same
 * renderer code runs in an ordinary browser, and records every call the UI
 * makes so the behaviour can be checked rather than assumed.
 *
 * Not shipped: it is a second Vite entry, excluded from the Electron build.
 */
import type {
  AppSnapshot,
  CharacterPack,
  GainEvent,
  Settings,
  TokenTrainerApi,
} from '../shared/ipc.js'
import { DEFAULT_SETTINGS, compareSessions } from '../shared/ipc.js'
import { parseTimeOfDay } from '../core/reset-time.js'

const log = document.querySelector<HTMLElement>('#log')!
const calls: string[] = []

function record(line: string): void {
  calls.push(line)
  log.textContent = calls.slice(-14).join('\n')
  // Exposed so a driver can assert against the call history.
  ;(window as unknown as { previewCalls: string[] }).previewCalls = calls
}

type Listener<T> = (payload: T) => void

const listeners = {
  snapshot: [] as Listener<AppSnapshot>[],
  gain: [] as Listener<GainEvent>[],
  settings: [] as Listener<Settings>[],
  characters: [] as Listener<CharacterPack[]>[],
  attention: [] as (() => void)[],
}

let settings: Settings = {
  ...DEFAULT_SETTINGS,
  character: 'lixiaoyao',
  showBarsAlways: false,
}

/** Flip to 'codex' in the console to inspect the reported-quota rendering. */
;(window as unknown as { previewProvider: string }).previewProvider = 'claude'

const HOUR = 60 * 60 * 1000
const now = Date.UTC(2026, 7, 5, 8, 6, 0)
const dismissed = new Set<string>()

/** Set by a successful mock fetch, mirroring the main process anchoring the
 *  bars to Claude's reading. */
let reading: { session: number; weekly: number; at: number } | null = null

function snapshot(): AppSnapshot {
  const base = baseSnapshot()
  const providers = base.providers.map((p) => {
    if (p.provider !== 'claude') return p
    let view = p
    if (reading && view.fiveHour) {
      const since = 1_200_000
      view = {
        ...view,
        fiveHour: {
          ...view.fiveHour,
          ratio: reading.session / 100 + since / view.fiveHour.limit,
          reported: { percent: reading.session, fetchedAt: reading.at, weightedSince: since },
        },
        weekly: {
          ...view.weekly,
          ratio: reading.weekly / 100,
          reported: { percent: reading.weekly, fetchedAt: reading.at, weightedSince: 0 },
        },
      }
    }
    if (sessionIdle) view = { ...view, fiveHour: null }
    if (sessionRatioOverride !== null && view.fiveHour) {
      view = { ...view, fiveHour: { ...view.fiveHour, ratio: sessionRatioOverride } }
    }
    return view
  })
  // Ordered the way the tracker orders them, so the harness shows the real list.
  const sessions = [...base.sessions, ...extraSessions()]
    .filter((s) => !dismissed.has(s.sessionId))
    .sort(compareSessions(now))
  return { ...base, providers, sessions }
}

/**
 * `?sessions=N` pads the list to N conversations, cycling through a question
 * to the user, background work, finished work and work in progress — for the
 * expand/collapse control and the status colours.
 */
function extraSessions(): AppSnapshot['sessions'] {
  const wanted = Number(new URLSearchParams(location.search).get('sessions') ?? 0)
  return Array.from({ length: Math.max(0, wanted - 3) }, (_, i) => {
    const kind = i % 4
    return {
      sessionId: `extra-${i}`,
      provider: 'claude' as const,
      title: ['等你選方案', '背景審查中', '已完成重構', '額外對話'][kind]! + ` ${i + 4}`,
      project: `proj-${i + 4}`,
      lastActivityTs: now - (i + 2) * 60_000,
      startedAt: now - (i + 10) * 60_000,
      turnState: kind === 1 || kind === 2 ? ('finished' as const) : ('working' as const),
      askingSince: kind === 0 ? now - (i + 2) * 60_000 : null,
      backgroundSeenAt: kind === 1 ? [now - 5 * 60_000] : [],
    }
  })
}

/**
 * Which answer the mock endpoint gives: `?fetch=expired`, `?fetch=missing` or
 * `?fetch=reject` exercise the failure paths, `?fetch=idle` a reading with no
 * session running; anything else succeeds.
 */
const fetchMode = new URLSearchParams(location.search).get('fetch')

/** `?session=idle` draws Claude with no session window running. */
const sessionIdle = new URLSearchParams(location.search).get('session') === 'idle'

/** Codex publishes its own quota, and on the Pro plan has only a weekly
 *  bucket — no session limit at all. */
function codexView() {
  return {
    provider: 'codex' as const,
    displayName: 'Codex',
    detect: { status: 'ready' as const, root: 'C:/Users/x/.codex/sessions', detail: '2 session logs' },
    lifetimeWeighted: 236_195,
    lastEventTs: now - 120_000,
    fiveHour: null,
    weekly: {
      start: now - 2 * 24 * HOUR,
      end: now + 5 * 24 * HOUR,
      counts: { input: 74_568, cacheWrite: 0, cacheRead: 1_231_872, output: 7_688 },
      weighted: 236_195,
      eventCount: 24,
      limit: 5_000_000,
      ratio: 0.047,
      msRemaining: 5 * 24 * HOUR,
    },
    reportedSession: null,
    reportedWeekly: { usedPercent: 4, windowMinutes: 10080, resetsAt: now + 5 * 24 * HOUR },
    calibrationStale: false,
  }
}

function baseSnapshot(): AppSnapshot {
  const active = (window as unknown as { previewProvider: string }).previewProvider as 'claude' | 'codex'
  return {
    now,
    activeProvider: active,
    weeklyMode: 'anchored',
    backfilling: false,
    totalLifetimeWeighted:
      (window as unknown as { previewLifetime?: number }).previewLifetime ?? 96_000_000,
    // Two running, one stopped — covers both row styles at once.
    sessions: [
      {
        sessionId: 'sess-a',
        provider: 'claude',
        title: 'LLM Token 追蹤器',
        project: 'TokenTrainer',
        lastActivityTs: now - 20_000,
        startedAt: now - 47 * 60_000,
        turnState: 'working',
      },
      {
        sessionId: 'sess-b',
        provider: 'claude',
        title: '登入頁面改版',
        project: 'web-app',
        lastActivityTs: now - 60_000,
        startedAt: now - 3 * HOUR - 8 * 60_000,
        turnState: 'working',
      },
      {
        sessionId: 'sess-c',
        provider: 'claude',
        title: 'PDF 報表版面調整',
        project: 'pdf-inspector',
        lastActivityTs: now - 40 * 60_000,
        startedAt: now - 95 * 60_000,
        // Ended cleanly: shown as finished rather than merely idle.
        turnState: 'finished',
      },
    ],
    providers: [
      {
        provider: 'claude',
        displayName: 'Claude Code',
        detect: { status: 'ready', root: 'C:/Users/x/.claude/projects', detail: '531 session logs' },
        lifetimeWeighted: 96_000_000,
        lastEventTs: now - 60_000,
        // Claude publishes no quota of its own, so the calibrated bars are used.
        reportedSession: null,
        reportedWeekly: null,
        calibrationStale: false,
        fiveHour: {
          start: now - 3 * HOUR,
          end: now + 2 * HOUR,
          counts: { input: 12_000, cacheWrite: 3_400_000, cacheRead: 180_000_000, output: 900_000 },
          weighted: 28_800_000,
          eventCount: 220,
          limit: 136_000_000,
          ratio: 0.21,
          msRemaining: 2 * HOUR,
        },
        weekly: {
          start: now - 2 * 24 * HOUR,
          end: now + 5 * 24 * HOUR,
          counts: { input: 60_000, cacheWrite: 18_000_000, cacheRead: 900_000_000, output: 3_400_000 },
          weighted: 109_000_000,
          eventCount: 1400,
          limit: 259_000_000,
          ratio: 0.42,
          msRemaining: 5 * 24 * HOUR,
        },
      },
      codexView(),
    ],
  }
}

/** A 16x16 four-column sheet drawn in-page, so the harness needs no assets. */
function stubSheet(): string {
  const canvas = document.createElement('canvas')
  canvas.width = 64
  canvas.height = 112
  const ctx = canvas.getContext('2d')!
  const palette = ['#ece7dc', '#3c6ce8', '#e83b46', '#8ce8c0', '#f2c9a0', '#2b2438', '#ffd76a']

  for (let row = 0; row < 7; row++) {
    for (let col = 0; col < 4; col++) {
      ctx.fillStyle = palette[row]!
      ctx.fillRect(col * 16 + 3, row * 16 + 2, 10, 12)
      ctx.fillStyle = '#1a1420'
      ctx.fillRect(col * 16 + 5, row * 16 + 5, 2, 2)
      ctx.fillRect(col * 16 + 9, row * 16 + 5, 2, 2)
      // Frame index, so the animation actually being played is identifiable.
      ctx.fillStyle = '#000'
      ctx.fillRect(col * 16 + 3, row * 16 + 13, (row * 4 + col) % 16 > 7 ? 8 : 4, 1)
    }
  }
  return canvas.toDataURL('image/png')
}

const packs: CharacterPack[] = [
  { id: 'lixiaoyao', displayName: '李逍遙', gender: 'male' },
  { id: 'douli-nvxia', displayName: '斗笠女俠', gender: 'female' },
].map(({ id, displayName, gender }) => ({
  id,
  sheetDataUrl: stubSheet(),
  definition: {
    name: id,
    displayName,
    gender: gender as 'male' | 'female',
    sheet: 'sprite.png',
    frameWidth: 16,
    frameHeight: 16,
    columns: 4,
    animations: {
      idle: { frames: [0, 8], fps: 1.5, loop: true },
      walk: { frames: [0, 4, 8, 12], fps: 8, loop: true },
      cultivate: { frames: [16, 20, 16, 24], fps: 8, loop: true },
      drag: { frames: [0, 4, 8, 12], fps: 12, loop: true },
    },
  },
}))

const api: TokenTrainerApi = {
  onSnapshot: (cb) => {
    listeners.snapshot.push(cb)
    return () => {}
  },
  onGain: (cb) => {
    listeners.gain.push(cb)
    return () => {}
  },
  onSettings: (cb) => {
    listeners.settings.push(cb)
    return () => {}
  },
  onCharacters: (cb) => {
    listeners.characters.push(cb)
    return () => {}
  },
  onAttention: (cb) => {
    listeners.attention.push(cb)
    return () => {}
  },

  ready: () => {
    record('ready()')
    listeners.characters.forEach((cb) => cb(packs))
    listeners.settings.forEach((cb) => cb(settings))
    listeners.snapshot.forEach((cb) => cb(snapshot()))
  },
  setInteractive: (v) => record(`setInteractive(${v})`),
  dragStart: () => record('dragStart()'),
  dragMove: ({ dx, dy }) => record(`dragMove(${dx}, ${dy})`),
  dragEnd: () => record('dragEnd()'),
  setActiveProvider: (p) => record(`setActiveProvider(${p})`),
  setCharacterName: ({ character, name }) => {
    record(`setCharacterName(${character}, "${name}")`)
    // Mirror the main process: persist, then push the new settings back.
    settings = { ...settings, characterNames: { ...settings.characterNames, [character]: name } }
    listeners.settings.forEach((cb) => cb(settings))
  },
  setFocusable: (v) => record(`setFocusable(${v})`),
  setCharacter: (c) => record(`setCharacter(${c})`),
  showContextMenu: () => record('showContextMenu()'),
  dismissSession: (id) => {
    record(`dismissSession(${id})`)
    // Mirror the main process: drop it and re-render.
    dismissed.add(id)
    listeners.snapshot.forEach((cb) => cb(snapshot()))
  },
  requestSnapshot: () => record('requestSnapshot()'),
  applyCalibration: (input) => {
    record(`applyCalibration(${JSON.stringify(input)})`)
    // Mirror the main process closely enough to see the effect: moving the
    // weekly anchor is what the panel then re-renders from.
    const minutes = input.weeklyResetAt !== null ? parseTimeOfDay(input.weeklyResetAt) : null
    if (input.weeklyResetDay !== null && minutes !== null) {
      const hour = Math.floor(minutes / 60)
      const minute = minutes % 60
      settings = {
        ...settings,
        weeklyMode: 'anchored',
        weeklyAnchorDay: input.weeklyResetDay,
        weeklyAnchorHour: hour,
        weeklyAnchorMinute: minute,
      }
      listeners.settings.forEach((cb) => cb(settings))
    }
  },
  fetchUsage: async () => {
    record('fetchUsage()')
    if (fetchMode === 'reject') throw new Error('IPC failed')
    if (fetchMode === 'expired') {
      return { ok: false as const, detail: '登入已過期且無法自動更新,請在終端機執行 claude auth login 重新登入後再按一次' }
    }
    if (fetchMode === 'missing') {
      return { ok: false as const, detail: '登入已過期,也找不到 claude 指令可自動更新。請在終端機執行 claude auth status 後再按一次' }
    }
    if (fetchMode === 'idle') {
      // No session running: the endpoint reports 0% with no reset.
      return {
        ok: true as const,
        usage: { session: { percent: 0, resetsAt: null }, weekly: { percent: 48, resetsAt: now + 5 * 24 * HOUR } },
      }
    }
    // Mirrors a real response, including a surface the app cannot see locally.
    reading = { session: 44, weekly: 48, at: Date.now() }
    listeners.snapshot.forEach((cb) => cb(snapshot()))
    return {
      ok: true as const,
      usage: {
        session: { percent: 44, resetsAt: now + 4 * HOUR },
        weekly: { percent: 48, resetsAt: now + 5 * 24 * HOUR },
      },
    }
  },
  quit: () => record('quit()'),
}

;(window as unknown as { tokenTrainer: TokenTrainerApi }).tokenTrainer = api

// Drives the session bar to an arbitrary ratio, so the severity colour bands
// can be checked at their exact boundaries.
let sessionRatioOverride: number | null = null
;(window as unknown as { previewSetSessionRatio: (r: number) => void }).previewSetSessionRatio = (ratio) => {
  sessionRatioOverride = ratio
  listeners.snapshot.forEach((cb) => cb(snapshot()))
}

// Switches the displayed provider and pushes a fresh snapshot, so the
// reported-quota rendering can be inspected without a real Codex install.
;(window as unknown as { previewSetProvider: (p: string) => void }).previewSetProvider = (p) => {
  ;(window as unknown as { previewProvider: string }).previewProvider = p
  listeners.snapshot.forEach((cb) => cb(snapshot()))
}

// Drives the tamagotchi through its stages: mode plus the cultivation total
// that decides which form it wears.
;(window as unknown as { previewSetPet: (mode: string, lifetime?: number) => void }).previewSetPet = (
  mode,
  lifetime,
) => {
  if (lifetime !== undefined) {
    ;(window as unknown as { previewLifetime: number }).previewLifetime = lifetime
  }
  settings = { ...settings, petMode: mode as Settings['petMode'] }
  listeners.settings.forEach((cb) => cb(settings))
  listeners.snapshot.forEach((cb) => cb(snapshot()))
}

// Lets a driver fire a token gain on demand.
;(window as unknown as { previewGain: () => void }).previewGain = () => {
  listeners.gain.forEach((cb) =>
    cb({
      provider: 'claude',
      amount: 42_096,
      counts: { input: 2, cacheWrite: 491, cacheRead: 384_406, output: 608 },
      model: 'claude-opus-5',
      ts: now,
    }),
  )
}

record('harness ready')
await import('./main.js')

import { describe, expect, it } from 'vitest'
import {
  SESSION_ACTIVE_WINDOW_MS,
  SESSION_ASKING_WINDOW_MS,
  SESSION_BACKGROUND_WINDOW_MS,
  SESSION_MIDTURN_WINDOW_MS,
  compareSessions,
  isSessionDismissible,
  isSessionRunning,
  sessionStatus,
  type SessionMeta,
} from '../src/shared/ipc.js'

const NOW = Date.UTC(2026, 9, 15, 6, 0, 0)

function session(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: 's',
    provider: 'claude',
    title: null,
    project: null,
    lastActivityTs: NOW - 10_000,
    startedAt: NOW - 600_000,
    turnState: 'working',
    ...overrides,
  }
}

describe('sessionStatus', () => {
  it('is waiting on the user while a question is unanswered, whatever the turn marker says', () => {
    // A question sent alongside other tool calls sees their results come back
    // first, which marks the turn as working again — the question is still open.
    expect(sessionStatus(session({ askingSince: NOW - 60_000, turnState: 'working' }), NOW)).toBe('asking')
  })

  it('stops waiting on the user eventually, so a killed session is not yellow forever', () => {
    const s = session({ askingSince: NOW - SESSION_ASKING_WINDOW_MS - 1, turnState: 'working' })
    expect(sessionStatus(s, NOW)).not.toBe('asking')
  })

  it('is waiting on background work when the turn ended with tasks still out', () => {
    const s = session({ turnState: 'finished', backgroundSeenAt: [NOW - 5 * 60_000] })
    expect(sessionStatus(s, NOW)).toBe('background')
  })

  it('treats a background task gone quiet for too long as finished', () => {
    // A task never reports back if Claude Code was closed while it ran.
    const s = session({ turnState: 'finished', backgroundSeenAt: [NOW - SESSION_BACKGROUND_WINDOW_MS - 1] })
    expect(sessionStatus(s, NOW)).toBe('finished')
  })

  it('keeps a turn that is still going as working even with background tasks out', () => {
    const s = session({ turnState: 'working', backgroundSeenAt: [NOW - 60_000] })
    expect(sessionStatus(s, NOW)).toBe('working')
  })

  it('is finished when the turn ended and nothing is outstanding', () => {
    expect(sessionStatus(session({ turnState: 'finished' }), NOW)).toBe('finished')
  })

  it('falls back to idle time only when the turn marker says nothing', () => {
    expect(sessionStatus(session({ turnState: 'unknown', lastActivityTs: NOW - 1_000 }), NOW)).toBe('working')
    expect(sessionStatus(session({ turnState: 'unknown', lastActivityTs: NOW - SESSION_ACTIVE_WINDOW_MS }), NOW)).toBe(
      'stopped',
    )
    expect(sessionStatus(session({ turnState: 'working', lastActivityTs: NOW - SESSION_MIDTURN_WINDOW_MS }), NOW)).toBe(
      'stopped',
    )
  })
})

describe('isSessionRunning / isSessionDismissible', () => {
  it('counts background work as running', () => {
    const s = session({ turnState: 'finished', backgroundSeenAt: [NOW - 60_000] })
    expect(isSessionRunning(s, NOW)).toBe(true)
    expect(isSessionDismissible(s, NOW)).toBe(false)
  })

  it('keeps a question to the user on screen: not running, but not dismissible either', () => {
    // Clearing it would hide the one row that needs the user's attention.
    const s = session({ askingSince: NOW - 60_000 })
    expect(isSessionRunning(s, NOW)).toBe(false)
    expect(isSessionDismissible(s, NOW)).toBe(false)
  })

  it('lets finished and stopped rows be cleared', () => {
    expect(isSessionDismissible(session({ turnState: 'finished' }), NOW)).toBe(true)
    expect(isSessionDismissible(session({ turnState: 'unknown', lastActivityTs: NOW - SESSION_ACTIVE_WINDOW_MS }), NOW)).toBe(
      true,
    )
  })
})

describe('compareSessions', () => {
  it('puts questions to the user first, finished work next, everything still going last', () => {
    const list = [
      session({ sessionId: 'working', lastActivityTs: NOW - 1_000 }),
      session({ sessionId: 'finished-old', turnState: 'finished', lastActivityTs: NOW - 50_000 }),
      session({ sessionId: 'background', turnState: 'finished', backgroundSeenAt: [NOW - 60_000] }),
      session({ sessionId: 'asking', askingSince: NOW - 90_000, lastActivityTs: NOW - 90_000 }),
      session({ sessionId: 'finished-new', turnState: 'finished', lastActivityTs: NOW - 20_000 }),
      session({ sessionId: 'stopped', turnState: 'unknown', lastActivityTs: NOW - SESSION_ACTIVE_WINDOW_MS - 1 }),
    ]

    const order = [...list].sort(compareSessions(NOW)).map((s) => s.sessionId)

    expect(order).toEqual(['asking', 'finished-new', 'finished-old', 'stopped', 'working', 'background'])
  })
})

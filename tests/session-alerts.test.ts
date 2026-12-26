import { describe, expect, it } from 'vitest'
import { SessionAlerts } from '../src/main/session-alerts.js'
import type { SessionMeta } from '../src/shared/ipc.js'

const T0 = Date.UTC(2026, 10, 2, 12, 0, 0)

function session(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: 'a',
    provider: 'claude',
    title: 't',
    project: 'p',
    lastActivityTs: T0,
    startedAt: T0 - 600_000,
    turnState: 'working',
    ...overrides,
  }
}

const working = (over: Partial<SessionMeta> = {}) => session({ turnState: 'working', ...over })
const finished = (over: Partial<SessionMeta> = {}) => session({ turnState: 'finished', ...over })
const asking = (over: Partial<SessionMeta> = {}) => session({ turnState: 'finished', askingSince: T0, ...over })
const background = (over: Partial<SessionMeta> = {}) => session({ turnState: 'finished', backgroundSeenAt: [T0], ...over })

/** Long enough for a change to count as having settled. */
const LATER = 5_000

describe('SessionAlerts', () => {
  it('stays quiet about what it finds on first sight', () => {
    // On launch every old conversation shows up already finished or asking.
    const alerts = new SessionAlerts()
    expect(alerts.observe([finished(), asking({ sessionId: 'b' })], T0)).toBeNull()
    expect(alerts.observe([finished(), asking({ sessionId: 'b' })], T0 + LATER)).toBeNull()
  })

  it('reports a conversation finishing, once', () => {
    const alerts = new SessionAlerts()
    alerts.observe([working()], T0)
    alerts.observe([finished()], T0 + 1_000)
    expect(alerts.observe([finished()], T0 + LATER)).toBe('finished')
    expect(alerts.observe([finished()], T0 + LATER + 1_000)).toBeNull()
  })

  it('reports a conversation going from running to asking', () => {
    const alerts = new SessionAlerts()
    alerts.observe([working()], T0)
    alerts.observe([asking()], T0 + 1_000)
    expect(alerts.observe([asking()], T0 + LATER)).toBe('asking')
  })

  it('stays quiet when the user closes a question themselves', () => {
    const alerts = new SessionAlerts()
    alerts.observe([asking()], T0)
    alerts.observe([finished({ closedByUser: true })], T0 + 1_000)
    expect(alerts.observe([finished({ closedByUser: true })], T0 + LATER)).toBeNull()
  })

  it('stays quiet when the user stops a turn themselves', () => {
    const alerts = new SessionAlerts()
    alerts.observe([working()], T0)
    alerts.observe([finished({ closedByUser: true })], T0 + 1_000)
    expect(alerts.observe([finished({ closedByUser: true })], T0 + LATER)).toBeNull()
  })

  it('reports background work ending after the user closed the question', () => {
    // Closing it left work out. That work ending later is not the user's doing.
    const alerts = new SessionAlerts()
    alerts.observe([asking()], T0)
    alerts.observe([background({ closedByUser: true })], T0 + 1_000)
    alerts.observe([finished({ closedByUser: true })], T0 + 2_000)
    expect(alerts.observe([finished({ closedByUser: true })], T0 + LATER)).toBe('finished')
  })

  it('reports a question answered and the turn over between two looks', () => {
    // Read in one batch, so the turn in between is never seen. Nobody closed anything.
    const alerts = new SessionAlerts()
    alerts.observe([asking()], T0)
    alerts.observe([finished()], T0 + 1_000)
    expect(alerts.observe([finished()], T0 + LATER)).toBe('finished')
  })

  it('reports the turn ending after a closed question has been picked up again', () => {
    const alerts = new SessionAlerts()
    alerts.observe([asking()], T0)
    alerts.observe([finished({ closedByUser: true })], T0 + 1_000)
    alerts.observe([working()], T0 + 2_000)
    alerts.observe([finished()], T0 + 3_000)
    expect(alerts.observe([finished()], T0 + LATER)).toBe('finished')
  })

  it('reports background work ending with nothing to resume', () => {
    const alerts = new SessionAlerts()
    alerts.observe([background()], T0)
    alerts.observe([finished()], T0 + 1_000)
    expect(alerts.observe([finished()], T0 + LATER)).toBe('finished')
  })

  it('says nothing when the turn ends with background work still out', () => {
    const alerts = new SessionAlerts()
    alerts.observe([working()], T0)
    alerts.observe([background()], T0 + 1_000)
    expect(alerts.observe([background()], T0 + LATER)).toBeNull()
  })

  it('ignores a state that does not last', () => {
    // A task reporting back reads as finished for the moment before the model
    // picks it up and carries on.
    const alerts = new SessionAlerts()
    alerts.observe([background()], T0)
    alerts.observe([finished()], T0 + 500)
    alerts.observe([working()], T0 + 1_000)
    expect(alerts.observe([working()], T0 + LATER)).toBeNull()
  })

  it('says nothing about a question recovered after a restart', () => {
    // Already over when first seen; the transcript scan then finds it asked.
    const alerts = new SessionAlerts()
    alerts.observe([finished()], T0)
    alerts.observe([asking()], T0 + 1_000)
    expect(alerts.observe([asking()], T0 + LATER)).toBeNull()
  })

  it('does not trust a guess that it was running', () => {
    // Seen first through a subagent, the turn is unknown and reads as running
    // until the transcript scan says it had finished long before.
    const alerts = new SessionAlerts()
    alerts.observe([session({ turnState: 'unknown' })], T0)
    alerts.observe([finished()], T0 + 1_000)
    expect(alerts.observe([finished()], T0 + LATER)).toBeNull()
  })

  it('says nothing about an old change: a backlog read at launch, or work given up on', () => {
    const stale = T0 - 10 * 60_000
    const alerts = new SessionAlerts()
    alerts.observe([background({ lastActivityTs: stale })], T0)
    alerts.observe([finished({ lastActivityTs: stale })], T0 + 1_000)
    expect(alerts.observe([finished({ lastActivityTs: stale })], T0 + LATER)).toBeNull()
  })

  it('tells of a question over a finish when both land together', () => {
    const alerts = new SessionAlerts()
    alerts.observe([working(), working({ sessionId: 'b' })], T0)
    alerts.observe([finished(), asking({ sessionId: 'b' })], T0 + 1_000)
    expect(alerts.observe([finished(), asking({ sessionId: 'b' })], T0 + LATER)).toBe('asking')
  })

  it('reports each round of the same conversation', () => {
    const alerts = new SessionAlerts()
    alerts.observe([working()], T0)
    alerts.observe([finished()], T0 + 1_000)
    expect(alerts.observe([finished()], T0 + LATER)).toBe('finished')
    alerts.observe([working()], T0 + LATER + 1_000)
    alerts.observe([finished()], T0 + LATER + 2_000)
    expect(alerts.observe([finished()], T0 + LATER * 3)).toBe('finished')
  })
})

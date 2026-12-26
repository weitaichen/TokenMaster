import {
  SESSION_ACTIVE_WINDOW_MS,
  sessionStatus,
  type SessionMeta,
  type SessionStatus,
  type TurnState,
} from '../shared/ipc.js'

/** Something on the list that the user would want to look up for. */
export type SessionAlert = 'finished' | 'asking'

/**
 * How long a new state must hold before it is news. A task reporting back reads
 * as finished for the moment before the model picks it up and carries on.
 */
const SETTLE_MS = 1_500

/** How recent the activity behind a change must be for it to be news, rather
 *  than a backlog read at launch or background work given up on as gone. */
const FRESH_MS = SESSION_ACTIVE_WINDOW_MS

interface Seen {
  status: SessionStatus
  turnState: TurnState
  pending: { alert: SessionAlert; since: number } | null
}

/**
 * Notices conversations finishing, or stopping to ask something.
 *
 * Only a change watched as it happened counts. Everything already over or
 * waiting when it is first seen — the whole list, on launch — is old news, and
 * so is a question that turned up on a conversation already over, which is the
 * transcript scan recovering it after a restart.
 */
export class SessionAlerts {
  private readonly seen = new Map<string, Seen>()

  /** What has just become news, the question first if both have. */
  observe(sessions: readonly SessionMeta[], now: number): SessionAlert | null {
    let news: SessionAlert | null = null

    for (const session of sessions) {
      const status = sessionStatus(session, now)
      const seen = this.seen.get(session.sessionId)
      if (!seen) {
        this.seen.set(session.sessionId, { status, turnState: session.turnState, pending: null })
        continue
      }

      if (status !== seen.status) {
        const alert = alertFor(seen, status, session)
        seen.pending = alert ? { alert, since: now } : null
        seen.status = status
      }
      seen.turnState = session.turnState

      if (seen.pending && now - seen.pending.since >= SETTLE_MS) {
        if (now - session.lastActivityTs <= FRESH_MS && news !== 'asking') news = seen.pending.alert
        seen.pending = null
      }
    }

    return news
  }
}

function alertFor(from: Seen, to: SessionStatus, session: SessionMeta): SessionAlert | null {
  // With no turn marker to go on it only read as running; a transcript scan
  // finding the turn long over has not seen it finish.
  if (from.turnState === 'unknown') return null
  // The user stopping it, or closing its question, is no news to them. Background
  // work left out and ending later is: that is not their doing.
  if (to === 'finished') return session.closedByUser && from.status !== 'background' ? null : 'finished'
  if (to === 'asking' && from.status !== 'finished') return 'asking'
  return null
}

import type { ProviderId } from '../core/types.js'
import { SESSION_ACTIVE_WINDOW_MS, type SessionMeta } from '../shared/ipc.js'

/**
 * Folds one observation of a conversation into what is known about it.
 *
 * Shared by every provider that lists running conversations, so the run-start
 * and turn rules are the same whichever CLI the row came from.
 */
export function mergeSessionActivity(
  existing: SessionMeta | undefined,
  sessionId: string,
  provider: ProviderId,
  patch: Partial<SessionMeta>,
): SessionMeta {
  const base: SessionMeta = existing ?? {
    sessionId,
    provider,
    title: null,
    project: null,
    lastActivityTs: 0,
    startedAt: patch.lastActivityTs ?? Date.now(),
    turnState: 'unknown',
  }

  const activityTs = patch.lastActivityTs ?? 0
  const gap = activityTs > 0 && base.lastActivityTs > 0 ? activityTs - base.lastActivityTs : 0

  // A conversation resumed after a long pause is starting a fresh run, not
  // continuing a fortnight-long one. Reuse the same idle threshold the
  // stopped/running status uses, so the elapsed readout and the coloured dot
  // can never tell different stories.
  const startsNewRun = gap > SESSION_ACTIVE_WINDOW_MS
  // A title record carries no timestamp, so if it lands first the start is
  // seeded with "now"; a real event's timestamp must be able to pull it back.
  const candidateStart = startsNewRun ? activityTs : Math.min(base.startedAt, activityTs || base.startedAt)

  return {
    ...base,
    ...patch,
    // Never let a stale record pull the activity clock backwards.
    lastActivityTs: Math.max(base.lastActivityTs, activityTs),
    startedAt: candidateStart,
    // A record that says nothing about the turn must not erase what the
    // previous one did say.
    turnState: patch.turnState === 'unknown' || patch.turnState === undefined ? base.turnState : patch.turnState,
  }
}

/** The last folder of a working directory — which project a conversation is in. */
export function projectOf(cwd: unknown): string | null {
  return typeof cwd === 'string' && cwd.length > 0 ? (cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? null) : null
}

/**
 * Wall-clock reset times, converted to the "minutes from now" the calibration
 * path already speaks.
 *
 * Providers display resets as a clock time — "Resets 3:00 PM", "Resets Thursday
 * 11:00" — so that is what the user is asked for. Everything downstream works
 * in offsets from now, and doing the conversion here keeps the arithmetic in one
 * tested place rather than in an event handler.
 *
 * All of it is local-time by construction: a reset the user reads off their
 * screen is in their own timezone, and `Date`'s local accessors are what make
 * "next Thursday at 11:00" mean the same thing to both sides.
 */

const MINUTE_MS = 60_000
const DAY_MINUTES = 24 * 60
const WEEK_MINUTES = 7 * DAY_MINUTES

/** Parses "HH:MM" into minutes past midnight. Null when it is not a valid time. */
export function parseTimeOfDay(text: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim())
  if (!match) return null

  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return null

  return hour * 60 + minute
}

/** Minutes past midnight, rendered back as "HH:MM". */
export function formatTimeOfDay(minutesPastMidnight: number): string {
  const wrapped = ((minutesPastMidnight % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES
  const hour = Math.floor(wrapped / 60)
  const minute = wrapped % 60
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/**
 * Minutes from `now` until the clock next reads `hhmm`.
 *
 * A time that has already passed today means tomorrow. A time equal to now
 * means a full day away, not zero: a reset happening exactly now has happened,
 * and reporting zero would put the countdown at "resets in 0 min" forever.
 */
export function minutesUntilTimeOfDay(now: number, hhmm: string): number | null {
  const target = parseTimeOfDay(hhmm)
  if (target === null) return null

  const current = minutesPastMidnight(now)
  const delta = target - current
  return delta > 0 ? delta : delta + DAY_MINUTES
}

/**
 * Minutes from `now` until the next `day` at `hhmm`, where day 0 is Sunday to
 * match `Date.prototype.getDay`.
 */
export function minutesUntilWeekly(now: number, day: number, hhmm: string): number | null {
  const target = parseTimeOfDay(hhmm)
  if (target === null) return null
  if (!Number.isInteger(day) || day < 0 || day > 6) return null

  const at = new Date(now)
  const current = at.getDay() * DAY_MINUTES + minutesPastMidnight(now)
  const wanted = day * DAY_MINUTES + target
  const delta = wanted - current
  return delta > 0 ? delta : delta + WEEK_MINUTES
}

/** Splits an instant into weekday and "HH:MM", for pre-filling the form. */
export function describeInstant(instant: number): { day: number; time: string } {
  const at = new Date(instant)
  return { day: at.getDay(), time: formatTimeOfDay(at.getHours() * 60 + at.getMinutes()) }
}

function minutesPastMidnight(instant: number): number {
  const at = new Date(instant)
  // Seconds are carried as a fraction so a reset 30 s away does not round to a
  // whole minute in the wrong direction and land the phase one minute out.
  return at.getHours() * 60 + at.getMinutes() + at.getSeconds() / 60 + at.getMilliseconds() / MINUTE_MS
}

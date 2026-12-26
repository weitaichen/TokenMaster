import { describe, expect, it } from 'vitest'
import {
  describeInstant,
  formatTimeOfDay,
  minutesUntilTimeOfDay,
  minutesUntilWeekly,
  parseTimeOfDay,
} from '../src/core/reset-time.js'

/** Local noon on Thursday 2026-08-06, so weekday arithmetic has a fixed anchor. */
const THURSDAY_NOON = new Date(2026, 7, 6, 12, 0, 0, 0).getTime()

describe('parseTimeOfDay', () => {
  it('accepts both padded and unpadded hours', () => {
    expect(parseTimeOfDay('09:30')).toBe(570)
    expect(parseTimeOfDay('9:30')).toBe(570)
    expect(parseTimeOfDay('00:00')).toBe(0)
    expect(parseTimeOfDay('23:59')).toBe(1439)
  })

  it('rejects out-of-range and malformed input', () => {
    expect(parseTimeOfDay('24:00')).toBeNull()
    expect(parseTimeOfDay('12:60')).toBeNull()
    expect(parseTimeOfDay('12')).toBeNull()
    expect(parseTimeOfDay('')).toBeNull()
    expect(parseTimeOfDay('abc')).toBeNull()
  })

  it('round-trips through formatTimeOfDay', () => {
    for (const text of ['00:00', '07:05', '12:00', '23:59']) {
      expect(formatTimeOfDay(parseTimeOfDay(text)!)).toBe(text)
    }
  })
})

describe('minutesUntilTimeOfDay', () => {
  it('measures forward to a time later today', () => {
    expect(minutesUntilTimeOfDay(THURSDAY_NOON, '15:00')).toBe(180)
  })

  it('rolls to tomorrow once the time has passed', () => {
    expect(minutesUntilTimeOfDay(THURSDAY_NOON, '09:00')).toBe(21 * 60)
  })

  it('treats the current instant as a full day away, not zero', () => {
    // A reset happening exactly now has already happened; reporting zero would
    // leave the countdown reading "resets in 0 min".
    expect(minutesUntilTimeOfDay(THURSDAY_NOON, '12:00')).toBe(24 * 60)
  })

  it('rejects invalid times rather than guessing', () => {
    expect(minutesUntilTimeOfDay(THURSDAY_NOON, '25:00')).toBeNull()
  })
})

describe('minutesUntilWeekly', () => {
  it('measures forward within the same day', () => {
    expect(minutesUntilWeekly(THURSDAY_NOON, 4, '15:00')).toBe(180)
  })

  it('rolls a full week when the weekday and time have passed', () => {
    // Thursday 11:00 is one hour ago, so the next one is seven days out.
    expect(minutesUntilWeekly(THURSDAY_NOON, 4, '11:00')).toBe(7 * 24 * 60 - 60)
  })

  it('reaches forward across the week boundary', () => {
    // Thursday noon -> Monday 00:00 is 3.5 days.
    expect(minutesUntilWeekly(THURSDAY_NOON, 1, '00:00')).toBe(Math.round(3.5 * 24 * 60))
  })

  it('rejects weekdays outside 0-6', () => {
    expect(minutesUntilWeekly(THURSDAY_NOON, 7, '10:00')).toBeNull()
    expect(minutesUntilWeekly(THURSDAY_NOON, -1, '10:00')).toBeNull()
  })
})

describe('describeInstant', () => {
  it('splits an instant into the fields the form shows', () => {
    expect(describeInstant(THURSDAY_NOON)).toEqual({ day: 4, time: '12:00' })
  })

  it('survives a round trip back through minutesUntilWeekly', () => {
    // What the form pre-fills must resolve back to the same instant, or opening
    // and saving the panel unchanged would quietly move the reset.
    const target = new Date(2026, 7, 10, 9, 15, 0, 0).getTime() // Monday 09:15
    const { day, time } = describeInstant(target)
    const minutes = minutesUntilWeekly(THURSDAY_NOON, day, time)!

    expect(new Date(THURSDAY_NOON + minutes * 60_000).getTime()).toBe(target)
  })
})

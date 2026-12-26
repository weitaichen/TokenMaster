import { describe, expect, it } from 'vitest'
import { describeFetch, formatReported, weeklyResetLabel } from '../src/renderer/format.js'

/** Local wall-clock time, since that is what the panel prints. */
const AT = new Date(2026, 9, 14, 15, 2, 7).getTime()

describe('describeFetch', () => {
  it('stamps a failure with the time, so pressing again visibly answers', () => {
    // The note used to keep the previous message, and a second press produced
    // the identical text — indistinguishable from the button doing nothing.
    const first = describeFetch({ ok: false, detail: '登入已過期' }, AT)
    const again = describeFetch({ ok: false, detail: '登入已過期' }, AT + 1_000)

    expect(first).toEqual({ tone: 'warn', text: '15:02:07 登入已過期' })
    expect(again.text).not.toBe(first.text)
  })

  it('reports both figures and that the bars now follow them', () => {
    const note = describeFetch(
      {
        ok: true,
        usage: { session: { percent: 44, resetsAt: AT }, weekly: { percent: 48, resetsAt: AT } },
      },
      AT,
    )

    expect(note.tone).toBe('ok')
    expect(note.text).toBe('15:02:07 已取得 Session 44%、Weekly 48%,進度條已改用官方數字')
  })

  it('says when a 0% reading cannot be solved for a ceiling', () => {
    const note = describeFetch(
      { ok: true, usage: { session: { percent: 0, resetsAt: null }, weekly: { percent: 48, resetsAt: AT } } },
      AT,
    )

    expect(note.text).toContain('Session 0%')
    expect(note.text).toContain('0% 無法反推上限')
  })

  it('marks a window the provider left out', () => {
    const note = describeFetch({ ok: true, usage: { session: null, weekly: { percent: 48, resetsAt: AT } } }, AT)

    expect(note.text).toContain('Session —')
  })
})

describe('formatReported', () => {
  it('names the reading and when it was taken', () => {
    expect(formatReported({ percent: 44, fetchedAt: AT, weightedSince: 0 })).toBe('官方 44% · 15:02')
  })

  it('adds what has been logged here since', () => {
    expect(formatReported({ percent: 44, fetchedAt: AT, weightedSince: 12_300_000 })).toBe('官方 44% · 15:02 +12.3M')
  })
})

describe('weeklyResetLabel', () => {
  const NOW = new Date(2026, 9, 14, 15, 0, 0).getTime()
  const DAY = 86_400_000
  const week = { start: NOW - 2 * DAY, end: NOW + 5 * DAY }

  it('labels a rolling week by where it starts, since it never resets', () => {
    expect(weeklyResetLabel(week, 'rolling', NOW)).toMatch(/^滾動 7 日 · 自 /)
  })

  it('shows the reset of a week the provider reported, even in rolling mode', () => {
    // The reading names a real week with a real reset; calling it a rolling
    // window would hide the one instant the user asked the provider for.
    const reported = { ...week, reported: { percent: 48, fetchedAt: NOW, weightedSince: 0 } }
    expect(weeklyResetLabel(reported, 'rolling', NOW)).toMatch(/^Reset /)
  })

  it('shows the reset of an anchored week', () => {
    expect(weeklyResetLabel(week, 'anchored', NOW)).toMatch(/^Reset /)
  })
})

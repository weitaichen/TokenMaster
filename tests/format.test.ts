import { describe, expect, it } from 'vitest'
import {
  formatCompact,
  formatCountdown,
  formatElapsed,
  formatPercent,
  formatResetAt,
  usageLevel,
} from '../src/renderer/format.js'

describe('formatElapsed', () => {
  it('uses seconds under a minute', () => {
    expect(formatElapsed(0)).toBe('0秒')
    expect(formatElapsed(42_000)).toBe('42秒')
    expect(formatElapsed(59_999)).toBe('59秒')
  })

  it('switches to minutes at one minute', () => {
    expect(formatElapsed(60_000)).toBe('1分')
    expect(formatElapsed(47 * 60_000)).toBe('47分')
  })

  it('switches to hours and pads the minutes', () => {
    expect(formatElapsed(60 * 60_000)).toBe('1時00分')
    expect(formatElapsed(65 * 60_000)).toBe('1時05分')
    expect(formatElapsed((3 * 60 + 8) * 60_000)).toBe('3時08分')
  })

  it('switches to days past 24 hours', () => {
    expect(formatElapsed(24 * 60 * 60_000)).toBe('1天0時')
    expect(formatElapsed((2 * 24 + 3) * 60 * 60_000)).toBe('2天3時')
  })

  it('refuses nonsense rather than rendering it', () => {
    expect(formatElapsed(-1)).toBe('—')
    expect(formatElapsed(Number.NaN)).toBe('—')
  })
})

describe('formatCompact', () => {
  it('scales through K, M and B', () => {
    expect(formatCompact(999)).toBe('999')
    expect(formatCompact(1_500)).toBe('1.50K')
    expect(formatCompact(42_096)).toBe('42.1K')
    expect(formatCompact(1_266_052_452)).toBe('1.27B')
  })
})

describe('usageLevel', () => {
  it('is green up to and including 50%', () => {
    expect(usageLevel(0)).toBe('ok')
    expect(usageLevel(0.34)).toBe('ok')
    expect(usageLevel(0.5)).toBe('ok')
  })

  it('is yellow above 50% and up to 75%', () => {
    expect(usageLevel(0.5001)).toBe('warn')
    expect(usageLevel(0.51)).toBe('warn')
    expect(usageLevel(0.75)).toBe('warn')
  })

  it('is red above 75%', () => {
    expect(usageLevel(0.7501)).toBe('danger')
    expect(usageLevel(0.9)).toBe('danger')
    expect(usageLevel(1)).toBe('danger')
    expect(usageLevel(2.5)).toBe('danger')
  })

  it('leaves no gap at either boundary', () => {
    // Walk across both thresholds; every step must land in some band, and the
    // bands must only ever escalate.
    const order = { ok: 0, warn: 1, danger: 2 } as const
    let previous = 0
    for (let pct = 0; pct <= 100; pct++) {
      const level = usageLevel(pct / 100)
      expect(order[level]).toBeGreaterThanOrEqual(previous)
      previous = order[level]
    }
    expect(previous).toBe(order.danger)
  })

  it('does not render a colour for a nonsense ratio', () => {
    expect(usageLevel(Number.NaN)).toBe('ok')
  })
})

describe('formatPercent', () => {
  it('rounds to whole percent', () => {
    expect(formatPercent(0.21)).toBe('21%')
    expect(formatPercent(0.435)).toBe('44%')
  })

  it('shows a dash rather than NaN', () => {
    expect(formatPercent(Number.NaN)).toBe('—')
  })
})

describe('formatCountdown', () => {
  it('reports days, hours and minutes', () => {
    expect(formatCountdown(90 * 60_000)).toBe('1 小時 30 分')
    expect(formatCountdown(25 * 60 * 60_000)).toBe('1 天 1 小時')
    expect(formatCountdown(5 * 60_000)).toBe('5 分')
  })

  it('says already reset at or below zero', () => {
    expect(formatCountdown(0)).toBe('已重置')
    expect(formatCountdown(-1000)).toBe('已重置')
  })
})

describe('formatResetAt', () => {
  const now = new Date(2026, 7, 5, 16, 0, 0).getTime()

  it('says today for an instant later the same day', () => {
    const at = new Date(2026, 7, 5, 18, 31, 0).getTime()
    expect(formatResetAt(at, now)).toBe('今天 18:31')
  })

  it('says tomorrow across midnight even when only hours away', () => {
    const at = new Date(2026, 7, 6, 1, 5, 0).getTime()
    expect(formatResetAt(at, now)).toBe('明天 01:05')
  })

  it('carries the date and weekday further out', () => {
    const at = new Date(2026, 7, 10, 0, 0, 0).getTime()
    expect(formatResetAt(at, now)).toBe('8/10 (一) 00:00')
  })
})

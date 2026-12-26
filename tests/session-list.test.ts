import { describe, expect, it } from 'vitest'
import { COLLAPSED_SESSION_ROWS, sessionListView, sessionRowView, sessionsHeading } from '../src/renderer/session-list.js'
import type { SessionMeta } from '../src/shared/ipc.js'

const NOW = Date.UTC(2026, 9, 15, 6, 0, 0)
const MIN = 60_000

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: 's',
    provider: 'claude',
    title: 'Token 追蹤器',
    project: 'TokenTrainer',
    lastActivityTs: NOW - 10_000,
    startedAt: NOW - 12 * MIN,
    turnState: 'working',
    ...overrides,
  }
}

describe('sessionRowView', () => {
  it('draws a question to the user yellow, timed from when it was asked, and keeps it', () => {
    const row = sessionRowView(meta({ askingSince: NOW - 3 * MIN }), NOW)
    expect(row).toMatchObject({ className: 'asking', side: '等回覆 3分', dismissible: false })
    expect(row.tooltip).toContain('等你回覆')
  })

  it('says so when what it waits for is the user allowing something', () => {
    const row = sessionRowView(meta({ askingSince: NOW - 2 * MIN, waitingForPermission: true }), NOW)
    expect(row).toMatchObject({ className: 'asking', side: '等授權 2分', dismissible: false })
    expect(row.tooltip).toContain('等你按 Allow')
  })

  it('names the CLI that is waiting', () => {
    expect(sessionRowView(meta({ provider: 'codex', askingSince: NOW - MIN }), NOW).tooltip).toContain('Codex 在等你回覆')
    expect(sessionRowView(meta({ askingSince: NOW - MIN }), NOW).tooltip).toContain('Claude 在等你回覆')
  })

  it('draws background work blue, with how many tasks are still out', () => {
    const row = sessionRowView(meta({ turnState: 'finished', backgroundSeenAt: [NOW - MIN, NOW - 2 * MIN] }), NOW)
    expect(row).toMatchObject({ className: 'background', side: 'TokenTrainer · 等背景 2', dismissible: false })
    expect(row.tooltip).toContain('2 個背景工作')
  })

  it('draws a working session green with its project and run time', () => {
    expect(sessionRowView(meta(), NOW)).toMatchObject({ className: 'running', side: 'TokenTrainer · 12分', dismissible: false })
  })

  it('draws finished work as a clearable row', () => {
    expect(sessionRowView(meta({ turnState: 'finished', lastActivityTs: NOW - 4 * MIN }), NOW)).toMatchObject({
      className: 'stopped',
      side: '完成 4分',
      dismissible: true,
    })
  })
})

describe('sessionsHeading', () => {
  it('counts what is running, and calls out questions waiting on the user', () => {
    const list = [
      meta({ sessionId: 'a', askingSince: NOW - MIN }),
      meta({ sessionId: 'b' }),
      meta({ sessionId: 'c', turnState: 'finished', backgroundSeenAt: [NOW - MIN] }),
      meta({ sessionId: 'd', turnState: 'finished' }),
    ]
    expect(sessionsHeading(list, NOW)).toBe('執行中 2 / 4 · 待回覆 1')
  })

  it('leaves the question count out when there is none', () => {
    expect(sessionsHeading([meta()], NOW)).toBe('執行中 1 / 1')
    expect(sessionsHeading([], NOW)).toBe('尚無執行中的對話')
  })
})

const many = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`)

describe('sessionListView', () => {
  it('shows the first four, with a way to see the rest', () => {
    const view = sessionListView(many(7), false)

    expect(view.rows).toEqual(['s0', 's1', 's2', 's3'])
    expect(view.toggle).toBe('▾ 還有 3 個，全部展開')
  })

  it('shows every session once expanded, with a way back to four', () => {
    const view = sessionListView(many(7), true)

    expect(view.rows).toHaveLength(7)
    expect(view.toggle).toBe(`▴ 收合為 ${COLLAPSED_SESSION_ROWS} 項`)
  })

  it('offers no toggle when everything already fits', () => {
    // Expanded or not makes no difference at four or fewer, so a control that
    // does nothing would only be noise.
    expect(sessionListView(many(4), false)).toEqual({ rows: many(4), toggle: null })
    expect(sessionListView(many(4), true)).toEqual({ rows: many(4), toggle: null })
  })
})

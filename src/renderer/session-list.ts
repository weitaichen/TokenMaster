import {
  pendingBackground,
  sessionStatus,
  type SessionMeta,
  type SessionStatus,
} from '../shared/ipc.js'
import { formatElapsed } from './format.js'

/**
 * How many conversations the panel lists before folding the rest away.
 *
 * Folded by default so a busy day does not stretch the panel up the screen;
 * the toggle under the list shows everything when the user wants it.
 */
export const COLLAPSED_SESSION_ROWS = 4

export interface SessionListView<T> {
  rows: T[]
  /** Label for the expand/collapse control, or null when everything fits. */
  toggle: string | null
}

export function sessionListView<T>(sessions: readonly T[], expanded: boolean): SessionListView<T> {
  if (sessions.length <= COLLAPSED_SESSION_ROWS) return { rows: [...sessions], toggle: null }
  if (expanded) return { rows: [...sessions], toggle: `▴ 收合為 ${COLLAPSED_SESSION_ROWS} 項` }
  return {
    rows: sessions.slice(0, COLLAPSED_SESSION_ROWS),
    toggle: `▾ 還有 ${sessions.length - COLLAPSED_SESSION_ROWS} 個，全部展開`,
  }
}

/** Row class per status; the class also picks the dot's colour. */
const ROW_CLASS: Record<SessionStatus, string> = {
  asking: 'asking',
  working: 'running',
  background: 'background',
  finished: 'stopped',
  stopped: 'stopped',
}

export interface SessionRowView {
  status: SessionStatus
  className: string
  /** The short label on the right of the row. */
  side: string
  tooltip: string
  /** Only finished and stopped rows can be clicked away. */
  dismissible: boolean
}

/** What one row in the running list says. */
export function sessionRowView(session: SessionMeta, now: number): SessionRowView {
  const status = sessionStatus(session, now)
  const title = session.title ?? session.sessionId
  const project = session.project ?? ''
  const prefix = session.project ? `${session.project} · ` : ''
  const ran = formatElapsed(now - session.startedAt)

  const view = (side: string, tooltip: string): SessionRowView => ({
    status,
    className: ROW_CLASS[status],
    side,
    tooltip: `${title}\n${project}\n${tooltip}`,
    dismissible: status === 'finished' || status === 'stopped',
  })

  switch (status) {
    case 'asking': {
      const waited = formatElapsed(now - (session.askingSince ?? now))
      const who = session.provider === 'codex' ? 'Codex' : 'Claude'
      if (session.waitingForPermission) return view(`等授權 ${waited}`, `${who} 在等你按 Allow，已等 ${waited}`)
      return view(`等回覆 ${waited}`, `${who} 在等你回覆，已等 ${waited}`)
    }
    case 'background': {
      const out = pendingBackground(session, now)
      return view(`${prefix}等背景 ${out}`, `回合已結束，等 ${out} 個背景工作回報`)
    }
    case 'working':
      return view(`${prefix}${ran}`, `執行中，已跑 ${ran}`)
    default: {
      const ended = session.turnState === 'finished' ? '完成' : '停止'
      const state = session.turnState === 'finished' ? '已完成回合，等待輸入' : '已停止'
      return view(`${ended} ${formatElapsed(now - session.lastActivityTs)}`, `共跑了 ${ran}，${state} — 點擊移除`)
    }
  }
}

/** The line above the list: what is running, and what is waiting on the user. */
export function sessionsHeading(sessions: readonly SessionMeta[], now: number): string {
  if (sessions.length === 0) return '尚無執行中的對話'
  const statuses = sessions.map((s) => sessionStatus(s, now))
  const running = statuses.filter((s) => s === 'working' || s === 'background').length
  const asking = statuses.filter((s) => s === 'asking').length
  const base = `執行中 ${running} / ${sessions.length}`
  return asking > 0 ? `${base} · 待回覆 ${asking}` : base
}

import type { WeeklyMode } from '../core/blocks.js'
import { formatRealm, realmFor } from '../core/realm.js'
import type { ProviderId } from '../core/types.js'
import { describeInstant } from '../core/reset-time.js'
import type {
  AppSnapshot,
  CalibrationInput,
  CharacterPack,
  FetchUsageResult,
  ProviderView,
  SessionMeta,
} from '../shared/ipc.js'
import {
  describeFetch,
  formatCompact,
  formatPercent,
  formatReported,
  formatResetAt,
  usageLevel,
  weeklyResetLabel,
} from './format.js'
import { sessionListView, sessionRowView, sessionsHeading } from './session-list.js'

export interface PanelCallbacks {
  onRename(name: string): void
  onClose(): void
  /** Grants keyboard focus for a rename or for the settings form; see main/index.ts. */
  onFocusableChange(focusable: boolean): void
  onDismissSession(sessionId: string): void
  onApplyCalibration(input: CalibrationInput): void
  /** Asks the main process to query the provider. Never throws. */
  onFetchUsage(): Promise<FetchUsageResult>
}

/** An expanded list never shrinks below this to fit the window, so a few rows
 *  always show even when there is barely room for the panel at all. */
const MIN_SESSION_LIST_PX = 60

/**
 * The status panel above the pet's head.
 *
 * Switching provider and character lives on the pet's right-click menu, not
 * here — the panel has no room, and a native menu is where users look for that
 * kind of choice.
 */
export class StatusPanel {
  private readonly root: HTMLElement
  private editing = false
  private configuring = false
  /** Whether the running list shows every conversation or only the first few. */
  private sessionsExpanded = false
  private currentName = ''
  /** Kept so the settings form can pre-fill from the windows currently in effect. */
  private lastSnapshot: AppSnapshot | null = null

  constructor(container: HTMLElement, private readonly callbacks: PanelCallbacks) {
    this.root = container
    this.root.innerHTML = TEMPLATE
    this.wireInteractions()
  }

  private q<T extends Element>(selector: string): T {
    return this.root.querySelector<T>(selector)!
  }

  private wireInteractions(): void {
    this.q<HTMLElement>('.close-button').addEventListener('click', (event) => {
      event.stopPropagation()
      this.callbacks.onClose()
    })

    const nameEl = this.q<HTMLElement>('.name')
    const input = this.q<HTMLInputElement>('.name-input')

    nameEl.addEventListener('click', (event) => {
      event.stopPropagation()
      this.beginRename()
    })

    input.addEventListener('click', (event) => event.stopPropagation())
    input.addEventListener('keydown', (event) => {
      event.stopPropagation()
      if (event.key === 'Enter') input.blur()
      if (event.key === 'Escape') {
        input.value = this.currentName
        input.blur()
      }
    })
    input.addEventListener('blur', () => this.commitRename())

    this.q<HTMLElement>('.settings-button').addEventListener('click', (event) => {
      event.stopPropagation()
      this.openSettings()
    })
    this.q<HTMLElement>('.settings-cancel').addEventListener('click', (event) => {
      event.stopPropagation()
      this.closeSettings()
    })
    this.q<HTMLElement>('.settings-save').addEventListener('click', (event) => {
      event.stopPropagation()
      this.commitSettings()
    })
    this.q<HTMLElement>('.settings-fetch-button').addEventListener('click', (event) => {
      event.stopPropagation()
      void this.fetchFromProvider()
    })
    this.q<HTMLElement>('.session-toggle').addEventListener('click', (event) => {
      event.stopPropagation()
      this.sessionsExpanded = !this.sessionsExpanded
      // Redrawn at once rather than on the next snapshot, a second away.
      if (this.lastSnapshot) this.renderSessions(this.lastSnapshot)
    })

    // Keystrokes inside the form must not reach the pet's handlers, and Enter
    // and Escape are the shortcuts people reach for without thinking.
    for (const field of this.root.querySelectorAll<HTMLElement>('.settings-form input, .settings-form select')) {
      field.addEventListener('click', (event) => event.stopPropagation())
      field.addEventListener('keydown', (event) => {
        event.stopPropagation()
        if (event.key === 'Enter') this.commitSettings()
        if (event.key === 'Escape') this.closeSettings()
      })
    }
  }

  /* ── Settings form ──────────────────────────────────────────────────────
     Opens over the bars rather than beside them: the panel sits above the pet's
     head and has no room for both, and the numbers being corrected are the ones
     the bars are drawn from anyway. */

  private openSettings(): void {
    if (this.configuring) return
    this.configuring = true
    this.root.classList.add('configuring')
    this.prefillSettings()
    // A note left over from an earlier press would read as the answer to the
    // next one.
    const note = this.q<HTMLElement>('.settings-fetch-note')
    note.className = 'settings-fetch-note'
    note.textContent = ''

    this.callbacks.onFocusableChange(true)
    requestAnimationFrame(() => this.q<HTMLInputElement>('.in-session-reset').focus())
  }

  private closeSettings(): void {
    if (!this.configuring) return
    this.configuring = false
    this.root.classList.remove('configuring')
    // The form hid the list; measured while hidden, it would not fit on return.
    this.fitSessions()
    this.callbacks.onFocusableChange(false)
  }

  /**
   * Shows the reset times currently in effect, so the form opens describing
   * reality and an unchanged save is a no-op. Percentages start blank: the last
   * one entered is already baked into the ceiling, and re-showing it would
   * invite re-applying a stale reading. Their placeholders carry what the app
   * currently believes, which is the number the user is comparing against.
   */
  private prefillSettings(): void {
    const snapshot = this.lastSnapshot
    const view = snapshot?.providers.find((p) => p.provider === snapshot.activeProvider)

    // Blank when no session is running: a time left over from an earlier look
    // would otherwise be submitted by 套用 and override the real window.
    const sessionEnd = view?.reportedSession?.resetsAt ?? view?.fiveHour?.end ?? null
    this.q<HTMLInputElement>('.in-session-reset').value = sessionEnd !== null ? describeInstant(sessionEnd).time : ''

    const weeklyEnd = view?.reportedWeekly?.resetsAt ?? view?.weekly.end ?? null
    if (weeklyEnd !== null) {
      const { day, time } = describeInstant(weeklyEnd)
      this.q<HTMLSelectElement>('.in-weekly-day').value = String(day)
      this.q<HTMLInputElement>('.in-weekly-reset').value = time
    }

    const sessionPct = this.q<HTMLInputElement>('.in-session-pct')
    const weeklyPct = this.q<HTMLInputElement>('.in-weekly-pct')
    sessionPct.value = ''
    weeklyPct.value = ''
    sessionPct.placeholder = view?.fiveHour ? formatPercent(view.fiveHour.ratio).replace('%', '') : '—'
    weeklyPct.placeholder = view ? formatPercent(view.weekly.ratio).replace('%', '') : '—'
  }

  /**
   * Reads the provider's own usage endpoint.
   *
   * The bars switch to the reading at once — the main process anchors them to
   * it. The form is filled too, but ceilings and windows still change only when
   * 套用 is pressed: those rewrite the user's calibration, and the user should
   * see what came back before that happens.
   */
  private async fetchFromProvider(): Promise<void> {
    const button = this.q<HTMLButtonElement>('.settings-fetch-button')
    const note = this.q<HTMLElement>('.settings-fetch-note')
    if (button.disabled) return

    button.disabled = true
    note.className = 'settings-fetch-note'
    note.textContent = '讀取中…'

    let result: FetchUsageResult
    try {
      result = await this.callbacks.onFetchUsage()
    } catch {
      // A rejected call must still answer and re-enable the button; one left
      // disabled ignores every later press without a word.
      result = { ok: false, detail: '讀取失敗,請再按一次' }
    } finally {
      button.disabled = false
    }

    const described = describeFetch(result, Date.now())
    note.className = `settings-fetch-note ${described.tone}`
    note.textContent = described.text
    if (!result.ok) return

    const { session, weekly } = result.usage
    if (session) {
      // No reset means no session is running. A time left in the field from an
      // earlier look would contradict that, and 套用 would apply it.
      this.q<HTMLInputElement>('.in-session-reset').value =
        session.resetsAt !== null ? describeInstant(session.resetsAt).time : ''
      this.q<HTMLInputElement>('.in-session-pct').value = session.percent > 0 ? String(session.percent) : ''
    }
    if (weekly) {
      if (weekly.resetsAt !== null) {
        const { day, time } = describeInstant(weekly.resetsAt)
        this.q<HTMLSelectElement>('.in-weekly-day').value = String(day)
        this.q<HTMLInputElement>('.in-weekly-reset').value = time
      }
      this.q<HTMLInputElement>('.in-weekly-pct').value = weekly.percent > 0 ? String(weekly.percent) : ''
    }
  }

  private commitSettings(): void {
    if (!this.configuring) return

    const weeklyDay = Number(this.q<HTMLSelectElement>('.in-weekly-day').value)
    const input: CalibrationInput = {
      sessionResetAt: textOrNull(this.q<HTMLInputElement>('.in-session-reset')),
      weeklyResetDay: Number.isInteger(weeklyDay) ? weeklyDay : null,
      weeklyResetAt: textOrNull(this.q<HTMLInputElement>('.in-weekly-reset')),
      sessionPercent: percentOrNull(this.q<HTMLInputElement>('.in-session-pct')),
      weeklyPercent: percentOrNull(this.q<HTMLInputElement>('.in-weekly-pct')),
    }

    this.closeSettings()
    this.callbacks.onApplyCalibration(input)
  }

  private beginRename(): void {
    if (this.editing) return
    this.editing = true
    const input = this.q<HTMLInputElement>('.name-input')
    input.value = this.currentName
    this.root.classList.add('renaming')

    // The window has to become focusable before the field can take keystrokes.
    // Focusing on the next frame gives the main process time to apply it.
    this.callbacks.onFocusableChange(true)
    requestAnimationFrame(() => {
      input.focus()
      input.select()
    })
  }

  private commitRename(): void {
    if (!this.editing) return
    this.editing = false
    this.root.classList.remove('renaming')

    const next = this.q<HTMLInputElement>('.name-input').value.trim()
    // An empty name would leave nothing to click on to rename it again.
    if (next.length > 0 && next !== this.currentName) this.callbacks.onRename(next)

    this.callbacks.onFocusableChange(false)
  }

  setVisible(visible: boolean): void {
    this.root.classList.toggle('hidden', !visible)
    if (!visible && this.editing) this.commitRename()
    // A form left open behind a hidden panel would still hold keyboard focus,
    // so the window would stay focusable with nothing on screen to explain it.
    if (!visible) this.closeSettings()
  }

  get visible(): boolean {
    return !this.root.classList.contains('hidden')
  }

  render(snapshot: AppSnapshot, displayName: string, weeklyMode: WeeklyMode): void {
    this.lastSnapshot = snapshot
    const view = snapshot.providers.find((p) => p.provider === snapshot.activeProvider)
    if (!view) return

    // Never overwrite the field the user is typing into.
    this.currentName = displayName
    if (!this.editing) this.q<HTMLElement>('.name').textContent = displayName

    // Rank comes from every provider combined — one pet, one cultivation total.
    const realm = realmFor(snapshot.totalLifetimeWeighted)
    this.q<HTMLElement>('.realm').textContent = formatRealm(realm)
    this.q<HTMLElement>('.realm-bar-fill').style.width = `${(realm.progress * 100).toFixed(1)}%`
    this.q<HTMLElement>('.realm-bar').title = realm.maxed
      ? '已達 化神 LV10，修為圓滿'
      : `距離下一級還需 ${formatCompact(realm.remaining)}`

    this.q<HTMLElement>('.source').textContent = view.displayName

    if (view.detect.status !== 'ready') {
      this.root.classList.add('unavailable')
      this.q<HTMLElement>('.notice').textContent =
        view.detect.status === 'not-installed' ? `${view.displayName} 未安裝` : `${view.displayName} 尚無資料`
      this.q<HTMLElement>('.notice').title = view.detect.detail
    } else {
      this.root.classList.remove('unavailable')
      // Staleness outranks the scanning message: it means the numbers on screen
      // are estimates, which the user needs to know before reading them.
      const notice = this.q<HTMLElement>('.notice')
      if (view.calibrationStale) {
        notice.textContent = '校準與目前視窗設定不符，已改用估算值'
        notice.title = '額度上限是對著另一組視窗解出來的，請重新填入 /usage 的百分比與重置時間'
        notice.classList.add('warn')
      } else {
        notice.textContent = snapshot.backfilling ? '正在掃描歷史紀錄…' : ''
        notice.title = ''
        notice.classList.remove('warn')
      }
      this.renderBars(view, weeklyMode, snapshot.now)
    }

    this.renderSessions(snapshot)
    this.q<HTMLElement>('.lifetime').textContent = `修為 ${formatCompact(snapshot.totalLifetimeWeighted)}`
    this.q<HTMLElement>('.lifetime').title = '所有來源累計的加權 token'
  }

  private renderBars(view: ProviderView, weeklyMode: WeeklyMode, now: number): void {
    // Once a provider publishes any quota of its own, only the buckets it
    // actually has are shown. Codex Pro, for instance, has a weekly limit and
    // no session limit — drawing an estimated session bar there would invent a
    // limit that does not exist.
    const reportsQuota = view.reportedSession !== null || view.reportedWeekly !== null
    this.root.classList.toggle('hide-session-bar', reportsQuota && view.reportedSession === null)
    this.root.classList.toggle('hide-weekly-bar', reportsQuota && view.reportedWeekly === null)

    // A provider that publishes its own quota beats anything estimated here, so
    // it wins outright and the panel says so.
    if (view.reportedSession) {
      const q = view.reportedSession
      setBar(this.root, 'hp', q.usedPercent / 100, true)
      this.q<HTMLElement>('.hp-reset').textContent = `Reset ${formatResetAt(q.resetsAt, now)}`
      this.q<HTMLElement>('.hp-detail').textContent = `官方回報 · ${describeWindow(q.windowMinutes)}`
    } else {
      const session = view.fiveHour
      setBar(this.root, 'hp', session ? session.ratio : 0, session !== null)
      this.q<HTMLElement>('.hp-reset').textContent = session
        ? `Reset ${formatResetAt(session.end, now)}`
        : '本時段尚未使用'
      this.q<HTMLElement>('.hp-detail').textContent = !session
        ? ''
        : session.reported
          ? formatReported(session.reported)
          : `${formatCompact(session.weighted)} / ${formatCompact(session.limit)}`
    }

    if (view.reportedWeekly) {
      const q = view.reportedWeekly
      setBar(this.root, 'mp', q.usedPercent / 100, true)
      this.q<HTMLElement>('.mp-reset').textContent = `Reset ${formatResetAt(q.resetsAt, now)}`
      this.q<HTMLElement>('.mp-detail').textContent = `官方回報 · ${describeWindow(q.windowMinutes)}`
      return
    }

    const weekly = view.weekly
    setBar(this.root, 'mp', weekly.ratio, true)
    this.q<HTMLElement>('.mp-reset').textContent = weeklyResetLabel(weekly, weeklyMode, now)
    this.q<HTMLElement>('.mp-detail').textContent = weekly.reported
      ? formatReported(weekly.reported)
      : `${formatCompact(weekly.weighted)} / ${formatCompact(weekly.limit)}`

  }

  /**
   * Every conversation seen running. Ones that have gone quiet are kept and
   * outlined in red rather than removed, so finishing while you were looking
   * elsewhere still registers; clicking one clears it.
   */
  private renderSessions(snapshot: AppSnapshot): void {
    const host = this.q<HTMLElement>('.sessions')
    const heading = this.q<HTMLElement>('.sessions-heading')
    const toggle = this.q<HTMLElement>('.session-toggle')
    // Rows are rebuilt every second; without this an expanded list being
    // scrolled would jump back to the top on every tick.
    const scrollTop = host.scrollTop
    host.innerHTML = ''

    // Already ordered by the tracker: questions to the user first, then
    // finished work, then whatever is still going.
    const sessions = snapshot.sessions
    const view = sessionListView(sessions, this.sessionsExpanded)

    heading.textContent = sessionsHeading(sessions, snapshot.now)
    for (const session of view.rows) host.appendChild(this.sessionRow(session, snapshot.now))
    toggle.hidden = view.toggle === null
    toggle.textContent = view.toggle ?? ''

    this.fitSessions()
    host.scrollTop = scrollTop
  }

  /**
   * Keeps an expanded list inside the window.
   *
   * The window has a fixed height and the panel grows upward from the pet, so a
   * long list would push the top of the panel — name, gauges, close button —
   * past the top of the window, where it is clipped and cannot be scrolled
   * back. The list gives up exactly that much height and scrolls instead.
   */
  private fitSessions(): void {
    const host = this.q<HTMLElement>('.sessions')
    host.style.maxHeight = ''
    if (!this.sessionsExpanded) return
    // offsetTop rather than the bounding box: the hidden panel's slide-in
    // transform would otherwise skew the measurement.
    const overflow = -this.root.offsetTop
    if (overflow > 0) host.style.maxHeight = `${Math.max(MIN_SESSION_LIST_PX, host.offsetHeight - overflow)}px`
  }

  private sessionRow(session: SessionMeta, now: number): HTMLElement {
    const view = sessionRowView(session, now)

    const row = document.createElement('div')
    row.className = `session-row ${view.className}`
    row.title = view.tooltip

    const dot = document.createElement('span')
    dot.className = 'session-dot'

    const text = document.createElement('span')
    text.className = 'session-text'
    text.textContent = session.title ?? '(未命名對話)'

    const meta = document.createElement('span')
    meta.className = 'session-side'
    meta.textContent = view.side

    row.append(dot, text, meta)

    // Only finished and stopped rows are dismissible; clearing a running one
    // would just make it reappear on the next token, and clearing a question
    // would hide the one row that needs the user.
    if (view.dismissible) {
      row.addEventListener('click', (event) => {
        event.stopPropagation()
        this.callbacks.onDismissSession(session.sessionId)
      })
    }

    return row
  }
}

/** An untouched field means "leave this alone", not "set it to empty". */
function textOrNull(input: HTMLInputElement): string | null {
  const value = input.value.trim()
  return value.length > 0 ? value : null
}

/**
 * A percentage, or null for anything that cannot be solved against.
 *
 * Zero is rejected along with the out-of-range values: a ceiling solved from 0%
 * would be a division by zero, and "I have used none of it" carries no
 * information about how large the quota is.
 */
function percentOrNull(input: HTMLInputElement): number | null {
  const value = input.value.trim()
  if (value.length === 0) return null

  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100) return null
  return parsed
}

/** "10080 minutes" means nothing to a reader; "7 天" does. */
function describeWindow(minutes: number): string {
  if (minutes >= 24 * 60) {
    const days = Math.round(minutes / (24 * 60))
    return `${days} 天週期`
  }
  if (minutes >= 60) return `${Math.round(minutes / 60)} 小時週期`
  return `${Math.round(minutes)} 分鐘週期`
}

function setBar(root: HTMLElement, kind: 'hp' | 'mp', ratio: number, active: boolean): void {
  const clamped = Math.max(0, Math.min(1, ratio))
  const level = usageLevel(ratio)

  const fill = root.querySelector<HTMLElement>(`.${kind}-fill`)!
  fill.style.width = `${(clamped * 100).toFixed(1)}%`
  // Both bars share one colour scale, so a glance reads as severity rather than
  // as "which bar is this".
  fill.classList.toggle('level-ok', active && level === 'ok')
  fill.classList.toggle('level-warn', active && level === 'warn')
  fill.classList.toggle('level-danger', active && level === 'danger')
  // Past 100% a calibrated ceiling is being beaten rather than a real lockout
  // hit — striped, so it reads as "new record", not "locked out".
  fill.classList.toggle('over', ratio > 1)
  fill.classList.toggle('idle', !active)

  const pct = root.querySelector<HTMLElement>(`.${kind}-pct`)!
  pct.textContent = active ? formatPercent(ratio) : '—'
  // The number carries the same colour, so the reading survives a glance that
  // never reaches the bar.
  pct.classList.toggle('level-ok', active && level === 'ok')
  pct.classList.toggle('level-warn', active && level === 'warn')
  pct.classList.toggle('level-danger', active && level === 'danger')
}

const WEEKDAYS = ['週日', '週一', '週二', '週三', '週四', '週五', '週六']

const TEMPLATE = `
<div class="panel">
  <button class="close-button" type="button" title="關閉 TokenTrainer" aria-label="關閉">×</button>
  <button class="settings-button" type="button" title="校準額度上限與重置時間" aria-label="設定">⚙</button>

  <div class="settings-form">
    <div class="settings-title">校準設定</div>

    <label class="field">
      <span class="field-label">Session 重置時間</span>
      <input class="in-session-reset" type="time" step="60" />
    </label>
    <label class="field">
      <span class="field-label">Session 已使用</span>
      <span class="field-pct"><input class="in-session-pct" type="number" min="1" max="100" step="1" />%</span>
    </label>

    <label class="field">
      <span class="field-label">Weekly 重置日</span>
      <select class="in-weekly-day">
        ${WEEKDAYS.map((label, day) => `<option value="${day}">${label}</option>`).join('')}
      </select>
    </label>
    <label class="field">
      <span class="field-label">Weekly 重置時間</span>
      <input class="in-weekly-reset" type="time" step="60" />
    </label>
    <label class="field">
      <span class="field-label">Weekly 已使用</span>
      <span class="field-pct"><input class="in-weekly-pct" type="number" min="1" max="100" step="1" />%</span>
    </label>

    <div class="settings-fetch">
      <button class="settings-fetch-button" type="button">從 Claude 取得精準數字</button>
      <span class="settings-fetch-note"></span>
    </div>

    <div class="settings-hint">填入 /usage 顯示的百分比，上限自動換算。留空則不更動。</div>
    <div class="settings-actions">
      <button class="settings-cancel" type="button">取消</button>
      <button class="settings-save" type="button">套用</button>
    </div>
  </div>

  <div class="panel-head">
    <span class="name" title="點擊改名">李逍遙</span>
    <input class="name-input" type="text" maxlength="16" spellcheck="false" />
    <span class="realm">練氣 · LV1</span>
  </div>
  <div class="realm-bar"><div class="realm-bar-fill"></div></div>

  <div class="notice"></div>

  <div class="stat stat-session">
    <div class="stat-top">
      <span class="stat-label">Current Session Limit</span>
      <span class="pct hp-pct">0%</span>
    </div>
    <div class="bar"><div class="bar-fill hp-fill"></div></div>
    <div class="stat-sub"><span class="hp-reset"></span><span class="hp-detail"></span></div>
  </div>

  <div class="stat stat-weekly">
    <div class="stat-top">
      <span class="stat-label">Weekly Limit</span>
      <span class="pct mp-pct">0%</span>
    </div>
    <div class="bar"><div class="bar-fill mp-fill"></div></div>
    <div class="stat-sub"><span class="mp-reset"></span><span class="mp-detail"></span></div>
  </div>

  <div class="session-block">
    <div class="sessions-heading"></div>
    <div class="sessions"></div>
    <div class="session-toggle" hidden></div>
  </div>

  <div class="panel-foot">
    <span class="source"></span>
    <span class="lifetime"></span>
  </div>
  <div class="panel-hint">右鍵可換來源 / 角色</div>
</div>
`

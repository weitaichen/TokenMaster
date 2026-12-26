import { BrowserWindow, screen } from 'electron'
import type { SessionAlert } from './session-alerts.js'

/** The list's own colours for these states: `--level-warn` and `--hp`. */
const FLASH_COLOR: Record<SessionAlert, string> = {
  asking: '#f2c744',
  finished: '#e83b46',
}

const PEAK_OPACITY = 0.45
const FADE_IN_MS = 120
const FADE_OUT_MS = 600
/** Clear screen before another flash may follow, so several conversations
 *  ending together read as separate pulses and never as strobing. */
const REST_MS = 500
const FRAME_MS = 16

function opacityAt(elapsedMs: number): number {
  if (elapsedMs < FADE_IN_MS) return PEAK_OPACITY * (elapsedMs / FADE_IN_MS)
  return Math.max(0, PEAK_OPACITY * (1 - (elapsedMs - FADE_IN_MS) / FADE_OUT_MS))
}

/**
 * Washes every display with a colour for a moment.
 *
 * One bare window per display, faded by window opacity. With no page loaded
 * they start no renderer, so they cost next to nothing while hidden. They are
 * kept rather than made per flash because making one holds the main thread for
 * hundreds of milliseconds — the thread the pet's mouse hook runs on, so every
 * flash would stutter the cursor across the desktop. Showing one takes a few
 * milliseconds and each opacity step under one.
 *
 * Never in the way: unfocusable, shown without activating, and clicks pass
 * through. Without `forward`, which would install a second mouse hook.
 */
export class ScreenFlash {
  private windows: BrowserWindow[] = []
  private timer: NodeJS.Timeout | null = null
  private next: SessionAlert | null = null

  /** Makes the windows while a pause is harmless; see trackMouseOnApproach. */
  prepare(): void {
    this.fitDisplays()
  }

  flash(alert: SessionAlert): void {
    if (this.timer) {
      // A question is the one that needs the user, so it is the one to keep.
      if (this.next !== 'asking') this.next = alert
      return
    }

    this.fitDisplays()
    for (const win of this.windows) {
      win.setBackgroundColor(FLASH_COLOR[alert])
      win.setOpacity(0)
      // Topmost windows order by whichever showed last, and something else may
      // have taken the front since this one last did.
      win.setAlwaysOnTop(true, 'screen-saver')
      win.showInactive()
    }

    const startedAt = Date.now()
    let hidden = false
    this.timer = setInterval(() => {
      const elapsed = Date.now() - startedAt
      const live = this.windows.filter((win) => !win.isDestroyed())
      if (elapsed < FADE_IN_MS + FADE_OUT_MS) {
        for (const win of live) win.setOpacity(opacityAt(elapsed))
        return
      }
      if (!hidden) {
        for (const win of live) win.hide()
        hidden = true
      }
      if (elapsed < FADE_IN_MS + FADE_OUT_MS + REST_MS) return

      if (this.timer) clearInterval(this.timer)
      this.timer = null
      const next = this.next
      this.next = null
      if (next) this.flash(next)
    }, FRAME_MS)
    this.timer.unref?.()
  }

  /** One window per display, as they are now: monitors come and go. */
  private fitDisplays(): void {
    this.windows = this.windows.filter((win) => !win.isDestroyed())
    const displays = screen.getAllDisplays()
    while (this.windows.length < displays.length) this.windows.push(createFlashWindow())
    for (const extra of this.windows.splice(displays.length)) extra.destroy()
    displays.forEach((display, i) => this.windows[i]!.setBounds(display.bounds))
  }
}

function createFlashWindow(): BrowserWindow {
  const win = new BrowserWindow({
    frame: false,
    // Without it Windows keeps a resize border and rounds the corners.
    thickFrame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    focusable: false,
    show: false,
    backgroundColor: FLASH_COLOR.finished,
  })
  win.setIgnoreMouseEvents(true)
  return win
}

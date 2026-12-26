import { join } from 'node:path'
import { BrowserWindow, screen } from 'electron'

export interface PetWindowOptions {
  width: number
  height: number
  position: { x: number; y: number } | null
  preloadPath: string
  rendererUrl: string | undefined
  rendererFile: string
}

/**
 * The pet window.
 *
 * Two Windows-specific constraints shape this config:
 *
 *   - `transparent` and `resizable` cannot both be true; enabling resize makes
 *     the transparency stop working. The window is therefore fixed-size and
 *     the pet is scaled in CSS instead.
 *   - The window rectangle is larger than the visible character, so it is
 *     click-through (`setIgnoreMouseEvents(true, { forward: true })`). Forward
 *     keeps mouse-move events flowing to the renderer, which is what lets it
 *     notice the cursor entering the sprite and ask for interactivity back.
 *     Without `forward` the window would be permanently inert.
 *
 * It starts click-through *without* forwarding, though; see
 * `trackMouseOnApproach` for why and when that is switched on.
 */
export function createPetWindow(options: PetWindowOptions): BrowserWindow {
  const position = options.position ?? defaultPosition(options.width, options.height)

  const win = new BrowserWindow({
    width: options.width,
    height: options.height,
    x: position.x,
    y: position.y,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    // Never take focus from the editor the user is actually working in.
    focusable: false,
    acceptFirstMouse: true,
    show: false,
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  // 'screen-saver' is the highest ordinary level, so the pet stays visible over
  // full-screen editors and browsers.
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.setIgnoreMouseEvents(true)

  if (options.rendererUrl) void win.loadURL(options.rendererUrl)
  else void win.loadFile(options.rendererFile)

  win.once('ready-to-show', () => win.showInactive())
  keepOnTop(win)

  return win
}

/** How often to look for the cursor while mouse tracking is held back. */
const APPROACH_POLL_MS = 100

/**
 * Starts forwarding mouse movement to the renderer, so hovering the pet works,
 * and returns the call that says startup's heavy lifting is done.
 *
 * Held back until then. On Windows, forwarding installs a low-level mouse hook on
 * the main thread, and from then on every mouse movement on the desktop waits for
 * that thread. Setting up the file watchers stalls it briefly, several times —
 * with the hook already in place, the cursor stuttered across the whole screen.
 *
 * But that setup takes a second or two only when the transcripts were read just
 * now. The first launch after a while took 9–14 s, measured, and for all of it the
 * pet was on screen and could not be touched. So reaching for it ends the wait:
 * asking where the cursor is needs no hook, and whoever is at the pet would
 * sooner have a little stutter than a pet that will not move.
 *
 * Only the first start counts. The renderer takes over from there, and starting
 * again under a user already at the pet would make the window click-through
 * while the renderer believes it is interactive.
 */
export function trackMouseOnApproach(win: BrowserWindow): () => void {
  let started = false
  const start = () => {
    if (started) return
    started = true
    clearInterval(timer)
    if (!win.isDestroyed()) win.setIgnoreMouseEvents(true, { forward: true })
  }
  const timer = setInterval(() => {
    if (win.isDestroyed()) return start()
    const { x, y } = screen.getCursorScreenPoint()
    const area = win.getBounds()
    if (x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height) start()
  }, APPROACH_POLL_MS)
  timer.unref?.()
  return start
}

/**
 * How often to reclaim the front of the always-on-top band.
 *
 * Three seconds is short enough that being covered is a blink rather than a
 * state, and long enough to be free: each tick is one `SetWindowPos` with no
 * move, no resize and no activation.
 */
const TOPMOST_REASSERT_MS = 3000

/**
 * Keeps the pet at the front of the topmost band.
 *
 * `alwaysOnTop` is not a ranking on Windows — the `level` argument is a macOS
 * concept, and all it does here is set `WS_EX_TOPMOST`. Every topmost window
 * shares one band and orders within it by whichever showed or activated most
 * recently, so any other always-on-top window that appears sits above the pet.
 *
 * Nothing brings it back on its own: the pet is deliberately unfocusable and
 * shows itself with `showInactive`, so it never activates and never reclaims
 * its place. Re-asserting periodically is what makes "always on top" mean what
 * the user reads it to mean. Measured: after a rival topmost window takes the
 * front, a plain re-assert moves the pet back above it.
 *
 * The cost is that the pet also climbs over other legitimately-topmost windows,
 * which is the behaviour a desktop pet is for.
 */
function keepOnTop(win: BrowserWindow): void {
  const timer = setInterval(() => {
    // Hidden windows have no z-order worth fighting over, and a destroyed one
    // would throw.
    if (win.isDestroyed() || !win.isVisible()) return
    win.setAlwaysOnTop(true, 'screen-saver')
  }, TOPMOST_REASSERT_MS)

  // Never hold the process open on this alone.
  timer.unref?.()
  win.once('closed', () => clearInterval(timer))
}

/**
 * Bottom-right of the display the cursor is on, clear of the taskbar.
 *
 * Deliberately not the "primary" display: on a multi-monitor setup Electron's
 * idea of primary is not necessarily the screen the user is working on, and a
 * pet that appears on the other monitor reads as the app having failed to
 * start. The cursor is the best available signal for where attention is.
 */
function defaultPosition(width: number, height: number): { x: number; y: number } {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const { workArea } = display
  return {
    x: Math.round(workArea.x + workArea.width - width - 24),
    y: Math.round(workArea.y + workArea.height - height - 24),
  }
}

/**
 * Keeps a restored position usable when the display layout has changed since
 * it was saved — an unplugged second monitor would otherwise strand the pet
 * off-screen with no way to reach it.
 */
export function clampToVisibleDisplay(
  position: { x: number; y: number },
  width: number,
  height: number,
): { x: number; y: number } {
  // A saved position can point at a monitor that has since been unplugged. If
  // no display actually contains it, fall back to a fresh default rather than
  // clamping to the edge of a screen the user is not looking at.
  const onSomeDisplay = screen.getAllDisplays().some((display) => {
    const a = display.workArea
    return (
      position.x + width > a.x &&
      position.x < a.x + a.width &&
      position.y + height > a.y &&
      position.y < a.y + a.height
    )
  })
  if (!onSomeDisplay) return defaultPosition(width, height)

  const area = screen.getDisplayNearestPoint({ x: position.x, y: position.y }).workArea

  // Require a slice of the window to remain grabbable inside the work area.
  const margin = 40
  return {
    x: Math.min(Math.max(position.x, area.x - width + margin), area.x + area.width - margin),
    y: Math.min(Math.max(position.y, area.y), area.y + area.height - margin),
  }
}

/**
 * Brings the pet onto the display the cursor is on, if it is not already there.
 *
 * Used when a second copy is launched: that copy quits on the single-instance
 * lock, so the running pet has to make itself findable — which is no help if it
 * is sitting on a monitor the user is not looking at.
 */
export function bringToCursorDisplay(win: BrowserWindow): void {
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const [x = 0, y = 0] = win.getPosition()
  const [width = 0, height = 0] = win.getSize()

  const alreadyThere =
    x + width > area.x && x < area.x + area.width && y + height > area.y && y < area.y + area.height

  if (!alreadyThere) {
    win.setPosition(
      Math.round(area.x + area.width - width - 24),
      Math.round(area.y + area.height - height - 24),
    )
  }

  win.showInactive()
  // Re-assert the level in case another always-on-top window has since claimed
  // the foreground.
  win.setAlwaysOnTop(true, 'screen-saver')
}

export function rendererEntry(): { url: string | undefined; file: string } {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  return {
    url: devUrl,
    file: join(import.meta.dirname, '../renderer/index.html'),
  }
}

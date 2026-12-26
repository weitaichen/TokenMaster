import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const cursor = vi.hoisted(() => ({ x: 0, y: 0 }))

vi.mock('electron', () => ({
  BrowserWindow: class {},
  screen: { getCursorScreenPoint: () => cursor },
}))

import type { BrowserWindow } from 'electron'
import { trackMouseOnApproach } from '../src/main/window.js'

function fakeWindow() {
  const win = {
    destroyed: false,
    isDestroyed: () => win.destroyed,
    getBounds: () => ({ x: 100, y: 100, width: 200, height: 200 }),
    setIgnoreMouseEvents: vi.fn(),
  }
  return win
}
const asWindow = (win: ReturnType<typeof fakeWindow>) => win as unknown as BrowserWindow

describe('trackMouseOnApproach', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    cursor.x = 0
    cursor.y = 0
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('holds the mouse hook back while the cursor stays away', () => {
    const win = fakeWindow()
    trackMouseOnApproach(asWindow(win))
    vi.advanceTimersByTime(30_000)
    expect(win.setIgnoreMouseEvents).not.toHaveBeenCalled()
  })

  it('starts as soon as the cursor reaches the window, with startup still going', () => {
    const win = fakeWindow()
    trackMouseOnApproach(asWindow(win))
    vi.advanceTimersByTime(1_000)

    cursor.x = 150
    cursor.y = 150
    vi.advanceTimersByTime(200)
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledTimes(1)
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledWith(true, { forward: true })
  })

  it('starts when startup finishes, if the cursor never came', () => {
    const win = fakeWindow()
    const startNow = trackMouseOnApproach(asWindow(win))
    vi.advanceTimersByTime(1_000)
    startNow()
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledTimes(1)
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledWith(true, { forward: true })

    // The looking stops with it.
    cursor.x = 150
    cursor.y = 150
    vi.advanceTimersByTime(1_000)
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledTimes(1)
  })

  it('does not start again when startup finishes under a user already at the pet', () => {
    // Doing so mid-hover or mid-drag would make the window click-through while
    // the renderer believes it is interactive, and the pet would stop responding.
    const win = fakeWindow()
    const startNow = trackMouseOnApproach(asWindow(win))
    cursor.x = 150
    cursor.y = 150
    vi.advanceTimersByTime(200)
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledTimes(1)

    startNow()
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledTimes(1)
  })

  it('leaves a closed window alone', () => {
    const win = fakeWindow()
    const startNow = trackMouseOnApproach(asWindow(win))
    win.destroyed = true
    cursor.x = 150
    cursor.y = 150
    vi.advanceTimersByTime(1_000)
    startNow()
    expect(win.setIgnoreMouseEvents).not.toHaveBeenCalled()
  })
})

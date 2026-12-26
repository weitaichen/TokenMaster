import { appendFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserWindow, Menu, app, crashReporter, ipcMain } from 'electron'
import { DEFAULT_WEEKLY_CONFIG, type WeeklyConfig } from '../core/blocks.js'
import { minutesUntilTimeOfDay, minutesUntilWeekly } from '../core/reset-time.js'
import { UsageStore } from '../core/store.js'
import type { ProviderId } from '../core/types.js'
import { ClaudeSource, claudeConfigDir } from '../sources/claude.js'
import { CodexSource } from '../sources/codex.js'
import { GeminiSource } from '../sources/gemini.js'
import type { TokenSource } from '../sources/TokenSource.js'
import {
  IPC,
  type AppSnapshot,
  type CalibrationInput,
  type CharacterNamePayload,
  type CharacterPack,
  type DragMovePayload,
  type FetchUsageResult,
  type GainEvent,
  type PetMode,
  type Settings,
} from '../shared/ipc.js'
import { loadCharacterPacks } from './characters.js'
import { ExitLog } from './exit-log.js'
import { buildMenu, type CharacterChoice, type MenuActions } from './menu.js'
import { resolveDataDir } from './paths.js'
import { anchorFrom, fetchUsage } from './usage-api.js'
import { ScreenFlash } from './screen-flash.js'
import type { SessionAlert } from './session-alerts.js'
import { SettingsStore } from './settings.js'
import { Tracker } from './tracker.js'
import { PetTray, openFolder } from './tray.js'
import {
  bringToCursorDisplay,
  clampToVisibleDisplay,
  createPetWindow,
  trackMouseOnApproach,
  rendererEntry,
} from './window.js'

/**
 * Fixed because a transparent window cannot also be resizable on Windows.
 *
 * Height has to cover the whole stack — panel, sprite, and the headroom the
 * "+N" rises through — because anything overflowing the window is clipped, not
 * scrolled. The panel is the tallest part at roughly 165px with both bars and
 * their reset lines.
 */
const WINDOW_WIDTH = 300
const WINDOW_HEIGHT = 470

// A second copy would double-count nothing (the store dedups) but would fight
// over the same state files and show two pets.
//
// `app.quit()` is asynchronous, so on its own it does not stop this module from
// continuing: the loser would still reach `bootstrap`, load settings, and write
// them back — clobbering whatever the running instance had. Everything below is
// therefore gated on actually holding the lock.
const isPrimaryInstance = app.requestSingleInstanceLock()
if (!isPrimaryInstance) app.quit()

let window: BrowserWindow | null = null
let tray: PetTray | null = null
let tracker: Tracker | null = null
let store: UsageStore | null = null
let settingsStore: SettingsStore | null = null
const screenFlash = new ScreenFlash()
let dragOrigin: { x: number; y: number } | null = null
let characterPacks: CharacterPack[] = []
let quitting = false
let exitLog: ExitLog | null = null
let exitReason = '程式要求結束'

function weeklyConfigFrom(settings: Settings): WeeklyConfig {
  return settings.weeklyMode === 'anchored'
    ? {
        mode: 'anchored',
        anchorDay: settings.weeklyAnchorDay,
        anchorHour: settings.weeklyAnchorHour,
        anchorMinute: settings.weeklyAnchorMinute ?? 0,
      }
    : DEFAULT_WEEKLY_CONFIG
}

/**
 * Starts recording how this run goes and ends.
 *
 * Crash reports go beside the usage data rather than to Electron's default under
 * %APPDATA%, for the same reason the data does: see `resolveDataDir`. They stay
 * on this PC.
 */
function startExitLog(dataDir: string): void {
  const crashDir = join(dataDir, 'crash-reports')
  app.setPath('crashDumps', crashDir)
  crashReporter.start({ uploadToServer: false })

  exitLog = new ExitLog({
    dir: dataDir,
    crashDir,
    version: app.getVersion(),
    vitals: () => {
      const system = process.getSystemMemoryInfo()
      const pet = app.getAppMetrics().reduce((sum, metric) => sum + metric.memory.workingSetSize, 0)
      return { petMb: pet / 1024, freeMb: system.free / 1024, allocatableMb: system.swapFree / 1024 }
    },
  })
  exitLog.start()

  app.on('quit', () => exitLog?.end(exitReason))

  // The helper processes can fail while the pet lives on, looking frozen or
  // blank. During an exit they all stop, which is not worth a line each.
  app.on('child-process-gone', (_event, details) => {
    if (quitting || details.reason === 'clean-exit') return
    exitLog?.note(`輔助程序中止：${details.name ?? details.type}（${details.reason}，代碼 ${details.exitCode}）`)
  })
  app.on('render-process-gone', (_event, _contents, details) => {
    if (quitting || details.reason === 'clean-exit') return
    exitLog?.note(`畫面程序中止（${details.reason}，代碼 ${details.exitCode}）`)
  })
  // Only listens in: Electron still shows its own error window.
  process.on('uncaughtExceptionMonitor', (error) => {
    exitLog?.note(`程式錯誤：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  })
}

async function bootstrap(): Promise<void> {
  const { dir: dataDir, source: dataDirSource } = await resolveDataDir()
  startExitLog(dataDir)
  const assetsDir = join(app.getAppPath(), 'assets')

  // Which directory the settings and calibration came from is the first thing
  // worth knowing when the numbers look wrong — a launch context that resolves
  // %APPDATA% differently silently produces a second, empty profile.
  //
  // Written to a file rather than stderr because the portable build runs as a
  // child of its own launcher, so console output never reaches whoever started
  // it.
  const diagnostic = (lines: string[]) => {
    const text = lines.join('\n') + '\n'
    console.error(text)
    void appendFile(join(tmpdir(), 'tokentrainer-startup.log'), text, 'utf8').catch(() => undefined)
  }

  diagnostic([
    `[${new Date().toISOString()}] starting`,
    `  dataDir  = ${dataDir}  (${dataDirSource})`,
    `  userData = ${app.getPath('userData')}`,
    `  name     = ${app.getName()}  packaged=${app.isPackaged}`,
    `  exe      = ${process.execPath}`,
  ])

  characterPacks = await loadCharacterPacks(assetsDir)

  settingsStore = new SettingsStore(dataDir)
  const settings = await settingsStore.load()
  const weightMode = settings.weightMode

  // Whether a state file was there to read at all, and how big it was. The
  // symptom of reading the wrong one is a plausible-looking set of defaults, not
  // an error, so "absent" has to be visible rather than inferred from the
  // numbers looking off.
  const statePath = join(dataDir, 'state.json')
  const existing = await stat(statePath).catch(() => null)
  diagnostic([
    existing
      ? `  file:     state.json bytes=${existing.size} mtime=${existing.mtime.toISOString()}`
      : '  file:     state.json ABSENT - will be created here',
  ])

  store = new UsageStore({ dir: dataDir, weightMode })
  await store.load(Date.now())
  // A phase learned from a previous calibration survives restarts.
  store.setSessionPhase(settings.sessionPhaseMs)

  // What was actually recovered, not just where it was looked for. A silent
  // fallback to defaults is exactly what makes the bars wrong, and it is
  // invisible from the path alone.
  const loaded = store.calibrationFor('claude')
  diagnostic([
    `  settings: weekly=${settings.weeklyMode} anchor=${settings.weeklyAnchorDay}/${settings.weeklyAnchorHour}:${settings.weeklyAnchorMinute} phase=${settings.sessionPhaseMs}`,
    `  store:    lifetime=${Math.round(store.lifetimeWeightedFor('claude'))}` +
      ` override5h=${loaded.override5h === null ? 'none' : Math.round(loaded.override5h)}` +
      ` overrideWeekly=${loaded.overrideWeekly === null ? 'none' : Math.round(loaded.overrideWeekly)}`,
    `  store:    signature=${loaded.windowSignature ?? 'none'} backfilled=${store.isBackfilled('claude')}`,
    `  store:    events=${store.eventsFor('claude').length}`,
  ])

  // Write the file out on a first run rather than waiting for something to
  // change. It is the user-visible evidence of where this copy keeps its data,
  // and on a portable build it is the thing they copy alongside the exe.
  if (!existing) await store.flush(true)

  // Readers are handed the offsets from the previous run so a restart resumes
  // where it stopped instead of re-reading every transcript.
  // Clamped: below a second the sweep would stat every transcript constantly,
  // and beyond five minutes a missed file-system event would go unnoticed for
  // long enough to look broken.
  const reconcileIntervalMs = Math.min(300, Math.max(1, settings.scanIntervalSeconds || 5)) * 1000

  const sources: TokenSource[] = [
    new ClaudeSource({
      offsets: store.offsetsFor('claude'),
      onOffsetsChanged: (offsets) => store?.setOffsets('claude', offsets),
      reconcileIntervalMs,
    }),
    new CodexSource({
      offsets: store.offsetsFor('codex'),
      onOffsetsChanged: (offsets) => store?.setOffsets('codex', offsets),
      reconcileIntervalMs,
    }),
    new GeminiSource({
      offsets: store.offsetsFor('gemini'),
      onOffsetsChanged: (offsets) => store?.setOffsets('gemini', offsets),
      reconcileIntervalMs,
    }),
  ]

  tracker = new Tracker({
    store,
    sources,
    weightMode,
    weeklyConfig: weeklyConfigFrom(settings),
    activeProvider: settings.activeProvider,
  })

  const entry = rendererEntry()
  const position = settings.windowPosition
    ? clampToVisibleDisplay(settings.windowPosition, WINDOW_WIDTH, WINDOW_HEIGHT)
    : null

  window = createPetWindow({
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    position,
    // electron-vite emits the preload as .mjs — Electron requires that
    // extension to load a preload as an ES module.
    preloadPath: join(import.meta.dirname, '../preload/index.mjs'),
    rendererUrl: entry.url,
    rendererFile: entry.file,
  })
  // Signing out or shutting down ends the process without a `quit`.
  window.on('session-end', () => exitLog?.end('Windows 登出或關機'))

  tray = new PetTray({
    iconPath: join(assetsDir, 'icon.png'),
    dataDir,
    characters: characterChoices(settings),
    activeCharacter: settings.character,
    petMode: settings.petMode,
    flashOnAlert: settings.flashOnAlert,
    ...menuActions(),
  })

  tracker.on('snapshot', (snapshot: AppSnapshot) => {
    window?.webContents.send(IPC.snapshot, snapshot)
    tray?.update(snapshot, settingsStore?.current.showBarsAlways ?? false)
  })

  tracker.on('gain', (gain: GainEvent) => {
    window?.webContents.send(IPC.gain, gain)
  })

  tracker.on('alert', (alert: SessionAlert) => {
    if (settingsStore?.current.flashOnAlert) screenFlash.flash(alert)
  })

  registerIpc()
  // Before mouse tracking can start: each of these windows holds the main thread
  // for a few hundred milliseconds, and the cursor with it once the hook is on.
  screenFlash.prepare()
  const startMouseTracking = trackMouseOnApproach(window)
  await tracker.start()
  // Watching is set up, the last long stretch of main-thread work.
  startMouseTracking()

  // After start(), so the backfill has populated the windows the percentages
  // are solved against.
  await applyKnownCalibration(settings)
}

function registerIpc(): void {
  ipcMain.on(IPC.ready, () => {
    // Packs first: settings names a character, so the renderer needs the packs
    // in hand before it can act on that name.
    window?.webContents.send(IPC.characters, characterPacks)
    if (settingsStore) window?.webContents.send(IPC.settings, settingsStore.current)
    if (tracker) window?.webContents.send(IPC.snapshot, tracker.snapshot())
  })

  ipcMain.on(IPC.requestSnapshot, () => {
    if (tracker) window?.webContents.send(IPC.snapshot, tracker.snapshot())
  })

  // Interactivity is toggled from the renderer's hit test: the window is
  // click-through everywhere except the pixels the character actually occupies.
  ipcMain.on(IPC.setInteractive, (_event, interactive: boolean) => {
    window?.setIgnoreMouseEvents(!interactive, { forward: true })
  })

  ipcMain.on(IPC.dragStart, () => {
    const position = window?.getPosition() ?? []
    dragOrigin = { x: position[0] ?? 0, y: position[1] ?? 0 }
  })

  ipcMain.on(IPC.dragMove, (_event, { dx, dy }: DragMovePayload) => {
    if (!dragOrigin || !window) return
    // Renderer deltas are CSS pixels, which match Electron's device-independent
    // pixels, so they carry over to setPosition unscaled.
    window.setPosition(dragOrigin.x + Math.round(dx), dragOrigin.y + Math.round(dy))
  })

  ipcMain.on(IPC.dragEnd, () => {
    dragOrigin = null
    if (!window || !settingsStore) return
    const position = window.getPosition()
    void settingsStore.save({ windowPosition: { x: position[0] ?? 0, y: position[1] ?? 0 } })
  })

  ipcMain.on(IPC.setActiveProvider, (_event, provider: ProviderId) => void selectProvider(provider))
  ipcMain.on(IPC.setCharacter, (_event, character: string) => void selectCharacter(character))
  ipcMain.on(IPC.dismissSession, (_event, sessionId: string) => tracker?.dismissSession(sessionId))
  ipcMain.on(IPC.applyCalibration, (_event, input: CalibrationInput) => void applyCalibration(input))

  // The one channel that answers. Errors are turned into a sentence the panel
  // can show rather than thrown: a rejected invoke surfaces as an unhelpful
  // "Error invoking remote method" in the renderer.
  ipcMain.handle(IPC.fetchUsage, async (): Promise<FetchUsageResult> => {
    const result = await fetchUsage(claudeConfigDir(), Date.now())
    if (!result.ok) return { ok: false, detail: result.detail }
    // The reading becomes what the bars show straight away. Ceilings are left
    // alone — those still change only when the user presses 套用 — but nothing
    // they could be wrong about can now hide what Claude itself reported.
    tracker?.applyUsageAnchor(anchorFrom(result.usage, Date.now()))
    await store?.flush()
    // Narrowed deliberately: the response carries more than the panel shows,
    // and structural typing would happily forward all of it.
    return { ok: true, usage: { session: result.usage.session, weekly: result.usage.weekly } }
  })
  ipcMain.on(IPC.quit, () => void shutdown('按了面板上的 ✕'))

  // Right-clicking the pet opens the same menu as the tray icon. Both exist
  // because neither is reliable alone: Windows hides tray icons behind an
  // overflow chevron, and the pet can be dragged off to a corner.
  ipcMain.on(IPC.showContextMenu, () => {
    if (!window || !tray) return
    const menu = Menu.buildFromTemplate(buildMenu(tray.menuState, menuActions()))

    // An unfocusable window cannot drive a popup menu's keyboard handling, and
    // on Windows the menu can fail to dismiss. Focus is lent for the popup and
    // handed straight back when it closes.
    window.setFocusable(true)
    window.focus()
    menu.popup({
      window,
      callback: () => {
        window?.setFocusable(false)
      },
    })
  })

  ipcMain.on(IPC.setCharacterName, (_event, { character, name }: CharacterNamePayload) => {
    void renameCharacter(character, name)
  })

  // The window is normally unfocusable so it never steals focus from the
  // editor the user is actually working in — but an unfocusable window also
  // receives no keyboard input, which makes the rename field impossible to
  // type into. Focus is therefore granted only for the duration of a rename.
  ipcMain.on(IPC.setFocusable, (_event, focusable: boolean) => {
    if (!window) return
    window.setFocusable(focusable)
    if (focusable) window.focus()
    else window.blur()
  })
}

/** The actions both menu surfaces trigger. */
function menuActions(): MenuActions {
  return {
    onSelectProvider: (provider) => void selectProvider(provider),
    onSelectCharacter: (character) => void selectCharacter(character),
    onSelectPetMode: (mode) => void selectPetMode(mode),
    onToggleBars: () => void toggleBars(),
    onToggleFlash: () => void toggleFlash(),
    onQuit: () => void shutdown('選了選單裡的「結束」'),
  }
}

/** Character list for the menus, with the user's own names applied so the pet
 *  they see and the entry they pick match. */
function characterChoices(settings: Settings): CharacterChoice[] {
  return characterPacks.map((pack) => ({
    id: pack.id,
    displayName: settings.characterNames[pack.id] ?? pack.definition.displayName,
    gender: pack.definition.gender,
  }))
}

async function selectProvider(provider: ProviderId): Promise<void> {
  tracker?.setActiveProvider(provider)
  await settingsStore?.save({ activeProvider: provider })
}

async function selectCharacter(character: string): Promise<void> {
  if (!settingsStore) return
  const next = await settingsStore.save({ character })
  window?.webContents.send(IPC.settings, next)
  tray?.setActiveCharacter(character)
}

/**
 * Switches between the sprite packs and the built-in evolving pet.
 *
 * The chosen character is left untouched, so turning the tamagotchi off returns
 * the user to the figure they picked rather than to the default one.
 */
async function selectPetMode(mode: PetMode): Promise<void> {
  if (!settingsStore) return
  const next = await settingsStore.save({ petMode: mode })
  window?.webContents.send(IPC.settings, next)
  tray?.setPetMode(mode)
}

/** Renames are stored per character, so switching away and back keeps them. */
async function renameCharacter(character: string, name: string): Promise<void> {
  if (!settingsStore) return
  const trimmed = name.trim().slice(0, 16)
  if (trimmed.length === 0) return

  const next = await settingsStore.save({
    characterNames: { ...settingsStore.current.characterNames, [character]: trimmed },
  })
  window?.webContents.send(IPC.settings, next)
  tray?.setCharacters(characterChoices(next))
}

/**
 * Applies whatever the user copied from the provider's own usage screen, then
 * clears the inputs so a stale figure cannot re-apply on a later launch.
 *
 * Reset times are applied first: moving a window boundary changes how much
 * usage falls inside it, which is exactly what the percentages are solved
 * against.
 */
async function applyKnownCalibration(settings: Settings): Promise<void> {
  if (!tracker || !settingsStore) return

  const hasResets =
    settings.knownSessionResetInMinutes !== null || settings.knownWeeklyResetInMinutes !== null
  const hasPercents = settings.knownSessionPercent !== null || settings.knownWeeklyPercent !== null
  if (!hasResets && !hasPercents) return

  // The windows must be populated before solving against them.
  await tracker.whenBackfilled()

  const patch: Partial<Settings> = {}

  if (hasResets) {
    const resets = tracker.applyKnownResets(
      settings.knownSessionResetInMinutes,
      settings.knownWeeklyResetInMinutes,
    )
    if (resets.sessionPhaseMs !== null) patch.sessionPhaseMs = resets.sessionPhaseMs
    if (resets.weeklyAnchor) {
      patch.weeklyMode = 'anchored'
      patch.weeklyAnchorDay = resets.weeklyAnchor.day
      patch.weeklyAnchorHour = resets.weeklyAnchor.hour
      patch.weeklyAnchorMinute = resets.weeklyAnchor.minute
    }
    patch.knownSessionResetInMinutes = null
    patch.knownWeeklyResetInMinutes = null
  }

  if (hasPercents) {
    tracker.applyKnownPercentages(settings.knownSessionPercent, settings.knownWeeklyPercent)
    patch.knownSessionPercent = null
    patch.knownWeeklyPercent = null
  }

  await store?.flush()
  const next = await settingsStore.save(patch)
  window?.webContents.send(IPC.settings, next)
  window?.webContents.send(IPC.snapshot, tracker.snapshot())
}

/**
 * Applies what the user typed into the settings panel.
 *
 * Unlike `applyKnownCalibration`, nothing is cleared afterwards: these are
 * standing preferences the user set deliberately, not a one-shot reading that
 * would go stale. Each field is independent — correcting a reset day without
 * knowing the current percentage is a normal thing to want.
 *
 * Windows move before percentages are solved, because how much usage falls
 * inside a window is precisely what a percentage is solved against. Doing it the
 * other way round would anchor the ceiling to the window being replaced.
 */
async function applyCalibration(input: CalibrationInput): Promise<void> {
  if (!tracker || !settingsStore || !store) return

  const now = Date.now()
  const patch: Partial<Settings> = {}

  const sessionMinutes =
    input.sessionResetAt !== null ? minutesUntilTimeOfDay(now, input.sessionResetAt) : null
  const weeklyMinutes =
    input.weeklyResetDay !== null && input.weeklyResetAt !== null
      ? minutesUntilWeekly(now, input.weeklyResetDay, input.weeklyResetAt)
      : null

  if (sessionMinutes !== null || weeklyMinutes !== null) {
    const resets = tracker.applyKnownResets(sessionMinutes, weeklyMinutes)
    if (resets.sessionPhaseMs !== null) patch.sessionPhaseMs = resets.sessionPhaseMs
    if (resets.weeklyAnchor) {
      patch.weeklyMode = 'anchored'
      patch.weeklyAnchorDay = resets.weeklyAnchor.day
      patch.weeklyAnchorHour = resets.weeklyAnchor.hour
      patch.weeklyAnchorMinute = resets.weeklyAnchor.minute
    }
  }

  if (input.sessionPercent !== null || input.weeklyPercent !== null) {
    tracker.applyKnownPercentages(input.sessionPercent, input.weeklyPercent)
  }

  // Forced, so the file lands on disk at the moment the user pressed the button
  // rather than at the next token. Losing a calibration to a crash in between is
  // exactly the failure this whole panel exists to stop happening again.
  await store.flush(true)
  const next = await settingsStore.save(patch)
  window?.webContents.send(IPC.settings, next)
  window?.webContents.send(IPC.snapshot, tracker.snapshot())
}

async function toggleBars(): Promise<void> {
  if (!settingsStore) return
  const next = await settingsStore.save({ showBarsAlways: !settingsStore.current.showBarsAlways })
  window?.webContents.send(IPC.settings, next)
  if (tracker) tray?.update(tracker.snapshot(), next.showBarsAlways)
}

async function toggleFlash(): Promise<void> {
  if (!settingsStore) return
  const next = await settingsStore.save({ flashOnAlert: !settingsStore.current.flashOnAlert })
  tray?.setFlashOnAlert(next.flashOnAlert)
}

async function shutdown(reason: string): Promise<void> {
  if (quitting) return
  quitting = true
  exitReason = reason
  await tracker?.stop()
  tray?.destroy()
  app.quit()
}

// Launching a second copy quits that copy, which looks like nothing happened —
// and leaves the user reading the already-running instance while believing it
// is the one they just started. Make the existing pet announce itself instead:
// bring it to the display the cursor is on, open its panel, and have it react.
app.on('second-instance', () => {
  if (!window) return
  bringToCursorDisplay(window)
  window.webContents.send(IPC.attention)
})

// A tray app outlives its window; closing the pet must not end the process.
app.on('window-all-closed', () => {
  /* intentionally empty */
})

app.on('before-quit', () => {
  quitting = true
})

if (isPrimaryInstance) {
  app.whenReady().then(bootstrap).catch((error) => {
    console.error('TokenTrainer failed to start:', error)
    exitReason = `啟動失敗，${String(error)}`
    app.quit()
  })
}

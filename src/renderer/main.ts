import type { AppSnapshot, CharacterPack, GainEvent, Settings, TokenTrainerApi } from '../shared/ipc.js'
import { StatusPanel } from './bars.js'
import { FallbackCharacter } from './fallback-character.js'
import { FloaterLayer } from './floaters.js'
import { HOLD, Pet } from './pet.js'
import { loadCharacter } from './sprite.js'
import { TamagotchiCharacter, stageFor } from './tamagotchi.js'
import './styles.css'

declare global {
  interface Window {
    tokenTrainer: TokenTrainerApi
  }
}

const api = window.tokenTrainer

const canvas = document.querySelector<HTMLCanvasElement>('#pet')!
const panelHost = document.querySelector<HTMLElement>('#panel')!
const floaterHost = document.querySelector<HTMLElement>('#floaters')!

const pet = new Pet(canvas, new FallbackCharacter(), 6)
const floaters = new FloaterLayer(floaterHost)
const panel = new StatusPanel(panelHost, {
  onRename: (name) => {
    if (settings) api.setCharacterName({ character: nameKey(), name })
  },
  onClose: () => api.quit(),
  onFocusableChange: (focusable) => api.setFocusable(focusable),
  onDismissSession: (sessionId) => api.dismissSession(sessionId),
  onApplyCalibration: (input) => api.applyCalibration(input),
  onFetchUsage: () => api.fetchUsage(),
})

let settings: Settings | null = null
let snapshot: AppSnapshot | null = null
let packs: CharacterPack[] = []
let panelPinned = false

pet.start()

/* ── Sprite pack ──────────────────────────────────────────────────────────
   Falls back to the built-in figure when the named pack is missing or broken,
   so a fresh checkout still shows a working pet. */
async function applyCharacter(name: string): Promise<void> {
  const pack = packs.find((p) => p.id === name) ?? packs[0]
  if (!pack) return

  const loaded = await loadCharacter(pack)
  if (loaded) pet.setCharacter(loaded)
}

/* ── Tamagotchi ───────────────────────────────────────────────────────────
   One instance, kept across renders: its stage is the pet's identity, and
   rebuilding it on every snapshot would lose the evolution it just had. */
const tamagotchi = new TamagotchiCharacter()

/** Puts whichever pet the settings ask for on the canvas. */
async function applyPetMode(): Promise<void> {
  if (settings?.petMode === 'tamagotchi') {
    syncTamagotchiStage()
    pet.setCharacter(tamagotchi)
    return
  }
  if (settings) await applyCharacter(settings.character)
}

/**
 * Moves the creature to the form its cultivation total has earned.
 *
 * An evolution is worth noticing, so it plays the cultivating animation — the
 * pet visibly reacts at the moment it changes rather than quietly being a
 * different shape the next time the user looks over.
 */
function syncTamagotchiStage(): void {
  if (!snapshot) return
  const evolved = tamagotchi.setStage(stageFor(snapshot.totalLifetimeWeighted))
  if (evolved && pet.currentState !== 'drag') pet.trigger('cultivate', 2000)
}

/**
 * The name shown on the panel.
 *
 * The tamagotchi is stored under its own key rather than the chosen character's,
 * so naming the creature does not silently rename the sprite the user goes back
 * to. Its default follows the stage, so an unnamed pet still announces what it
 * has become.
 */
const TAMAGOTCHI_NAME_KEY = '__tamagotchi__'

function nameKey(): string {
  return settings?.petMode === 'tamagotchi' ? TAMAGOTCHI_NAME_KEY : (settings?.character ?? '')
}

function displayNameFor(character: string): string {
  const override = settings?.characterNames?.[character]
  if (override && override.length > 0) return override
  if (character === TAMAGOTCHI_NAME_KEY) return tamagotchi.displayName
  return packs.find((p) => p.id === character)?.definition.displayName ?? '李逍遙'
}

function setPanelVisible(visible: boolean): void {
  panelPinned = visible
  panel.setVisible(visible)
}

/* ── Click-through ────────────────────────────────────────────────────────
   The window rectangle is much larger than the art, so it stays click-through
   and only turns interactive while the cursor is over something. Mouse-move
   events keep arriving because the main process passes `{ forward: true }` —
   without that this could never turn itself back on. */
let interactive = false

function setInteractive(next: boolean): void {
  if (next === interactive) return
  interactive = next
  api.setInteractive(next)
}

function hitTest(clientX: number, clientY: number): boolean {
  if (dragging) return true

  const petRect = canvas.getBoundingClientRect()
  const box = pet.spriteBoxCss
  const inSprite =
    clientX >= petRect.left + box.x &&
    clientX <= petRect.left + box.x + box.width &&
    clientY >= petRect.top + box.y &&
    clientY <= petRect.top + box.y + box.height

  if (inSprite) return true
  if (panel.visible) {
    const p = panelHost.getBoundingClientRect()
    return clientX >= p.left && clientX <= p.right && clientY >= p.top && clientY <= p.bottom
  }
  return false
}

window.addEventListener('mousemove', (event) => setInteractive(hitTest(event.clientX, event.clientY)))
window.addEventListener('mouseleave', () => setInteractive(false))

/* ── Drag, and click-vs-drag ──────────────────────────────────────────────
   Deltas come from screen coordinates, which are CSS pixels and so map onto
   Electron's device-independent window position directly. A pointer that
   barely moved counts as a click instead. */
const CLICK_SLOP_PX = 4

let dragging = false
let dragStart = { x: 0, y: 0 }
let moved = 0

// Right-click opens the native menu for switching provider and character.
canvas.addEventListener('contextmenu', (event) => {
  event.preventDefault()
  api.showContextMenu()
})

canvas.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return
  dragging = true
  moved = 0
  dragStart = { x: event.screenX, y: event.screenY }
  api.dragStart()

  // The panel is anchored above the head, so carrying it along would smear a
  // large opaque rectangle across the desktop. It stays shut until the pet is
  // clicked again — deliberately, so a drag never leaves it half-placed.
  setPanelVisible(false)
  pet.trigger('drag', HOLD)

  // Capture last, and never let it break the drag. It only keeps events
  // flowing when the cursor leaves the canvas, so losing it costs a little
  // tracking at the edges — whereas letting it throw here would abort the rest
  // of this handler and leave the drag half-started: the window would move
  // while the panel stayed open and the animation never played.
  try {
    canvas.setPointerCapture(event.pointerId)
  } catch {
    /* pointer already gone; dragging still works via the document listeners */
  }

  event.preventDefault()
})

// Bound to the window, not the canvas: pointer events bubble up here either
// way, and this keeps working if capture was refused and the cursor leaves the
// canvas mid-drag. Binding both would double-fire every move.
window.addEventListener('pointermove', (event) => {
  if (!dragging) return
  const dx = event.screenX - dragStart.x
  const dy = event.screenY - dragStart.y
  moved = Math.max(moved, Math.abs(dx) + Math.abs(dy))
  api.dragMove({ dx, dy })
})

function endDrag(event: PointerEvent): void {
  if (!dragging) return
  dragging = false
  try {
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
  } catch {
    /* nothing to release */
  }
  api.dragEnd()
  pet.release()

  if (moved <= CLICK_SLOP_PX) setPanelVisible(true)
}

window.addEventListener('pointerup', endDrag)
// A cancelled pointer (window focus loss, touch interruption) would otherwise
// leave the pet stuck in its drag animation mid-air.
window.addEventListener('pointercancel', endDrag)

/* ── Live data ────────────────────────────────────────────────────────────*/

api.onCharacters((next) => {
  packs = next
  void applyPetMode()
})

api.onSettings((next) => {
  const characterChanged = settings?.character !== next.character
  const modeChanged = settings?.petMode !== next.petMode
  const scaleChanged = settings?.scale !== next.scale
  const first = settings === null
  settings = next

  if (characterChanged || modeChanged || first) void applyPetMode()
  if (scaleChanged) pet.setScale(next.scale)
  // showBarsAlways forces it open; otherwise the pin state decides.
  panel.setVisible(panelPinned || next.showBarsAlways)
  render()
})

api.onSnapshot((next) => {
  snapshot = next
  if (settings?.petMode === 'tamagotchi') syncTamagotchiStage()
  render()
})

function render(): void {
  if (!snapshot) return
  panel.render(snapshot, displayNameFor(nameKey()), snapshot.weeklyMode)
}

// A second copy was launched. That copy quits, so this one has to make clear it
// is the pet already on duty — otherwise the launch looks like it did nothing.
api.onAttention(() => {
  setPanelVisible(true)
  pet.trigger('cultivate', 1600)
})

api.onGain((gain: GainEvent) => {
  // Every provider feeds the same cultivation total, so every provider earns a
  // floater — including ones whose bars are not currently on show. The tag
  // says which, so a number appearing while Claude is displayed is not
  // mistaken for Claude's usage.
  const foreign = snapshot !== null && gain.provider !== snapshot.activeProvider
  floaters.spawn(gain, foreign ? providerLabel(gain.provider) : null)
  // Never interrupt a drag — the pet is mid-air.
  if (pet.currentState !== 'drag') pet.trigger('cultivate', 900)
})

function providerLabel(provider: GainEvent['provider']): string {
  return snapshot?.providers.find((p) => p.provider === provider)?.displayName ?? provider
}

api.ready()

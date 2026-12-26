import { existsSync } from 'node:fs'
import { Menu, Tray, nativeImage, shell } from 'electron'
import type { AppSnapshot, PetMode } from '../shared/ipc.js'
import { buildMenu, type CharacterChoice, type MenuActions, type MenuState } from './menu.js'

export interface TrayOptions extends MenuActions {
  iconPath: string
  dataDir: string
  characters: CharacterChoice[]
  activeCharacter: string
  petMode: PetMode
  flashOnAlert: boolean
}

/**
 * System tray entry.
 *
 * Shares its menu definition with the pet's right-click, so the two can never
 * drift. The menu is rebuilt on every snapshot to keep the usage summary and
 * per-provider availability current.
 */
export class PetTray {
  private readonly tray: Tray
  private state: MenuState

  constructor(private readonly options: TrayOptions) {
    this.state = {
      snapshot: null,
      characters: options.characters,
      activeCharacter: options.activeCharacter,
      petMode: options.petMode,
      showBars: false,
      flashOnAlert: options.flashOnAlert,
    }
    this.tray = new Tray(loadIcon(options.iconPath))
    this.tray.setToolTip('TokenTrainer')
    this.rebuild()
  }

  update(snapshot: AppSnapshot, showBars: boolean): void {
    this.state = { ...this.state, snapshot, showBars }
    this.rebuild()

    const active = snapshot.providers.find((p) => p.provider === snapshot.activeProvider)
    if (active?.detect.status === 'ready' && active.fiveHour) {
      const pct = Math.round(active.fiveHour.ratio * 100)
      this.tray.setToolTip(`TokenTrainer — ${active.displayName} ${pct}%`)
    } else {
      this.tray.setToolTip('TokenTrainer')
    }
  }

  setActiveCharacter(character: string): void {
    this.state = { ...this.state, activeCharacter: character }
    this.rebuild()
  }

  setCharacters(characters: CharacterChoice[]): void {
    this.state = { ...this.state, characters }
    this.rebuild()
  }

  setPetMode(petMode: PetMode): void {
    this.state = { ...this.state, petMode }
    this.rebuild()
  }

  setFlashOnAlert(flashOnAlert: boolean): void {
    this.state = { ...this.state, flashOnAlert }
    this.rebuild()
  }

  /** The state the pet's right-click menu should mirror. */
  get menuState(): MenuState {
    return this.state
  }

  private rebuild(): void {
    this.tray.setContextMenu(Menu.buildFromTemplate(buildMenu(this.state, this.options)))
  }

  destroy(): void {
    this.tray.destroy()
  }
}

/** A missing icon file must not stop the app launching — an empty image still
 *  produces a clickable tray entry. */
function loadIcon(iconPath: string) {
  if (!existsSync(iconPath)) return nativeImage.createEmpty()
  const image = nativeImage.createFromPath(iconPath)
  return image.isEmpty() ? nativeImage.createEmpty() : image
}

export function openFolder(dir: string): void {
  void shell.openPath(dir)
}

import type { MenuItemConstructorOptions } from 'electron'
import type { ProviderId } from '../core/types.js'
import type { AppSnapshot, PetMode } from '../shared/ipc.js'

export interface CharacterChoice {
  id: string
  displayName: string
  gender?: 'male' | 'female'
}

export interface MenuActions {
  onSelectProvider(provider: ProviderId): void
  onSelectCharacter(character: string): void
  onSelectPetMode(mode: PetMode): void
  onToggleBars(): void
  onToggleFlash(): void
  onQuit(): void
}

export interface MenuState {
  snapshot: AppSnapshot | null
  characters: CharacterChoice[]
  activeCharacter: string
  petMode: PetMode
  showBars: boolean
  flashOnAlert: boolean
}

const STATUS_SUFFIX: Record<string, string> = {
  ready: '',
  'no-data': ' — 未偵測到資料',
  'not-installed': ' — 未安裝',
}

/**
 * The one menu definition, shared by the tray icon and the pet's right-click.
 *
 * Both surfaces exist because neither alone is reliable: Windows hides tray
 * icons behind an overflow chevron by default, so the tray is easy to miss,
 * while the right-click menu is only reachable when the pet is on screen.
 */
export function buildMenu(state: MenuState, actions: MenuActions): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = []

  if (state.snapshot?.backfilling) {
    items.push({ label: '正在掃描歷史紀錄…', enabled: false }, { type: 'separator' })
  }

  items.push({ label: '追蹤來源', enabled: false })
  for (const view of state.snapshot?.providers ?? []) {
    const suffix = STATUS_SUFFIX[view.detect.status] ?? ''
    const usage =
      view.detect.status === 'ready' && view.fiveHour
        ? `  ${Math.round(view.fiveHour.ratio * 100)}% / ${Math.round(view.weekly.ratio * 100)}%`
        : ''

    items.push({
      label: `${view.displayName}${suffix}${usage}`,
      type: 'radio',
      checked: view.provider === state.snapshot?.activeProvider,
      // Always selectable, including when the CLI is missing or idle: the panel
      // then says which of those it is, and disabling the entry would hide the
      // very thing the user is trying to look at.
      click: () => actions.onSelectProvider(view.provider),
    })
  }

  items.push(
    { type: 'separator' },
    { label: '外觀', enabled: false },
    {
      label: '角色圖片',
      type: 'radio',
      checked: state.petMode === 'character',
      click: () => actions.onSelectPetMode('character'),
    },
    {
      label: '電子雞（隨修為進化）',
      type: 'radio',
      checked: state.petMode === 'tamagotchi',
      click: () => actions.onSelectPetMode('tamagotchi'),
    },
  )

  // Only offered in character mode: the tamagotchi's form is earned rather than
  // chosen, so a character list beside it would look like a broken control.
  if (state.petMode === 'character' && state.characters.length > 0) {
    items.push({ label: '換角色', submenu: characterSubmenu(state, actions) })
  }

  // No "recalibrate" entry: it rebuilt the ceilings from historical peaks and
  // in doing so discarded any calibration solved from the provider's own
  // reported percentages — throwing away the accurate figures in favour of
  // guessed ones. Recalibrating is now done by re-entering those percentages
  // in settings.json, which cannot silently make the bars worse.
  items.push(
    { type: 'separator' },
    {
      label: '一直顯示面板',
      type: 'checkbox',
      checked: state.showBars,
      click: () => actions.onToggleBars(),
    },
    {
      label: '完成或提問時閃爍畫面',
      type: 'checkbox',
      checked: state.flashOnAlert,
      click: () => actions.onToggleFlash(),
    },
    { label: '結束', click: () => actions.onQuit() },
  )

  return items
}

/** Grouped by gender so the roster is easy to scan; packs without a `gender`
 *  field — a user's own artwork — fall to the end. */
function characterSubmenu(state: MenuState, actions: MenuActions): MenuItemConstructorOptions[] {
  const entry = (c: CharacterChoice): MenuItemConstructorOptions => ({
    label: c.displayName,
    type: 'radio',
    checked: c.id === state.activeCharacter,
    click: () => actions.onSelectCharacter(c.id),
  })

  const male = state.characters.filter((c) => c.gender === 'male')
  const female = state.characters.filter((c) => c.gender === 'female')
  const rest = state.characters.filter((c) => c.gender !== 'male' && c.gender !== 'female')

  const items: MenuItemConstructorOptions[] = []
  if (male.length > 0) items.push({ label: '男', enabled: false }, ...male.map(entry))
  if (female.length > 0) {
    if (items.length > 0) items.push({ type: 'separator' })
    items.push({ label: '女', enabled: false }, ...female.map(entry))
  }
  if (rest.length > 0) {
    if (items.length > 0) items.push({ type: 'separator' })
    items.push(...rest.map(entry))
  }

  return items
}

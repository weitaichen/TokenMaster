import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseJson } from '../core/json.js'
import { DEFAULT_SETTINGS, type Settings } from '../shared/ipc.js'

/**
 * User preferences, kept separate from usage data so clearing history never
 * costs the user their window position or chosen character.
 */
export class SettingsStore {
  private settings: Settings = { ...DEFAULT_SETTINGS }

  constructor(private readonly dir: string) {}

  private get path(): string {
    return join(this.dir, 'settings.json')
  }

  get current(): Settings {
    return this.settings
  }

  async load(): Promise<Settings> {
    await mkdir(this.dir, { recursive: true })
    try {
      const raw = parseJson<Partial<Settings>>(await readFile(this.path, 'utf8'))
      // Merge over defaults so a settings file written by an older build keeps
      // working when new keys are introduced.
      this.settings = { ...DEFAULT_SETTINGS, ...raw }
    } catch {
      // Write the defaults out rather than holding them in memory until
      // something happens to change. On a portable copy this file is how the
      // user can see where their settings live, and a folder that shows only
      // half its data files invites copying the wrong set.
      this.settings = { ...DEFAULT_SETTINGS }
      await this.save({}).catch(() => undefined)
    }
    return this.settings
  }

  async save(patch: Partial<Settings>): Promise<Settings> {
    this.settings = { ...this.settings, ...patch }
    const tmp = `${this.path}.tmp`
    await writeFile(tmp, JSON.stringify(this.settings, null, 2), 'utf8')
    await rename(tmp, this.path)
    return this.settings
  }
}

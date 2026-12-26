import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseJson } from '../core/json.js'
import type { CharacterPack, CharacterDefinition } from '../shared/ipc.js'

/**
 * Character packs are read here in the main process rather than fetched by the
 * renderer.
 *
 * The renderer runs from a `file://` URL in a packaged build, and Chromium
 * refuses `fetch()` on that scheme — so a renderer-side load would work in dev
 * and silently fall back to the built-in figure once shipped. Reading through
 * Node and passing the sheet as a `data:` URI behaves identically in both, needs
 * no custom protocol, and keeps `img-src 'self' data:` in the CSP.
 *
 * Sheets are a few kilobytes, so inlining them costs nothing.
 */
export async function loadCharacterPacks(assetsDir: string): Promise<CharacterPack[]> {
  const root = join(assetsDir, 'characters')

  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return [] // no packs installed; the renderer falls back to its built-in figure
  }

  const packs: CharacterPack[] = []

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const dir = join(root, entry.name)
      const definition = parseJson<CharacterDefinition>(await readFile(join(dir, 'character.json'), 'utf8'))
      if (!definition?.sheet || !definition.frameWidth || !definition.frameHeight) continue

      const png = await readFile(join(dir, definition.sheet))
      packs.push({
        // Trust the folder name over the JSON's `name`, since that is what
        // settings refer to and what the user actually renamed.
        id: entry.name,
        definition: { ...definition, name: entry.name },
        sheetDataUrl: `data:image/png;base64,${png.toString('base64')}`,
      })
    } catch {
      continue // a malformed pack must not hide the working ones
    }
  }

  return packs.sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * Both of this app's JSON files are documented as hand-editable, and Windows
 * editors — Notepad, PowerShell's `Out-File`, several IDEs — prepend a UTF-8
 * BOM when saving. `JSON.parse` rejects a leading BOM outright, which would
 * silently reset a user's settings to defaults with no visible cause.
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export function parseJson<T>(text: string): T {
  return JSON.parse(stripBom(text)) as T
}

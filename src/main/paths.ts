import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { app } from 'electron'

export interface DataDirChoice {
  dir: string
  /** Which rule picked it, for the startup log. */
  source: 'portable' | 'exe' | 'userData' | 'fallback'
}

/**
 * Where usage data and settings live.
 *
 * Deliberately not `app.getPath('userData')`. That path is resolved from
 * %APPDATA%, which Windows redirects per launch context — a packaged or
 * sandboxed parent process gives its children a private view of AppData. Two
 * launches of the same exe then read genuinely different files while both
 * reporting the same directory, which is how a calibrated install came up
 * showing defaults: the ceilings and anchors were sitting in a copy the running
 * process could not see.
 *
 * Beside the executable there is no such indirection, and for a portable build
 * it is also what the user expects: one exe, one data folder, copy it anywhere.
 *
 * `PORTABLE_EXECUTABLE_DIR` is set by electron-builder's portable target to the
 * directory holding the exe the user actually launched, which is not
 * `process.execPath` — that points into the temporary unpack directory and
 * would lose the data on every run.
 */
export async function resolveDataDir(): Promise<DataDirChoice> {
  const candidate = pickCandidate()
  if (await isWritable(candidate.dir)) return candidate

  // Read-only locations are real: Program Files under an NSIS install, a
  // locked-down USB stick. Losing the data entirely would be worse than
  // falling back to the per-user path.
  const fallback = app.getPath('userData')
  await mkdir(fallback, { recursive: true })
  return { dir: fallback, source: 'fallback' }
}

function pickCandidate(): DataDirChoice {
  const portable = process.env.PORTABLE_EXECUTABLE_DIR
  if (portable) return { dir: portable, source: 'portable' }
  if (app.isPackaged) return { dir: dirname(process.execPath), source: 'exe' }
  // Unpackaged runs are `npm run dev` out of the source tree; writing usage
  // data next to the sources would put it under version control.
  return { dir: app.getPath('userData'), source: 'userData' }
}

async function isWritable(dir: string): Promise<boolean> {
  const probe = join(dir, '.tokentrainer-write-test')
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(probe, '', 'utf8')
    return true
  } catch {
    return false
  } finally {
    await rm(probe, { force: true }).catch(() => undefined)
  }
}

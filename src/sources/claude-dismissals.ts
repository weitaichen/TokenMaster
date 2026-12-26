import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readLogEntries, readTableEntries } from './leveldb.js'

/** Where the desktop app's interface keeps its local storage; null where it has none. */
export function desktopLocalStorageDir(): string | null {
  const appData = process.env.APPDATA
  return appData ? join(appData, 'Claude', 'Local Storage', 'leveldb') : null
}

/** Conversation id → the tool-use ids of the end-of-turn boxes closed in it. */
const DISMISSED_KEY = Buffer.from('epitaxy.dismissedTurnReceipts')

function endsWithKey(key: Buffer): boolean {
  return key.length >= DISMISSED_KEY.length && key.subarray(key.length - DISMISSED_KEY.length).equals(DISMISSED_KEY)
}

/** Chromium's value: a format byte, then the text in that format. */
function decodeValue(value: Buffer): string {
  const text = value.subarray(1)
  return value[0] === 0 ? text.toString('utf16le') : text.toString('latin1')
}

/**
 * Reads which end-of-turn questions the user has closed with the box's X, by the
 * tool-use id of the box.
 *
 * Closing one writes nothing to the transcript or to the conversation's own file:
 * the app's interface notes it in its local storage, so the question stays out if
 * the conversation is opened again. It does so only for a question that can be
 * closed at all, as one marked `blocked` has no X. Chromium holds such writes back,
 * so this can lag the click by tens of seconds, and nothing else shows it sooner.
 *
 * The record is per conversation and this ignores that, going by the id alone. A
 * conversation moved to a new transcript copies its history, ids included, and a
 * close should carry over: that was 9 of the 15 groups of transcripts sharing ids
 * on real data, with none shown to be two conversations and no box's id among them.
 * A fork would share ids too, but its first message closes the question anyway, and
 * tying ids to conversations adds a mapping that, should it break, loses every close.
 *
 * Meant to be polled. What it finds is only ever added to: a box stays closed,
 * and while LevelDB compacts its files a key can be briefly out of reach, or a
 * file half written, which must not read as a question coming back. A table never
 * changes once whole, so each is read once.
 */
export function dismissedQuestionReader(dir: string | null): () => Promise<ReadonlySet<string>> {
  const seen = new Set<string>()
  const tablesRead = new Set<string>()
  const logsRead = new Map<string, string>()

  const take = (key: Buffer, value: Buffer) => {
    if (!endsWithKey(key)) return
    try {
      const byConversation = JSON.parse(decodeValue(value))
      for (const ids of Object.values(byConversation)) {
        if (!Array.isArray(ids)) continue
        for (const id of ids) if (typeof id === 'string') seen.add(id)
      }
    } catch {
      // Not what the app writes today; nothing to take from it.
    }
  }

  return async () => {
    if (dir === null) return seen
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      return seen
    }
    for (const name of names) {
      const path = join(dir, name)
      try {
        if (name.endsWith('.ldb') && !tablesRead.has(name)) {
          readTableEntries(await readFile(path), take)
          tablesRead.add(name)
        } else if (name.endsWith('.log')) {
          const { size, mtimeMs } = await stat(path)
          const version = `${size}:${mtimeMs}`
          if (logsRead.get(name) === version) continue
          readLogEntries(await readFile(path), take)
          logsRead.set(name, version)
        }
      } catch {
        // Being written, or gone; the next look tries again.
      }
    }
    return seen
  }
}

import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'

/** Where the desktop app keeps a file per conversation; null where it has none. */
export function desktopSessionsDir(): string | null {
  const appData = process.env.APPDATA
  return appData ? join(appData, 'Claude', 'claude-code-sessions') : null
}

/** What one of those files says about its conversation. */
interface DesktopSession {
  modifiedMs: number
  /** The id its transcript carries; the app's own `local_` id is the file's name. */
  cliSessionId: string | null
  /** Transcripts it had before, when Claude Code moved it to a new one. */
  priorCliSessionIds: string[]
  /** The `local_` id of the conversation waiting on this one. */
  startedBy: string | null
  /** The message the app says waits on the user's answer. */
  needsUserFor: string | null
}

/** What the desktop app has on its conversations. */
export interface DesktopSessions {
  /** The sessions each conversation has started, by transcript id. */
  links: Map<string, string[]>
  /** The conversations deleted in the app, by transcript id where known. */
  deleted: Set<string>
  /** The app's own conversations, by every transcript id each has had. */
  known: Set<string>
  /** By transcript id, the message the app says waits on the user's answer. */
  needsUser: Map<string, string>
}

const TOMBSTONE = 'deleted_'

/**
 * Every conversation's file under a folder, and every deletion's tombstone. A
 * folder that has gone has none; one that cannot be read right now throws, unlike
 * walkFiles, because its files are still there and the last reading of them stands.
 */
async function sessionFiles(dir: string, found = { stores: [] as string[], tombstones: [] as string[] }) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return found
    throw error
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await sessionFiles(full, found)
    else if (!entry.isFile()) continue
    else if (entry.name.startsWith('local_') && entry.name.endsWith('.json')) found.stores.push(full)
    else if (entry.name.startsWith(TOMBSTONE)) found.tombstones.push(entry.name.slice(TOMBSTONE.length))
  }
  return found
}

/**
 * Who is waiting on this conversation. A fork is the user's own, and work handed
 * off is not coming back; `lineageDetached` is the user cutting the link.
 */
function startedByOf(entry: any): string | null {
  const from = entry?.spawnedFrom
  if (from?.sideSession !== true || from.userFork === true || from.handOff === true) return null
  if (entry.lineageDetached === true || entry.isArchived === true) return null
  return typeof from.sessionId === 'string' ? from.sessionId : null
}

/**
 * The message the app's after-turn summary says waits on the user's answer, null
 * when it says nothing of the kind. The summary names the message it is of, so
 * one left over from an earlier turn cannot be taken for the latest.
 */
function needsUserForOf(entry: any): string | null {
  const summary = entry?.postTurnSummary
  if (summary?.status_category !== 'blocked') return null
  if (typeof summary.needs_action !== 'string' || !asksForAnswer(summary.needs_action)) return null
  return typeof summary.summarizes_uuid === 'string' ? summary.summarizes_uuid : null
}

/** How the app opens a need that is a decision for the user, in either language, asked politely or not. */
const DECISION_OPENINGS =
  /^(?:please\s+|請)?(?:confirm|decide|pick|choose|select|approve|tell me|let me know|確認|決定|選擇|選|告訴我|是否)/i

/**
 * Whether what the app says is needed is an answer: a question, or a decision to
 * make. The rest is work to go and do first — run a test on site, try it on the
 * machine, paste a command's output back — and the user's call (2026-12-15) is
 * that such a conversation is done until they do; it can take days. The app
 * writes a question with a question mark, not always at the end ("Which one?
 * The default is …"), and a decision opening with what to do about it
 * ("confirm: …", "pick …", "請確認 …"); its work to do opens with the work
 * ("run …", "在實機 …").
 */
function asksForAnswer(needed: string): boolean {
  const text = needed.trim()
  if (text.length === 0) return false
  return /[?？]/.test(text) || /[嗎呢]$/.test(text) || DECISION_OPENINGS.test(text)
}

/**
 * Reads what the desktop app's file per conversation says about who started
 * whom, and which conversations it has deleted.
 *
 * Claude starting another session (`start_session`) runs it as a conversation of
 * its own, with its own transcript. Neither transcript links the two by an id the
 * other carries: the parent is only told the child's `local_` id, and the child
 * names no one. The desktop app's file per conversation has both ids.
 *
 * Deleting a conversation removes that file and leaves `deleted_<id>` in its place,
 * named by the app's own id; the transcript goes later, when the app next tidies
 * up. So which transcript a tombstone stands for is known only from having read
 * the conversation's file before it went. The tombstone's own name is reported
 * too, in case it is the transcript's id.
 *
 * Meant to be polled, so a file is read again only once it has changed. One
 * being rewritten keeps its last good reading until the next call.
 */
export function desktopSessionReader(root: string | null): () => Promise<DesktopSessions> {
  const stored = new Map<string, DesktopSession>()
  /** Every conversation's transcript id ever read, by `local_` id, kept after its file goes. */
  const transcriptOf = new Map<string, string>()

  return async () => {
    const links = new Map<string, string[]>()
    const deleted = new Set<string>()
    const known = new Set<string>()
    const needsUser = new Map<string, string>()
    if (root === null) return { links, deleted, known, needsUser }

    const { stores, tombstones } = await sessionFiles(root)
    const present = new Set<string>()
    for (const file of stores) {
      const id = basename(file, '.json')
      present.add(id)
      try {
        const { mtimeMs } = await stat(file)
        if (stored.get(id)?.modifiedMs === mtimeMs) continue
        const entry = JSON.parse(await readFile(file, 'utf8'))
        const cliSessionId = typeof entry?.cliSessionId === 'string' ? entry.cliSessionId : null
        const prior = Array.isArray(entry?.priorCliSessionIds) ? entry.priorCliSessionIds.filter((x: unknown) => typeof x === 'string') : []
        stored.set(id, {
          modifiedMs: mtimeMs,
          cliSessionId,
          priorCliSessionIds: prior,
          startedBy: startedByOf(entry),
          needsUserFor: needsUserForOf(entry),
        })
        if (cliSessionId) transcriptOf.set(id, cliSessionId)
      } catch {
        // Being rewritten, or gone; the next call looks again.
      }
    }
    for (const id of stored.keys()) if (!present.has(id)) stored.delete(id)

    for (const session of stored.values()) {
      if (session.cliSessionId) known.add(session.cliSessionId)
      for (const prior of session.priorCliSessionIds) known.add(prior)
      if (session.cliSessionId && session.needsUserFor) needsUser.set(session.cliSessionId, session.needsUserFor)
      const parent = session.startedBy === null ? null : stored.get(session.startedBy)?.cliSessionId
      if (!parent || !session.cliSessionId) continue
      links.set(parent, [...(links.get(parent) ?? []), session.cliSessionId])
    }
    for (const name of tombstones) {
      deleted.add(name)
      const transcript = transcriptOf.get(`local_${name}`)
      if (transcript) deleted.add(transcript)
    }
    return { links, deleted, known, needsUser }
  }
}

/** Which conversations each conversation has started, by transcript id. */
export function sideSessionReader(root: string | null): () => Promise<Map<string, string[]>> {
  const read = desktopSessionReader(root)
  return async () => (await read()).links
}

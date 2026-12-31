import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** When each process started, keyed by pid, as Windows file time in text. */
export type ProcessStartTimes = (pids: number[]) => Promise<Map<number, string>>

/** Milliseconds between the Windows file-time epoch (1601) and the Unix one. */
const FILETIME_EPOCH_OFFSET_MS = 11_644_473_600_000

/**
 * Which of these conversations still have their Claude Code open, each with
 * when its open processes started — a conversation reopened after a restart
 * is hosted by a newer process than the one that launched its old work.
 *
 * Claude Code keeps a small file per running process under `sessions/`, naming
 * the conversation it hosts, its pid and when the process started. A pid alone
 * proves nothing — Windows hands pids out again, and a closed session's file
 * can outlive it — so the process must also have started at that very moment.
 * Only the `.json` files are read; the `.key` files beside them hold keys.
 */
export async function openSessions(
  configDir: string,
  sessionIds: ReadonlySet<string>,
  startTimes: ProcessStartTimes = processStartTimes,
): Promise<Map<string, number[]>> {
  const hosts = await sessionHosts(configDir, sessionIds)
  if (hosts.size === 0) return new Map()

  const started = await startTimes([...hosts.keys()])
  const open = new Map<string, number[]>()
  for (const [pid, host] of hosts) {
    if (started.get(pid) !== host.procStart) continue
    open.set(host.sessionId, [...(open.get(host.sessionId) ?? []), fileTimeToMs(host.procStart)])
  }
  return open
}

/** Windows file time, as Claude Code writes it, in epoch milliseconds. */
export function fileTimeToMs(fileTime: string): number {
  return Number(BigInt(fileTime) / BigInt(10_000)) - FILETIME_EPOCH_OFFSET_MS
}

/**
 * The processes said to host these conversations, by pid — said, because the
 * file can outlive the process: whether it is still the one that started at
 * `procStart` is for the caller to check.
 */
export async function sessionHosts(
  configDir: string,
  sessionIds: ReadonlySet<string>,
): Promise<Map<number, { sessionId: string; procStart: string }>> {
  const hosts = new Map<number, { sessionId: string; procStart: string }>()
  const dir = join(configDir, 'sessions')
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return hosts
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const entry = JSON.parse(await readFile(join(dir, name), 'utf8'))
      if (sessionIds.has(entry?.sessionId) && Number.isInteger(entry.pid) && typeof entry.procStart === 'string') {
        hosts.set(entry.pid, { sessionId: entry.sessionId, procStart: entry.procStart })
      }
    } catch {
      // Being rewritten, or gone; the next check reads it again.
    }
  }
  return hosts
}

/** A Claude Code process saying it waits on the user, as its file in `sessions/` puts it. */
export interface WaitingHost {
  sessionId: string
  pid: number
  procStart: string
  /** When it started waiting. */
  since: number
  /** What for: "permission prompt", "input needed" for a question, and others. */
  waitingFor: string | null
}

/**
 * Which conversations' Claude Code says it is waiting on the user.
 *
 * Claude Code keeps its file under `sessions/` up to date with what it is doing:
 * busy, idle, or waiting. Run by the desktop app, it waits while a request is
 * out to the app for the user to answer: "permission prompt" for the Allow
 * buttons, "input needed" for a question. Nothing in the transcript says so; the
 * tool call reads as work in progress. A dialog the user opened themselves in a
 * terminal is not waiting on them.
 *
 * Whether the process is still alive is left to the caller: one killed while it
 * waited leaves this behind.
 */
export async function waitingHosts(configDir: string): Promise<WaitingHost[]> {
  const dir = join(configDir, 'sessions')
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const found: WaitingHost[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const entry = JSON.parse(await readFile(join(dir, name), 'utf8'))
      if (entry?.status !== 'waiting' || entry.waitingFor === 'dialog open') continue
      if (typeof entry.sessionId !== 'string' || !Number.isInteger(entry.pid) || typeof entry.procStart !== 'string') continue
      const since = Number.isFinite(entry.statusUpdatedAt) ? entry.statusUpdatedAt : entry.updatedAt
      if (!Number.isFinite(since)) continue
      found.push({
        sessionId: entry.sessionId,
        pid: entry.pid,
        procStart: entry.procStart,
        since,
        waitingFor: typeof entry.waitingFor === 'string' ? entry.waitingFor : null,
      })
    } catch {
      // Being rewritten, or gone; the next check reads it again.
    }
  }
  return found
}

/**
 * When each of these processes started, as Windows file time — the form
 * Claude Code records. Windows only; elsewhere nothing is known. A process
 * that has exited, or whose start time is not ours to read, is left out.
 */
export const processStartTimes: ProcessStartTimes = (pids) => {
  if (process.platform !== 'win32' || pids.length === 0) return Promise.resolve(new Map())
  const script =
    `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ` +
    `ForEach-Object { try { '{0} {1}' -f $_.Id, $_.StartTime.ToFileTimeUtc() } catch {} }`
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15_000 },
      (_error, stdout) => {
        // Whatever lines did come back are each complete answers.
        const started = new Map<number, string>()
        for (const line of String(stdout ?? '').split(/\r?\n/)) {
          const [pid, ticks] = line.trim().split(' ')
          if (pid && ticks && /^\d+$/.test(ticks)) started.set(Number(pid), ticks)
        }
        resolve(started)
      },
    )
  })
}

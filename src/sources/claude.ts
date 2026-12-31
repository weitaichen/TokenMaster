import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { UsageEvent } from '../core/types.js'
import {
  SESSION_ACTIVE_WINDOW_MS,
  SESSION_BACKGROUND_WINDOW_MS,
  sessionStatus,
  type SessionMeta,
  type TurnState,
} from '../shared/ipc.js'
import { FileWatchingSource, num, type FileSourceOptions } from './base.js'
import { desktopLocalStorageDir, dismissedQuestionReader } from './claude-dismissals.js'
import { openSessions, processStartTimes, waitingHosts, type ProcessStartTimes, type WaitingHost } from './claude-hosts.js'
import { runningServices } from './claude-services.js'
import { desktopSessionReader, desktopSessionsDir } from './claude-side-sessions.js'
import type { Watcher } from './TokenSource.js'
import { mergeSessionActivity } from './sessions.js'
import { forEachInSlices } from './slices.js'
import { readAllLines, walkFiles } from './tailer.js'

/** Claude Code honours CLAUDE_CONFIG_DIR; otherwise ~/.claude. */
export function claudeConfigDir(): string {
  const override = process.env.CLAUDE_CONFIG_DIR?.trim()
  return override && override.length > 0 ? override : join(homedir(), '.claude')
}

export function claudeProjectsDir(configDir = claudeConfigDir()): string {
  return join(configDir, 'projects')
}

/**
 * Which background task a subagent transcript belongs to, as a key that a
 * launch record also yields: `workflow:<runId>` for anything under a
 * workflow's folder, `agent:<agentId>` for a background agent's own file, and
 * null for a main transcript. Layout: `<id>/subagents/agent-<agentId>.jsonl`
 * and `<id>/subagents/workflows/<runId>/…`.
 */
export function liveKeyForFile(file: string): string | null {
  const parts = file.split(/[\\/]/)
  const subagents = parts.lastIndexOf('subagents')
  if (subagents < 0) return null
  if (parts[subagents + 1] === 'workflows' && parts[subagents + 2]) return `workflow:${parts[subagents + 2]}`
  const agent = /^agent-(.+)\.jsonl$/.exec(parts.at(-1) ?? '')
  return agent ? `agent:${agent[1]}` : null
}

/**
 * The main transcript of a session, from any file that session writes.
 *
 * Claude Code names the main transcript after the session id and keeps each
 * subagent's records — same session id — under a folder of that name:
 * `<project>/<id>.jsonl` and `<project>/<id>/subagents/…/agent-*.jsonl`. The
 * title and the background launches are only ever in the main file. A layout
 * this does not recognise gets the file it was given.
 */
export function mainTranscriptFor(file: string, sessionId: string): string {
  if (basename(file) === `${sessionId}.jsonl`) return file
  // Cut at the last folder named after the session; what precedes it is the
  // project directory, separators and drive letter untouched.
  const escaped = sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let folderAt = -1
  for (const match of file.matchAll(new RegExp(`[\\\\/]${escaped}[\\\\/]`, 'g'))) folderAt = match.index
  return folderAt > 0 ? join(file.slice(0, folderAt), `${sessionId}.jsonl`) : file
}

/**
 * Parses one line of a Claude Code session transcript.
 *
 * Only `type: "assistant"` records carry `message.usage`; every other record
 * type (user, attachment, system, queue-operation, …) is skipped. Counts are
 * absolute per request, so they add up directly with no differencing.
 *
 * Sidechain records — subagent turns — are deliberately kept: they bill against
 * the same quota as the main thread.
 *
 * Returns null for anything unparseable, so a torn or unexpected line is
 * ignored instead of taking down the reader.
 */
export function parseClaudeLine(line: string): UsageEvent | null {
  const record = parseRecord(line)
  return record === undefined ? null : claudeUsageOf(record)
}

/**
 * One JSON parse of a transcript line; undefined when it is not JSON.
 *
 * Everything that reads a record takes the parsed value rather than the line,
 * so a line is parsed once however many questions are asked of it. Lines run to
 * megabytes, and catching up after a restart parsed each one three or four
 * times — enough, on the main thread, to stutter the cursor for seconds.
 */
function parseRecord(line: string): any {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

/** The token usage an `assistant` record carries; see parseClaudeLine. */
function claudeUsageOf(record: any): UsageEvent | null {
  if (record?.type !== 'assistant') return null

  const message = record.message
  const usage = message?.usage
  if (!usage || typeof usage !== 'object') return null

  const model = typeof message.model === 'string' ? message.model : ''
  // '<synthetic>' marks locally generated messages that never hit the API.
  if (model.length === 0 || model === '<synthetic>') return null

  const ts = Date.parse(record.timestamp)
  if (!Number.isFinite(ts)) return null

  const requestId = typeof record.requestId === 'string' ? record.requestId : ''
  const messageId = typeof message.id === 'string' ? message.id : ''
  const uuid = typeof record.uuid === 'string' ? record.uuid : ''

  // requestId alone is not unique: one API call streams one assistant message,
  // but resume/fork replays that same request into a new file. Pairing it with
  // message.id keys the API call itself. On a real history this removes ~60%
  // of records — without it every figure would be inflated.
  const id = requestId && messageId ? `${requestId}:${messageId}` : uuid || `${ts}:${model}`

  return {
    id,
    provider: 'claude',
    ts,
    model,
    input: num(usage.input_tokens),
    cacheWrite: num(usage.cache_creation_input_tokens),
    // Which lifetime the write had decides its price — 2x input for an hour,
    // 1.25x for five minutes. Older records carry no breakdown; `num` reads
    // that as zero, so they price at the 5-minute rate as before.
    cacheWrite1h: num(usage.cache_creation?.ephemeral_1h_input_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    output: num(usage.output_tokens),
  }
}

export interface ClaudeSourceOptions extends FileSourceOptions {
  /** Overrides the auto-detected config directory. Used by tests. */
  configDir?: string
  /** How often to ask whether a conversation's Claude Code is open. Tests. */
  hostCheckIntervalMs?: number
  /** Which of these conversations have their Claude Code open, and since when. Tests. */
  openSessions?: (sessionIds: ReadonlySet<string>) => Promise<Map<string, number[]>>
  /** How often to look for background commands to ask about. Tests. */
  serviceCheckIntervalMs?: number
  /** Whether background commands are services left running, by output file. Tests. */
  runningServices?: (commands: ReadonlyMap<string, string[]>) => Promise<Map<string, boolean>>
  /** How often to look for sessions the conversations have started. Tests. */
  sideSessionCheckIntervalMs?: number
  /** The sessions each conversation has started, by transcript id. Tests. */
  sideSessions?: () => Promise<Map<string, string[]>>
  /** The conversations deleted in the desktop app, by transcript id. Tests. */
  deletedSessions?: () => Promise<ReadonlySet<string>>
  /** The desktop app's own conversations, by transcript id. Tests. */
  knownSessions?: () => Promise<ReadonlySet<string>>
  /** The message the app says waits on the user's answer, by transcript id. Tests. */
  needsUser?: () => Promise<ReadonlyMap<string, string>>
  /** How often to look for questions closed, while one is open. Tests. */
  dismissalCheckIntervalMs?: number
  /** The end-of-turn boxes the user has closed, by tool-use id. Tests. */
  dismissedQuestions?: () => Promise<ReadonlySet<string>>
  /** How often to look for Claude Code waiting on the user to allow something. Tests. */
  waitingCheckIntervalMs?: number
  /** Which Claude Code processes say they are waiting on the user. Tests. */
  waitingHosts?: () => Promise<WaitingHost[]>
  /** When processes started, to tell a live one from a pid used again. Tests. */
  processStartTimes?: ProcessStartTimes
}

const HOST_CHECK_INTERVAL_MS = 2 * 60_000

/** Soon enough after a turn ends that a row about to be finished is not blue for long. */
const SERVICE_CHECK_INTERVAL_MS = 5_000

/** The longest a command goes before it is asked about again. Asking means a
 *  process of its own, and what a command is rarely changes once it is under way. */
const SERVICE_RECHECK_MAX_MS = 5 * 60_000

/** Often enough to add little to the wait for the app to write the close to disk. */
const DISMISSAL_CHECK_INTERVAL_MS = 2_000

/** Soon after the Allow buttons appear; a dozen small files to read. */
const WAITING_CHECK_INTERVAL_MS = 2_000

/** How long a process found alive is taken to still be; asking means a process of its own. */
const ALIVE_RECHECK_MS = 60_000

/** Soon enough that a turn ending just after starting a session rarely reads as
 *  finished first. Only changed files are read, so a look costs little. */
const SIDE_SESSION_CHECK_INTERVAL_MS = 5_000

/**
 * The longest a background command counts as out on its Claude Code being
 * open, from its launch. A training run takes hours; one left hanging
 * would otherwise keep its row blue — which cannot be cleared — for days.
 */
const COMMAND_OPEN_MAX_MS = 24 * 60 * 60_000

/** How old a command's launch is before its Claude Code is asked after —
 *  well before its launch alone stops counting. */
const HOST_CHECK_AFTER_MS = SESSION_BACKGROUND_WINDOW_MS / 2

export class ClaudeSource extends FileWatchingSource {
  readonly id = 'claude' as const
  readonly displayName = 'Claude Code'

  private readonly configDir: string
  /** Per-session title and activity, gathered as lines stream past. */
  private readonly sessions = new Map<string, SessionMeta>()
  /** Sessions whose title has already been looked up from the transcript. */
  private readonly titleResolved = new Set<string>()
  /** Questions still waiting on the user, per session: tool-use id → asked at. */
  private readonly openQuestions = new Map<string, Map<string, number>>()
  /** Background work started, per session, keyed by tool-use id. */
  private readonly launches = new Map<
    string,
    Map<string, { taskId: string | null; liveKey: string | null; ts: number; output?: string; owner?: string }>
  >()
  /** Work stopped by hand, per session: by TaskStop, or reported killed. */
  private readonly stopNotices = new NoticeLog()
  /**
   * Tool-use ids and task ids of background work that has reported back, with
   * when it last did. A task id can be sent back to work after reporting —
   * an agent given another round by SendMessage — so a report by task id only
   * counts for work launched before it.
   */
  private readonly settled = new Map<string, Map<string, number>>()
  /**
   * When each background agent or workflow last wrote its own transcript, per
   * session, keyed by liveKeyForFile. How long ago it *started* says nothing —
   * a workflow can run overnight — but going quiet does.
   */
  private readonly lastSign = new Map<string, Map<string, number>>()
  /**
   * When each background agent was last woken by a report of its own background
   * work, per session, keyed like lastSign. Woken after it reported back, it is
   * at work again until it reports back once more (see outstanding).
   */
  private readonly agentWokenAt = new Map<string, Map<string, number>>()
  /**
   * Reports of background work, per session. A late copy of an earlier report
   * is no report of its own, so it cannot pass for that of a round woken since.
   */
  private readonly reportNotices = new NoticeLog()
  /**
   * Tool-use ids of the desktop app's end-of-turn box, per session — so its
   * result, which comes straight back, reads as the turn ending rather than
   * work resuming.
   */
  private readonly wrapUpCalls = new Map<string, Set<string>>()
  /** Sessions where an end-of-turn box or a user reply has been seen live;
   *  the transcript scan then has nothing newer to say about the question. */
  private readonly questionSeenLive = new Set<string>()
  /**
   * Tool calls answered live, per session whose transcript is being scanned. The
   * scan may have read past them, or be yet to look at the question they answer,
   * so what it restores leaves these out: nothing else would close it afterwards.
   */
  private readonly answeredDuringScan = new Map<string, Set<string>>()
  /**
   * When each conversation's Claude Code was last found open, and when its open
   * processes started, for those with a long background command out. A command
   * writes nothing while it runs, so this is the only sign it is still going —
   * as long as the process that launched it is the one still open; see
   * checkHosts.
   */
  private readonly hostSeenOpen = new Map<string, { at: number; startedAt: number[] }>()
  private readonly hostCheckIntervalMs: number
  private readonly findOpenSessions: (sessionIds: ReadonlySet<string>) => Promise<Map<string, number[]>>
  private hostCheckRunning = false
  /**
   * Whether each background command was a service when last asked, per session,
   * by output file. A service never reports back, so its conversation waits on
   * nothing; see checkServices. `doubted`: seen at work since, the once.
   */
  private readonly services = new Map<string, Map<string, { service: boolean; doubted: boolean; at: number }>>()
  private readonly serviceCheckIntervalMs: number
  private readonly findServices: NonNullable<ClaudeSourceOptions['runningServices']>
  private serviceCheckRunning = false
  /** The sessions each conversation has started, by transcript id. */
  private sideSessionLinks = new Map<string, string[]>()
  private readonly sideSessionCheckIntervalMs: number
  private readonly readSideSessions: () => Promise<Map<string, string[]>>
  private readonly readDeletedSessions: () => Promise<ReadonlySet<string>>
  /** Conversations deleted in the desktop app: off the list, and kept off it. */
  private deletedSessions: ReadonlySet<string> = new Set()
  private readonly readKnownSessions: () => Promise<ReadonlySet<string>>
  /** The desktop app's own conversations; null until first read. */
  private knownToApp: ReadonlySet<string> | null = null
  /** Sessions whose transcript opens with a prompt a program sent, not the user. */
  private readonly startedByProgram = new Set<string>()
  private readonly readNeedsUser: () => Promise<ReadonlyMap<string, string>>
  /** The message the app says waits on the user's answer, by transcript id. */
  private needsUser: ReadonlyMap<string, string> = new Map()
  /** How each session's latest turn has ended, if it has. */
  private readonly turnEndings = new Map<string, TurnEnding>()
  /** Sessions whose transcript has been scanned, so their turn ending is all known. */
  private readonly turnEndingKnown = new Set<string>()
  private sideSessionCheckRunning = false
  /** The box behind each session's open end-of-turn question, by tool-use id. */
  private readonly wrapUpQuestionCalls = new Map<string, string>()
  /** The end-of-turn boxes the user has closed, by tool-use id. */
  private dismissedQuestions: ReadonlySet<string> = new Set()
  private readonly dismissalCheckIntervalMs: number
  private readonly readDismissedQuestions: () => Promise<ReadonlySet<string>>
  private dismissalCheckRunning = false
  /** Each session's last activity when the user last stopped its turn or closed its question. */
  private readonly closedByUserAt = new Map<string, number>()
  /** Sessions whose live Claude Code waits on the user, since when and whether to allow something. */
  private waitingOnUser = new Map<string, { since: number; permission: boolean }>()
  /** Whether a process was alive when last asked, by pid and start time. */
  private readonly aliveAt = new Map<string, { alive: boolean; at: number }>()
  private readonly waitingCheckIntervalMs: number
  private readonly readWaitingHosts: () => Promise<WaitingHost[]>
  private readonly startTimesOf: ProcessStartTimes
  private waitingCheckRunning = false

  constructor(options: ClaudeSourceOptions = {}) {
    super(options)
    this.configDir = options.configDir ?? claudeConfigDir()
    this.hostCheckIntervalMs = options.hostCheckIntervalMs ?? HOST_CHECK_INTERVAL_MS
    this.findOpenSessions = options.openSessions ?? ((ids) => openSessions(this.configDir, ids))
    this.serviceCheckIntervalMs = options.serviceCheckIntervalMs ?? SERVICE_CHECK_INTERVAL_MS
    this.findServices = options.runningServices ?? ((commands) => runningServices(this.configDir, commands))
    this.sideSessionCheckIntervalMs = options.sideSessionCheckIntervalMs ?? SIDE_SESSION_CHECK_INTERVAL_MS
    // One reader for both, so each changed file is read once per look.
    const desktop = desktopSessionReader(desktopSessionsDir())
    this.readSideSessions = options.sideSessions ?? (async () => (await desktop()).links)
    this.readDeletedSessions = options.deletedSessions ?? (async () => (await desktop()).deleted)
    this.readKnownSessions = options.knownSessions ?? (async () => (await desktop()).known)
    this.readNeedsUser = options.needsUser ?? (async () => (await desktop()).needsUser)
    this.dismissalCheckIntervalMs = options.dismissalCheckIntervalMs ?? DISMISSAL_CHECK_INTERVAL_MS
    this.readDismissedQuestions = options.dismissedQuestions ?? dismissedQuestionReader(desktopLocalStorageDir())
    this.waitingCheckIntervalMs = options.waitingCheckIntervalMs ?? WAITING_CHECK_INTERVAL_MS
    this.readWaitingHosts = options.waitingHosts ?? (() => waitingHosts(this.configDir))
    this.startTimesOf = options.processStartTimes ?? processStartTimes
  }

  override async watch(onEvents: (events: UsageEvent[]) => void): Promise<Watcher> {
    const watcher = await super.watch(onEvents)
    const timer = setInterval(() => void this.checkHosts(), this.hostCheckIntervalMs)
    timer.unref?.()
    const serviceTimer = setInterval(() => void this.checkServices(), this.serviceCheckIntervalMs)
    serviceTimer.unref?.()
    void this.checkSideSessions()
    const sideSessionTimer = setInterval(() => void this.checkSideSessions(), this.sideSessionCheckIntervalMs)
    sideSessionTimer.unref?.()
    // A first look regardless: a question recovered from a transcript may be
    // one closed while the app was not running.
    void this.checkDismissals()
    const dismissalTimer = setInterval(() => {
      if (this.wrapUpQuestionCalls.size > 0) void this.checkDismissals()
    }, this.dismissalCheckIntervalMs)
    dismissalTimer.unref?.()
    const waitingTimer = setInterval(() => void this.checkWaiting(), this.waitingCheckIntervalMs)
    waitingTimer.unref?.()
    return {
      close: async () => {
        clearInterval(timer)
        clearInterval(serviceTimer)
        clearInterval(sideSessionTimer)
        clearInterval(dismissalTimer)
        clearInterval(waitingTimer)
        await watcher.close()
      },
    }
  }

  /**
   * Which sessions' Claude Code waits on the user, as its own file says (see
   * waitingHosts). A permission request is visible nowhere else: its tool call
   * reads as work in progress. Only a process still alive counts, and whether it
   * is costs a process of its own to ask, so the answer is kept for a minute.
   */
  private async checkWaiting(): Promise<void> {
    if (this.waitingCheckRunning) return
    this.waitingCheckRunning = true
    try {
      const hosts = await this.readWaitingHosts()
      const now = Date.now()
      const keyOf = (host: WaitingHost) => `${host.pid}:${host.procStart}`
      const unknown = hosts.filter((host) => (now - (this.aliveAt.get(keyOf(host))?.at ?? -Infinity)) >= ALIVE_RECHECK_MS)
      if (unknown.length > 0) {
        const started = await this.startTimesOf(unknown.map((host) => host.pid))
        for (const host of unknown) this.aliveAt.set(keyOf(host), { alive: started.get(host.pid) === host.procStart, at: now })
      }
      const next = new Map<string, { since: number; permission: boolean }>()
      for (const host of hosts) {
        if (!this.aliveAt.get(keyOf(host))?.alive) continue
        next.set(host.sessionId, { since: host.since, permission: /permission/i.test(host.waitingFor ?? '') })
      }
      this.waitingOnUser = next
      for (const key of this.aliveAt.keys()) if (!hosts.some((host) => keyOf(host) === key)) this.aliveAt.delete(key)

      // Waiting since before the app started, it has written nothing since, and
      // nothing else would put it on the list; its transcript does.
      if (this.live) {
        for (const sessionId of next.keys()) {
          if (this.titleResolved.has(sessionId) || this.deletedSessions.has(sessionId)) continue
          const file = await this.findMainTranscript(sessionId)
          if (file) this.resolveTitle(sessionId, file, true)
        }
      }
    } catch {
      // Unknown this round; what was last read still stands.
    } finally {
      this.waitingCheckRunning = false
    }
  }

  private async checkDismissals(): Promise<void> {
    if (this.dismissalCheckRunning) return
    this.dismissalCheckRunning = true
    try {
      this.dismissedQuestions = await this.readDismissedQuestions()
      this.closeDismissedQuestions()
    } catch {
      // Unknown this round; the question stands until the next look.
    } finally {
      this.dismissalCheckRunning = false
    }
  }

  private closeDismissedQuestions(): void {
    for (const [sessionId, callId] of this.wrapUpQuestionCalls) {
      if (!this.dismissedQuestions.has(callId)) continue
      this.closeWrapUpQuestion(sessionId)
      this.noteClosedByUser(sessionId)
    }
  }

  /**
   * Takes a conversation off the list: deleted in the app, or its transcript gone.
   * A question it was asking can no longer be answered, and would otherwise hold
   * the row yellow, which cannot be clicked away, for hours.
   */
  private forgetSession(sessionId: string): void {
    if (!this.sessions.has(sessionId)) return
    this.sessions.delete(sessionId)
    this.openQuestions.delete(sessionId)
    this.wrapUpQuestionCalls.delete(sessionId)
    this.turnEndings.delete(sessionId)
    this.turnEndingKnown.delete(sessionId)
    this.closedByUserAt.delete(sessionId)
    // Should the transcript come back after all, it is scanned afresh.
    this.titleResolved.delete(sessionId)
  }

  protected override onFileRemoved(file: string): void {
    // Only the conversation's own transcript; a background agent's going says nothing.
    if (!file.toLowerCase().endsWith('.jsonl') || liveKeyForFile(file) !== null) return
    this.forgetSession(basename(file, '.jsonl'))
  }

  private noteClosedByUser(sessionId: string): void {
    const lastActivity = this.sessions.get(sessionId)?.lastActivityTs
    if (lastActivity !== undefined) this.closedByUserAt.set(sessionId, lastActivity)
  }

  private closeWrapUpQuestion(sessionId: string): void {
    this.openQuestions.get(sessionId)?.delete(WRAP_UP_QUESTION)
    this.wrapUpQuestionCalls.delete(sessionId)
  }

  private async checkSideSessions(): Promise<void> {
    if (this.sideSessionCheckRunning) return
    this.sideSessionCheckRunning = true
    try {
      this.sideSessionLinks = await this.readSideSessions()
      this.deletedSessions = await this.readDeletedSessions()
      for (const sessionId of this.deletedSessions) this.forgetSession(sessionId)
      this.knownToApp = await this.readKnownSessions()
      this.needsUser = await this.readNeedsUser()
      await this.listWaitingParents()
    } catch {
      // Unknown this round; what was last read still stands.
    } finally {
      this.sideSessionCheckRunning = false
    }
  }

  /**
   * Lists a conversation that is waiting on a session it started but has written
   * nothing since the app started. A background agent's records carry the id of
   * the conversation that launched it, which puts that on the list after a
   * restart; a side session's records carry only its own.
   */
  private async listWaitingParents(): Promise<void> {
    // Its scan runs once, and could not list it while watching is not live.
    if (!this.live) return
    const now = Date.now()
    for (const parentId of this.sideSessionLinks.keys()) {
      // Scanned already means listed already, or nothing to list it by.
      if (this.titleResolved.has(parentId) || this.sideSessionsAtWork(parentId, now).length === 0) continue
      const file = await this.findMainTranscript(parentId)
      if (file) this.resolveTitle(parentId, file, true)
    }
  }

  private async findMainTranscript(sessionId: string): Promise<string | null> {
    const projects = claudeProjectsDir(this.configDir)
    for (const project of await readdir(projects)) {
      const file = join(projects, project, `${sessionId}.jsonl`)
      if (await stat(file).then(() => true, () => false)) return file
    }
    return null
  }

  /**
   * Asks whether the Claude Code behind each long background command is still
   * open. Only while one is out and getting old, which is rare — the check
   * starts a process of its own.
   */
  private async checkHosts(): Promise<void> {
    if (this.hostCheckRunning) return
    const now = Date.now()
    const wanted = new Set<string>()
    for (const sessionId of this.launches.keys()) {
      for (const launch of this.awaited(sessionId)) {
        const age = now - launch.ts
        if (launch.liveKey === null && age >= HOST_CHECK_AFTER_MS && age < COMMAND_OPEN_MAX_MS) wanted.add(sessionId)
      }
    }
    for (const sessionId of [...this.hostSeenOpen.keys()]) if (!wanted.has(sessionId)) this.hostSeenOpen.delete(sessionId)
    if (wanted.size === 0) return

    this.hostCheckRunning = true
    try {
      const open = await this.findOpenSessions(wanted)
      for (const sessionId of wanted) {
        const startedAt = open.get(sessionId)
        if (startedAt && startedAt.length > 0) this.hostSeenOpen.set(sessionId, { at: now, startedAt })
        // Closed: nothing it started can report back any more.
        else this.hostSeenOpen.delete(sessionId)
      }
    } catch {
      // Unknown this round; the next one asks again.
    } finally {
      this.hostCheckRunning = false
    }
  }

  /**
   * Asks which background commands are services left running for the user, once
   * the turn is over and they are all it could be waiting on. A new command is
   * asked about soon and an old one seldom: a server just started has yet to open
   * its port, while a job hours in will not turn into one.
   *
   * What is once found a service stays one until seen at work twice running. Rows
   * turn blue again otherwise, and one the user cleared comes back, on a shell
   * stirring for a moment or on Claude Code closing and nothing being left to see.
   */
  private async checkServices(): Promise<void> {
    if (this.serviceCheckRunning) return
    const now = Date.now()
    const commands = new Map<string, string[]>()
    let due = false
    for (const sessionId of this.launches.keys()) {
      if (this.sessions.get(sessionId)?.turnState !== 'finished') continue
      const known = this.services.get(sessionId)
      for (const launch of this.outstanding(sessionId)) {
        const age = now - launch.ts
        if (launch.output === undefined || age >= COMMAND_OPEN_MAX_MS) continue
        commands.set(sessionId, [...(commands.get(sessionId) ?? []), launch.output])
        const last = known?.get(launch.output)
        const soon = 2 * this.serviceCheckIntervalMs
        const wait = last?.doubted ? soon : Math.min(SERVICE_RECHECK_MAX_MS, Math.max(soon, age / 4))
        if (now - (last?.at ?? -Infinity) >= wait) due = true
      }
    }
    if (!due) return

    this.serviceCheckRunning = true
    try {
      const found = await this.findServices(commands).catch(() => null)
      for (const [sessionId, outputs] of commands) {
        const known = this.services.get(sessionId)
        const verdict = (output: string) => {
          const { service, doubted } = known?.get(output) ?? { service: false, doubted: false }
          const answer = found?.get(output)
          // With no answer, what was known stands until it is time to ask again.
          if (answer === undefined) return { service, doubted: false, at: now }
          return { service: answer || (service && !doubted), doubted: service && !answer && !doubted, at: now }
        }
        this.services.set(sessionId, new Map(outputs.map((output) => [output, verdict(output)])))
      }
    } finally {
      this.serviceCheckRunning = false
    }
  }

  /**
   * Background work a session started and has not heard back from.
   *
   * A background agent that reported back counts again once its own background
   * work wakes it up, until it reports back once more: in between it is at work,
   * and the desktop app shows it so. Only its latest round, the one a wake belongs to.
   */
  private outstanding(sessionId: string): Array<{ taskId: string | null; liveKey: string | null; ts: number; output?: string }> {
    const settled = this.settled.get(sessionId)
    const reportedAt = (id: string | null) => (id === null ? -Infinity : (settled?.get(id) ?? -Infinity))
    const settledSince = (id: string | null, ts: number) => reportedAt(id) >= ts
    const launches = [...(this.launches.get(sessionId) ?? new Map()).entries()]
    const latestRound = new Map<string, { toolUseId: string; ts: number }>()
    for (const [toolUseId, launch] of launches) {
      if (!launch.liveKey?.startsWith('agent:')) continue
      const latest = latestRound.get(launch.liveKey)
      if (!latest || launch.ts >= latest.ts) latestRound.set(launch.liveKey, { toolUseId, ts: launch.ts })
    }
    const woken = this.agentWokenAt.get(sessionId)
    // An agent stopped by hand is woken by nothing, so its work left running waits on no one.
    const ownerStopped = (launch: { owner?: string; ts: number }) =>
      launch.owner !== undefined &&
      this.stopNotices.times(sessionId, launch.owner.slice('agent:'.length)).some((at) => at >= launch.ts)
    // When the latest report naming an id was made; a later copy of it is no news.
    const newsAt = (id: string | null) => {
      const times = this.reportNotices.times(sessionId, id)
      return times.length > 0 ? Math.max(...times) : reportedAt(id)
    }
    return launches
      .filter(([toolUseId, launch]) => {
        if (ownerStopped(launch)) return false
        if (settled?.has(toolUseId) !== true && !settledSince(launch.taskId, launch.ts)) return true
        if (!launch.liveKey || latestRound.get(launch.liveKey)?.toolUseId !== toolUseId) return false
        const wokeAt = woken?.get(launch.liveKey)
        return wokeAt !== undefined && wokeAt > Math.max(newsAt(toolUseId), newsAt(launch.taskId))
      })
      .map(([, launch]) => launch)
  }

  /**
   * Folds in what a background agent's own record says (see agentWorkSignalsOf):
   * work it left running, and a report of that work waking it up again.
   */
  private applyAgentWork(work: AgentWorkSignals, agentKey: string): void {
    this.applySignals(work, false, agentKey)
    if (!work.woke || !Number.isFinite(work.at)) return
    let woken = this.agentWokenAt.get(work.sessionId)
    if (!woken) this.agentWokenAt.set(work.sessionId, (woken = new Map()))
    if (work.at > (woken.get(agentKey) ?? -Infinity)) woken.set(agentKey, work.at)
  }

  /** Every conversation seen running, newest activity first. */
  listSessions(): SessionMeta[] {
    const now = Date.now()
    return [...this.sessions.values()]
      // A session known only from a title record has no activity yet, and
      // would otherwise be listed as already stopped before it ever ran.
      .filter((session) => session.lastActivityTs > 0)
      .filter((session) => !this.isProgramRun(session.sessionId))
      .map((session) => this.withSignals(session, now))
      .sort((a, b) => b.lastActivityTs - a.lastActivityTs)
  }

  /**
   * Whether a session is a program's run rather than a conversation of the user's:
   * one a program started, as its first prompt records (`turnOrigin: "sdk"`), and
   * the desktop app does not have. Test harnesses and bots run Claude this way, in
   * throwaway folders; every one finished as an untitled red row to click away.
   * A session Claude started for a conversation is also started by a program, but
   * the app has it. Until the app's conversations have been read, nothing is left out.
   */
  private isProgramRun(sessionId: string): boolean {
    return this.startedByProgram.has(sessionId) && this.knownToApp !== null && !this.knownToApp.has(sessionId)
  }

  /** What of that will report back. A service left running never does. */
  private awaited(sessionId: string): ReturnType<ClaudeSource['outstanding']> {
    const services = this.services.get(sessionId)
    return this.outstanding(sessionId).filter(({ output }) => output === undefined || services?.get(output)?.service !== true)
  }

  /** When each piece of a session's outstanding background work was last seen at it. */
  private backgroundSeenAt(sessionId: string): number[] {
    const signs = this.lastSign.get(sessionId)
    const hostOpen = this.hostSeenOpen.get(sessionId)
    return this.awaited(sessionId).map((launch) => {
      const seen = Math.max(launch.ts, (launch.liveKey && signs?.get(launch.liveKey)) || 0)
      if (launch.liveKey !== null || hostOpen === undefined) return seen
      // Only the process that launched the command: one started since — Claude
      // Code restarted, the conversation reopened — took none of it over.
      if (!hostOpen.startedAt.some((startedAt) => startedAt <= launch.ts)) return seen
      // Its Claude Code still open: still going — but counted out a day after
      // its launch at most, the window after its last sign included.
      return Math.max(seen, Math.min(hostOpen.at, launch.ts + COMMAND_OPEN_MAX_MS - SESSION_BACKGROUND_WINDOW_MS))
    })
  }

  /**
   * When each session this conversation started, and still at work, was last
   * seen so. Such a session has a row of its own, and this goes by what that row
   * shows: one asking the user something is yellow there and leaves nothing for
   * this conversation to wait on, and one gone quiet reads as stopped well before
   * the background window would run out. `visited` guards against links leading
   * back on themselves.
   */
  private sideSessionsAtWork(sessionId: string, now: number, visited: ReadonlySet<string> = new Set()): number[] {
    const path = new Set([...visited, sessionId])
    return (this.sideSessionLinks.get(sessionId) ?? []).flatMap((childId) => {
      const child = this.sessions.get(childId)
      if (!child || path.has(childId)) return []
      const row = this.withSignals(child, now, path)
      const status = sessionStatus(row, now)
      if (status !== 'working' && status !== 'background') return []
      return [Math.max(child.lastActivityTs, ...(row.backgroundSeenAt ?? []))]
    })
  }

  /** Attaches the open questions and outstanding background work. */
  private withSignals(session: SessionMeta, now: number, visited: ReadonlySet<string> = new Set()): SessionMeta {
    const open = this.openQuestions.get(session.sessionId)
    const backgroundSeenAt = [
      ...this.backgroundSeenAt(session.sessionId),
      ...this.sideSessionsAtWork(session.sessionId, now, visited),
    ]
    // The end-of-turn box's question waits while the model is back at work —
    // woken by background work reporting, say — and stands again once it
    // stops. Its box ends the turn, so working means it has resumed since. A
    // question tool, by contrast, holds the turn open until it is answered.
    const asked = [...(open ?? new Map<string, number>()).entries()]
      .filter(([id]) => !(id === WRAP_UP_QUESTION && session.turnState === 'working'))
      .map(([, ts]) => ts)
    // Claude Code's own word that it waits on the user, Allow buttons included.
    const waiting = this.waitingOnUser.get(session.sessionId)
    if (waiting) asked.push(waiting.since)
    const askedInWords = session.turnState === 'finished' ? this.askedInWordsAt(session.sessionId) : null
    if (askedInWords !== null) asked.push(askedInWords)
    return {
      ...session,
      askingSince: asked.length > 0 ? Math.min(...asked) : null,
      backgroundSeenAt,
      closedByUser: this.closedByUserAt.get(session.sessionId) === session.lastActivityTs,
      waitingForPermission: waiting?.permission ?? false,
    }
  }

  /**
   * When a turn ended by asking the user something in its own words, with no box:
   * the desktop app's summary of that very message says it left them something to
   * do. A box in the turn has the say instead. And a question closed with the box's
   * X stays closed until the user next writes: the app's summary of a later turn,
   * background work waking the model, can carry the same need on.
   */
  private askedInWordsAt(sessionId: string): number | null {
    const ending = this.turnEndings.get(sessionId)
    if (!ending?.closing || ending.boxed || !this.turnEndingKnown.has(sessionId)) return null
    if (this.needsUser.get(sessionId) !== ending.closing.uuid) return null
    if (ending.askedCall !== null && this.dismissedQuestions.has(ending.askedCall)) return null
    return ending.closing.ts
  }

  /**
   * Folds one record's signals into the per-session state.
   *
   * Background work is order-independent — launches and reports are each
   * recorded and only compared when listing — because the transcript scan for
   * work started before the app was watching races the live tail. Questions
   * are tracked live only, in order; the transcript scan adds what was still
   * open before the app was watching, once a session is on the list.
   */
  private applySignals(signals: ClaudeSignals, includeQuestions: boolean, owner?: string): void {
    const { sessionId } = signals

    if (includeQuestions) {
      let open = this.openQuestions.get(sessionId)
      if (!open && (signals.asked.length > 0 || signals.wrapUps.length > 0)) {
        this.openQuestions.set(sessionId, (open = new Map()))
      }
      for (const question of signals.asked) open!.set(question.id, question.ts)
      for (const id of signals.answered) {
        open?.delete(id)
        this.answeredDuringScan.get(sessionId)?.add(id)
      }

      // The end-of-turn box: the latest one says whether a question is open,
      // and only the user closes it, by replying or with its X (see
      // checkDismissals) — background work waking the turn up again does not.
      for (const wrapUp of signals.wrapUps) {
        let calls = this.wrapUpCalls.get(sessionId)
        if (!calls) this.wrapUpCalls.set(sessionId, (calls = new Set()))
        calls.add(wrapUp.id)
        if (wrapUp.ask) {
          open!.set(WRAP_UP_QUESTION, wrapUp.ts)
          this.wrapUpQuestionCalls.set(sessionId, wrapUp.id)
        } else {
          this.closeWrapUpQuestion(sessionId)
        }
      }
      // Read late, catching up after a restart, it may be closed already.
      if (signals.wrapUps.length > 0) this.closeDismissedQuestions()
      if (signals.humanPrompt) this.closeWrapUpQuestion(sessionId)
      if (signals.wrapUps.length > 0 || signals.humanPrompt) this.questionSeenLive.add(sessionId)
    }

    if (signals.launched.length > 0) {
      let launched = this.launches.get(sessionId)
      if (!launched) this.launches.set(sessionId, (launched = new Map()))
      for (const { toolUseId, ...launch } of signals.launched) {
        launched.set(toolUseId, { ...launch, ...(owner ? { owner } : {}) })
      }
    }

    if (signals.stopped.length > 0) {
      const at = Number.isFinite(signals.at) ? signals.at : Infinity
      for (const notice of signals.stopped) this.stopNotices.add(sessionId, notice, at)
    }

    if (signals.settled.length > 0) {
      let settled = this.settled.get(sessionId)
      if (!settled) this.settled.set(sessionId, (settled = new Map()))
      // A report that does not say when settles whatever it names.
      const at = Number.isFinite(signals.at) ? signals.at : Infinity
      for (const id of signals.settled) settled.set(id, Math.max(settled.get(id) ?? -Infinity, at))
      // A settle with no notice text of its own — a stop by hand — is an event by itself.
      const reported = new Set(signals.reports.map((report) => report.id))
      for (const notice of signals.reports) this.reportNotices.add(sessionId, notice, at)
      for (const id of signals.settled) {
        if (!reported.has(id)) this.reportNotices.add(sessionId, { id, key: 'settled', queued: true }, at)
      }
    }

    // A monitor's event: still going, as of when it was written.
    if (Number.isFinite(signals.at)) {
      for (const taskId of signals.progressed) this.noteSignOfLife(sessionId, `task:${taskId}`, signals.at)
    }
  }

  /** Records that a background agent or workflow was at work at `ts`. */
  private noteSignOfLife(sessionId: string, liveKey: string, ts: number): void {
    let signs = this.lastSign.get(sessionId)
    if (!signs) this.lastSign.set(sessionId, (signs = new Map()))
    if (ts > (signs.get(liveKey) ?? 0)) signs.set(liveKey, ts)
  }

  /**
   * Recovers a conversation's title and true run start by scanning its
   * transcript once, in the background.
   *
   * Both are invisible to live tailing after a restart. Titles have their own
   * record type, so they sit behind the saved read offset and are never seen
   * again — every running conversation would read "(未命名對話)". And a run
   * already underway would appear to have started when the app launched, so a
   * session going for an hour would show a few seconds.
   *
   * The whole file is read because both answers depend on it: the *last* title
   * wins (Claude Code rewrites it as the subject becomes clearer), and the run
   * start is the first record after the last long gap.
   *
   * Always the main transcript, whichever file the session was first heard
   * from: this runs once per session, and after a restart the first line read
   * is often a background agent's, whose file holds neither the title nor the
   * launches.
   *
   * It also recovers where the main conversation's turn stands. A session
   * first heard from through a background agent — the app restarted while a
   * workflow ran — would otherwise never learn that the turn had already
   * ended, and would show as stopped instead of waiting on that workflow.
   *
   * With `listing`, it also puts the session on the list, as of its last activity
   * in the file. Not the file's own time: a rename writes to it, and is no activity.
   */
  private resolveTitle(sessionId: string, file: string, listing = false): void {
    if (this.titleResolved.has(sessionId)) return
    this.titleResolved.add(sessionId)

    void (async () => {
      try {
        let title: string | null = null
        let runStart = 0
        let previousTs = 0
        let turnState: TurnState = 'unknown'
        let project: string | null = null
        let lastActivity = 0
        // Who sent the first prompt: the user, or a program (see isProgramRun).
        let firstPromptFrom: unknown
        let firstPromptSeen = false
        // The end-of-turn box, as of the end of the file: its calls, so their
        // results read as the turn ending, and when its question was asked if
        // nothing after it answered or replaced it.
        const wrapUpIds = new Set<string>()
        let openWrapUpQuestion: number | null = null
        let openWrapUpCall: string | null = null
        // The question tools too, each open until its result.
        const openQuestionTools = new Map<string, number>()
        const answeredLive = new Set<string>()
        this.answeredDuringScan.set(sessionId, answeredLive)
        const ending = newTurnEnding()
        const main = mainTranscriptFor(file, sessionId)

        // How recently each background agent and workflow wrote, from its
        // files: after a restart nothing may have been read from them yet.
        const subagents = join(dirname(main), sessionId, 'subagents')
        for (const path of await walkFiles(subagents, (p) => p.endsWith('.jsonl'))) {
          const key = liveKeyForFile(path)
          const modified = key ? await stat(path).then((s) => s.mtimeMs).catch(() => 0) : 0
          if (key && modified > 0) this.noteSignOfLife(sessionId, key, modified)
          // What a background agent left running when it reported back (see
          // agentWorkSignalsOf). One quiet for a day has nothing still going.
          if (key?.startsWith('agent:') && Date.now() - modified < COMMAND_OPEN_MAX_MS) {
            try {
              for await (const batch of readAllLines(path)) {
                await forEachInSlices(batch.lines, (line) => {
                  const work = parseAgentWorkSignals(line)
                  if (work?.sessionId === sessionId) this.applyAgentWork(work, key)
                })
              }
            } catch {
              // Unreadable; the conversation's own transcript still counts.
            }
          }
        }

        for await (const batch of readAllLines(main)) {
          // In slices: a whole transcript runs to tens of megabytes; see
          // PARSE_SLICE_MS.
          await forEachInSlices(batch.lines, (line) => {
            const record = parseRecord(line)
            if (record === undefined) return

            const meta = claudeTitleOf(record)
            if (meta?.title) {
              title = meta.title
              return
            }

            if (!firstPromptSeen && record?.type === 'user' && record.isSidechain !== true) {
              firstPromptSeen = true
              firstPromptFrom = record.turnOrigin
            }
            if (record?.sessionId === sessionId) foldTurnEnding(ending, record)

            // Background work launched before the app was watching would
            // otherwise make the turn ending look like plain finished.
            const signals = claudeSignalsOf(record)
            if (signals?.sessionId === sessionId) {
              this.applySignals(signals, false)
              for (const wrapUp of signals.wrapUps) {
                wrapUpIds.add(wrapUp.id)
                openWrapUpQuestion = wrapUp.ask ? wrapUp.ts : null
                openWrapUpCall = wrapUp.id
              }
              for (const question of signals.asked) openQuestionTools.set(question.id, question.ts)
              for (const id of signals.answered) openQuestionTools.delete(id)
              if (signals.humanPrompt) openWrapUpQuestion = null
            }

            // Where the turn stands, by the same rules as the live path.
            const event = claudeUsageOf(record)
            if (event) {
              const context = sessionContextOfRecord(record)
              if (context.turnState !== 'unknown') turnState = context.turnState
              project = context.project ?? project
              lastActivity = Math.max(lastActivity, event.ts)
            } else {
              const activity = claudeActivityOf(record)
              if (activity) lastActivity = Math.max(lastActivity, activity.ts)
              if (activity && !activity.isSidechain) turnState = endsTurn(record, wrapUpIds) ? 'finished' : 'working'
            }
            if (!event) return

            // Same rule the live path and the running/stopped dot both use.
            if (previousTs === 0 || event.ts - previousTs > SESSION_ACTIVE_WINDOW_MS) runStart = event.ts
            previousTs = event.ts
          })
        }

        if (firstPromptFrom === 'sdk') this.startedByProgram.add(sessionId)

        // What was seen live is newer; the file fills in what came before it.
        const live = this.turnEndings.get(sessionId)
        if (!live) {
          this.turnEndings.set(sessionId, ending)
        } else {
          if (!live.promptSeen) live.boxed ||= ending.boxed
          if (!live.humanSeen) live.askedCall ??= ending.askedCall
        }
        this.turnEndingKnown.add(sessionId)
        if (listing && lastActivity > 0) this.touch(sessionId, { lastActivityTs: lastActivity })

        const existing = this.sessions.get(sessionId)
        if (!existing) return

        this.sessions.set(sessionId, {
          ...existing,
          // A title seen live in the meantime is newer, so it wins.
          title: existing.title ?? title,
          project: existing.project ?? project,
          // Only ever move the start earlier — never claim a run began later
          // than something already observed.
          startedAt: runStart > 0 ? Math.min(existing.startedAt, runStart) : existing.startedAt,
          // Anything the main thread said live is newer than the file.
          turnState: existing.turnState === 'unknown' ? turnState : existing.turnState,
        })

        // An end-of-turn question still unanswered when the app started. Not
        // if the box or a reply has been seen live since: that is newer.
        if (openWrapUpQuestion !== null && !this.questionSeenLive.has(sessionId)) {
          let open = this.openQuestions.get(sessionId)
          if (!open) this.openQuestions.set(sessionId, (open = new Map()))
          open.set(WRAP_UP_QUESTION, openWrapUpQuestion)
          if (openWrapUpCall !== null) this.wrapUpQuestionCalls.set(sessionId, openWrapUpCall)
          this.closeDismissedQuestions()
        }

        // A question tool still unanswered when the app started.
        for (const id of answeredLive) openQuestionTools.delete(id)
        if (openQuestionTools.size > 0) {
          let open = this.openQuestions.get(sessionId)
          if (!open) this.openQuestions.set(sessionId, (open = new Map()))
          for (const [id, ts] of openQuestionTools) open.set(id, ts)
        }
      } catch {
        // Unreadable transcript; the row keeps whatever live tailing gave it.
        // One only this scan would list has no row, so the next look tries again.
        if (listing) this.titleResolved.delete(sessionId)
      } finally {
        this.answeredDuringScan.delete(sessionId)
      }
    })()
  }

  private touch(sessionId: string, patch: Partial<SessionMeta>): void {
    // Titles can arrive before the session has produced usage; only start
    // tracking once it is genuinely running under observation.
    if (!this.live && !this.sessions.has(sessionId)) return
    // Its last records can still land while the app stops a deleted conversation.
    if (this.deletedSessions.has(sessionId)) return
    this.sessions.set(sessionId, mergeSessionActivity(this.sessions.get(sessionId), sessionId, 'claude', patch))
  }

  protected override get logRoot(): string {
    return claudeProjectsDir(this.configDir)
  }

  protected override get configRoot(): string {
    return this.configDir
  }

  protected override get noDataDetail(): string {
    return 'Claude Code is installed but has no session transcripts yet'
  }

  protected override matches(path: string): boolean {
    return path.toLowerCase().endsWith('.jsonl')
  }

  protected override parseLine(line: string, file: string): UsageEvent | null {
    // Parsed once and shared by everything below; see parseRecord.
    const record = parseRecord(line)
    if (record === undefined) return null

    // A background agent or workflow writing its own transcript is alive.
    if (this.live && record?.isSidechain === true && typeof record.sessionId === 'string') {
      const key = liveKeyForFile(file)
      const ts = Date.parse(record.timestamp)
      if (key) this.noteSignOfLife(record.sessionId, key, Number.isFinite(ts) ? ts : Date.now())
      // And what it left running when it reported back.
      if (key?.startsWith('agent:')) {
        const work = agentWorkSignalsOf(record)
        if (work) this.applyAgentWork(work, key)
      }
    }

    // Questions and background work can sit on any record type, so they are
    // read before the branches below decide what kind of record this is.
    if (this.live) {
      const signals = claudeSignalsOf(record)
      if (signals) this.applySignals(signals, true)
      if (typeof record?.sessionId === 'string') {
        // Kept only once a record has had something to say: an empty one would
        // stand in the way of what the transcript scan recovers.
        const ending = this.turnEndings.get(record.sessionId) ?? newTurnEnding()
        if (foldTurnEnding(ending, record)) this.turnEndings.set(record.sessionId, ending)
      }
    }

    // Titles arrive on their own record type, separate from usage. Reading both
    // in the one pass keeps the running-conversation list current without a
    // second sweep over the transcripts.
    const meta = claudeTitleOf(record)
    if (meta) {
      this.touch(meta.sessionId, meta)
      return null
    }

    const event = claudeUsageOf(record)
    if (event && this.live) {
      const context = sessionContextOfRecord(record)
      if (context.sessionId) {
        this.touch(context.sessionId, {
          lastActivityTs: event.ts,
          project: context.project,
          turnState: context.turnState,
        })
        this.resolveTitle(context.sessionId, file)
      }
      return event
    }

    // Activity that carries no usage: a submitted prompt, or a tool result
    // coming back. These land well before the model has finished responding —
    // measured at a median of 7 seconds earlier and up to two minutes on a
    // heavy first turn — so they are what makes a session show as running
    // promptly rather than only once it has produced tokens. They also keep
    // the dot lit through long tool sequences that generate no usage records.
    if (this.live && event === null) {
      const activity = claudeActivityOf(record)
      if (activity) {
        this.touch(activity.sessionId, {
          lastActivityTs: activity.ts,
          project: sessionContextOfRecord(record).project,
          // A prompt or a returning tool result means work is underway again —
          // on the main thread. A subagent's tool calls say nothing about the
          // conversation: a background agent works on after the turn has ended.
          // And the end-of-turn box's own result, or the user stopping it, is
          // the turn ending.
          turnState: activity.isSidechain
            ? 'unknown'
            : endsTurn(record, this.wrapUpCalls.get(activity.sessionId))
              ? 'finished'
              : 'working',
        })
        if (!activity.isSidechain && isInterruption(record)) this.noteClosedByUser(activity.sessionId)
        this.resolveTitle(activity.sessionId, file)
      }
    }

    return event
  }
}

/**
 * Reads a non-usage activity record — a user prompt or a tool result.
 *
 * Deliberately separate from usage parsing: these must never contribute to the
 * token maths, only to whether a conversation counts as running.
 */
export function parseClaudeActivityLine(
  line: string,
): { sessionId: string; ts: number; isSidechain: boolean } | null {
  // Cheap prefilter before committing to a JSON parse on every line.
  if (!line.includes('"user"') && !line.includes('queued_command')) return null
  return claudeActivityOf(parseRecord(line))
}

function claudeActivityOf(record: any): { sessionId: string; ts: number; isSidechain: boolean } | null {
  // The user's message handed over mid-turn is a prompt too; see isQueuedHumanPrompt.
  const queuedPrompt =
    record?.type === 'attachment' && record.attachment?.type === 'queued_command' && isQueuedHumanPrompt(record.attachment)
  if (record?.type !== 'user' && !queuedPrompt) return null

  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
  const ts = Date.parse(record.timestamp)
  if (!sessionId || !Number.isFinite(ts)) return null

  return { sessionId, ts, isSidechain: record.isSidechain === true }
}

/** Pulls a title out of a `custom-title` record. */
export function parseClaudeSessionLine(line: string): Partial<SessionMeta> & { sessionId: string } | null {
  if (!line.includes('custom-title')) return null
  return claudeTitleOf(parseRecord(line))
}

function claudeTitleOf(record: any): Partial<SessionMeta> & { sessionId: string } | null {
  if (record?.type !== 'custom-title') return null
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
  const title = typeof record.customTitle === 'string' ? record.customTitle : ''
  if (!sessionId || !title) return null

  return { sessionId, title }
}

/**
 * Session-level fields from one record, read in a single parse.
 *
 * `stopReason` is what makes prompt "is it still working?" answerable: Claude
 * Code writes `tool_use` while a turn is still going and `end_turn` once it is
 * waiting for the user.
 */
export function sessionContextOf(line: string): SessionContext {
  return sessionContextOfRecord(parseRecord(line))
}

interface SessionContext {
  sessionId: string | null
  project: string | null
  turnState: TurnState
}

function sessionContextOfRecord(record: any): SessionContext {
  const sessionId = typeof record?.sessionId === 'string' && record.sessionId.length > 0 ? record.sessionId : null

  const cwd = record?.cwd
  const project =
    typeof cwd === 'string' && cwd.length > 0 ? (cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? null) : null

  // A subagent finishing is not the conversation finishing. Sidechain turns
  // end with `end_turn` of their own while the main thread carries on, so
  // their markers must not close the parent session.
  if (record?.isSidechain === true) {
    return { sessionId, project, turnState: 'unknown' }
  }

  // A stop sequence ends the turn as surely as end_turn does; it shows up as
  // the trailing line after the desktop app's end-of-turn box.
  const reason = record?.message?.stop_reason
  const turnState: TurnState =
    reason === 'end_turn' || reason === 'stop_sequence' ? 'finished' : typeof reason === 'string' ? 'working' : 'unknown'

  return { sessionId, project, turnState }
}

/** Tools that block on the user's answer rather than doing any work. */
const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])

const NOTIFICATION_PREFIX = '<task-notification>'

/**
 * What one record says about questions to the user and background work.
 *
 * Everything is keyed by tool-use id, because none of it can be read off the
 * latest record alone. Tool calls sent alongside a question return before the
 * user answers it; background work reports back turns later, possibly while
 * the model is busy with something else.
 */
export interface ClaudeSignals {
  sessionId: string
  /** Questions put to the user, by tool-use id. */
  asked: Array<{ id: string; ts: number }>
  /** Tool calls whose results came back — answering any question among them. */
  answered: string[]
  /** Background work started: agents, workflows, background commands. */
  launched: Array<{
    toolUseId: string
    taskId: string | null
    /** Where its own transcript shows it alive (see liveKeyForFile); null for
     *  a background command, which writes none. */
    liveKey: string | null
    ts: number
    /** Where a background command's output goes. */
    output?: string
  }>
  /** Tool-use ids and task ids of background work that has reported back. */
  settled: string[]
  /** The same reports, as notices: see NoticeLog. */
  reports: Notice[]
  /** Work stopped by hand, by task id: by TaskStop, or reported killed. */
  stopped: Notice[]
  /** Task ids of background work that reported progress without ending. */
  progressed: string[]
  /** When the record was written; NaN when it does not say. */
  at: number
  /**
   * The desktop app's end-of-turn box, which ends the turn and may ask the user
   * something. Its result comes back at once, so unlike AskUserQuestion the
   * question is answered only by the user's next message.
   */
  wrapUps: Array<{ id: string; ts: number; ask: boolean }>
  /** The user's own message — not a tool result, notification or subagent —
   *  whether a prompt of its own or handed over mid-turn. */
  humanPrompt: boolean
}

/** Key of the end-of-turn box's question among a session's open questions. */
const WRAP_UP_QUESTION = 'wrap_up'

/** Whether a user record carries the result of any of these tool calls. */
function answersAny(record: any, toolUseIds: ReadonlySet<string> | undefined): boolean {
  const content = record?.message?.content
  if (!toolUseIds || toolUseIds.size === 0 || !Array.isArray(content)) return false
  return content.some((block: any) => block?.type === 'tool_result' && toolUseIds.has(block.tool_use_id))
}

/**
 * Whether a user record says the user stopped the turn, with Esc or by closing a
 * question tool. Claude Code writes this line and the model does not carry on by
 * itself: 23 of 23 on real transcripts, and only the user or background work
 * reporting back started it up again.
 */
function isInterruption(record: any): boolean {
  if (record?.type !== 'user') return false
  const content = record.message?.content
  const text = Array.isArray(content) ? content.find((block: any) => block?.type === 'text')?.text : content
  return typeof text === 'string' && text.startsWith('[Request interrupted by user')
}

/** Whether a user record is the turn ending rather than work going on. */
function endsTurn(record: any, wrapUpCalls: ReadonlySet<string> | undefined): boolean {
  return answersAny(record, wrapUpCalls) || isInterruption(record)
}

/** How a session's latest turn ended, and what is known of it. */
interface TurnEnding {
  /** The message that ended the turn, while nothing has come after it. */
  closing: { uuid: string; ts: number } | null
  /** Whether the turn put up the end-of-turn box, which says itself whether it asks. */
  boxed: boolean
  /** Whether the turn's start was seen, so that no box means there was none. */
  promptSeen: boolean
  /** The latest box that asked something since the user last wrote. */
  askedCall: string | null
  /** Whether the user's own message was seen, so that no such box means there was none. */
  humanSeen: boolean
}

function newTurnEnding(): TurnEnding {
  return { closing: null, boxed: false, promptSeen: false, askedCall: null, humanSeen: false }
}

/** Folds one main-thread record, in order, into how the session's turn ended;
 *  returns whether it had anything to say about that. */
function foldTurnEnding(ending: TurnEnding, record: any): boolean {
  if (record?.isSidechain === true) return false

  if (record?.type === 'assistant') {
    const content = Array.isArray(record.message?.content) ? record.message.content : []
    for (const block of content) {
      if (block?.type !== 'tool_use' || !isWrapUpTool(block.name)) continue
      ending.boxed = true
      if (typeof block.input?.ask === 'string' && block.input.ask.trim().length > 0) ending.askedCall = block.id ?? null
    }
    const ts = Date.parse(record.timestamp)
    const ends = record.message?.stop_reason === 'end_turn' && typeof record.uuid === 'string' && Number.isFinite(ts)
    ending.closing = ends ? { uuid: record.uuid, ts } : null
    return true
  }

  const queued = record?.type === 'attachment' && record.attachment?.type === 'queued_command'
  if (!queued && (record?.type !== 'user' || record.isMeta === true)) return false
  ending.closing = null
  const content = record.message?.content
  if (!queued && Array.isArray(content) && content.some((block: any) => block?.type === 'tool_result')) return true
  // A prompt, whoever sent it: the turn it opens has put up no box yet.
  ending.boxed = false
  ending.promptSeen = true
  if (queued ? isQueuedHumanPrompt(record.attachment) : isHumanPrompt(record)) {
    ending.askedCall = null
    ending.humanSeen = true
  }
  return true
}

/** The desktop app's end-of-turn tool, with or without its MCP prefix. */
function isWrapUpTool(name: unknown): boolean {
  return name === 'wrap_up' || (typeof name === 'string' && name.endsWith('__wrap_up'))
}

/**
 * Whether a tool call is the desktop app's "Start this in its own session?" card:
 * a side session offered with `initiation: "offer"`. The call stays open until the
 * user picks "Do it here" or "New session" — on real transcripts from 5 seconds to
 * 44 minutes — and Claude Code's own state reads busy all along, so the call is the
 * only sign the turn waits on the user. Other side-session starts come back at once:
 * one Claude proposes on its own shows a card but does not hold the turn.
 */
function isOfferToStartSession(block: any): boolean {
  const name = block?.name
  const isStart = name === 'start_session' || (typeof name === 'string' && name.endsWith('__start_session'))
  return isStart && block.input?.initiation === 'offer'
}

/**
 * Whether a record is the user's own message.
 *
 * Background work reporting back, a subagent's message, and text the CLI adds
 * itself all arrive as user records too; `origin` and `isMeta` tell them
 * apart. Transcripts from before `origin` existed carry none, and a plain
 * prompt there is the user's.
 */
function isHumanPrompt(record: any): boolean {
  if (record?.type !== 'user' || record.isSidechain === true || record.isMeta === true) return false
  const kind = record.origin?.kind
  if (kind !== undefined && kind !== 'human') return false
  const content = record.message?.content
  if (typeof content === 'string') return content.length > 0 && !content.startsWith(NOTIFICATION_PREFIX)
  return Array.isArray(content) && content.length > 0 && !content.some((block: any) => block?.type === 'tool_result')
}

/**
 * Whether a queued command is the user's own message. What the user sends
 * while the model is still at work is handed over mid-turn this way and never
 * written as a user record of its own; another session's message comes the
 * same way, marked with its own origin.
 */
function isQueuedHumanPrompt(attachment: any): boolean {
  if (attachment.commandMode !== 'prompt') return false
  const kind = attachment.origin?.kind
  if (kind !== undefined && kind !== 'human') return false
  const prompt = attachment.prompt
  if (typeof prompt === 'string') return prompt.length > 0 && !prompt.startsWith(NOTIFICATION_PREFIX)
  return Array.isArray(prompt) && prompt.length > 0
}

/**
 * Whether a notification says its task ended. One that ends carries a status;
 * a monitor's event carries none — it reports a matching line while the task
 * goes on. The event's own text is left out: it is whatever the line said.
 */
function endsTask(text: string): boolean {
  return text.replace(/<event>[\s\S]*?<\/event>/g, '').includes('<status>')
}

/** What Claude Code puts before a notification it hands a background agent as a prompt. */
const SYSTEM_NOTIFICATION_HEADER = '[SYSTEM NOTIFICATION - NOT USER INPUT]'

/**
 * The notification a prompt is, or null when it is not one. In a background
 * agent's own file one handed over as a prompt comes behind a header saying it
 * is not the user's input (22 of 121 in 30 days). Anything else before it — a
 * summary of the conversation quoting one — makes it no notification.
 */
function notificationIn(text: unknown): string | null {
  if (typeof text !== 'string') return null
  if (text.startsWith(NOTIFICATION_PREFIX)) return text
  if (!text.startsWith(SYSTEM_NOTIFICATION_HEADER)) return null
  const at = text.indexOf(NOTIFICATION_PREFIX)
  return at < 0 ? null : text.slice(at)
}

/**
 * A notice naming background work: which, a key for the notice's own text,
 * and whether this is the line queuing it (see NoticeLog).
 */
interface Notice {
  id: string
  key: string
  queued: boolean
}

/**
 * When notices naming background work happened, per session. A notice is
 * written twice: queued, then handed over — at once, or after the turn, or
 * not at all. The queue's line is the event and the hand-over a copy (in 30
 * days, 4626 of 4789 hand-overs came after their queue's line, none before).
 * One never queued, the other 163, has no copy (none handed over twice, none
 * an agent's), so each time it is handed over is an event. A late copy is no
 * new event, and two rounds saying the same thing are two.
 */
class NoticeLog {
  private readonly bySession = new Map<string, Map<string, Map<string, { handed: Set<number>; queued: Set<number> }>>>()

  add(sessionId: string, notice: Notice, at: number): void {
    let byId = this.bySession.get(sessionId)
    if (!byId) this.bySession.set(sessionId, (byId = new Map()))
    let byKey = byId.get(notice.id)
    if (!byKey) byId.set(notice.id, (byKey = new Map()))
    let entry = byKey.get(notice.key)
    if (!entry) byKey.set(notice.key, (entry = { handed: new Set(), queued: new Set() }))
    // By the time it was written: read twice — live tail and transcript scan — or out of order, it is still one.
    ;(notice.queued ? entry.queued : entry.handed).add(at)
  }

  /** When the notices naming an id happened. */
  times(sessionId: string, id: string | null): number[] {
    const byKey = id === null ? undefined : this.bySession.get(sessionId)?.get(id)
    if (!byKey) return []
    return [...byKey.values()].flatMap((entry) => [...(entry.queued.size > 0 ? entry.queued : entry.handed)])
  }
}

/** The notices a notification is, one per id it names. */
function noticesOf(ids: string[], prompt: unknown, queued: boolean): Notice[] {
  const text = notificationIn(prompt)
  if (text === null || ids.length === 0) return []
  const key = textKey(text)
  return ids.map((id) => ({ id, key, queued }))
}

/** A short key for a text: FNV-1a over its UTF-16 units, with its length. */
function textKey(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${text.length}:${(hash >>> 0).toString(36)}`
}

/** The task a notification says was killed — stopped by hand — or none. */
function killedIds(prompt: unknown): string[] {
  const text = notificationIn(prompt)
  if (text === null || !/<status>killed<\/status>/.test(text.replace(/<event>[\s\S]*?<\/event>/g, ''))) return []
  const match = /<task-id>([^<]+)<\/task-id>/.exec(text)
  return match ? [match[1]!.trim()] : []
}

/** The task a progress notification — a monitor's event — comes from. */
function progressIds(prompt: unknown): string[] {
  const text = notificationIn(prompt)
  if (text === null || endsTask(text)) return []
  const match = /<task-id>([^<]+)<\/task-id>/.exec(text)
  return match ? [match[1]!.trim()] : []
}

/**
 * The id a task notification settles, or none when the text is not one.
 *
 * Only text that *is* a notification counts — never a tool result that quotes
 * one, which is what reading a log or a transcript produces. A notification
 * naming its tool call reports that launch alone: an agent sent back to work
 * keeps its task id, and a late copy of the earlier round's report must not
 * settle the new round. Only one naming no tool call falls back to the task id.
 */
function notificationIds(prompt: unknown): string[] {
  const text = notificationIn(prompt)
  if (text === null || !endsTask(text)) return []
  for (const tag of ['tool-use-id', 'task-id']) {
    const match = new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(text)
    if (match) return [match[1]!.trim()]
  }
  return []
}

/**
 * The task id of background work a tool result reports launching; null for a
 * launch that names none; undefined when the result is not a launch at all.
 */
function backgroundTaskOf(result: any): { taskId: string | null; liveKey: string | null } | undefined {
  if (!result || typeof result !== 'object') return undefined
  if (typeof result.backgroundTaskId === 'string') return { taskId: result.backgroundTaskId, liveKey: null }
  // SendMessage starting a finished agent on another round, in its old transcript.
  if (typeof result.resumedAgentId === 'string') {
    return { taskId: result.resumedAgentId, liveKey: `agent:${result.resumedAgentId}` }
  }
  // A monitor watching something; its events show it alive (see progressIds).
  if (typeof result.taskId === 'string' && typeof result.timeoutMs === 'number') {
    return { taskId: result.taskId, liveKey: `task:${result.taskId}` }
  }
  if (result.status !== 'async_launched') return undefined
  if (typeof result.agentId === 'string') return { taskId: result.agentId, liveKey: `agent:${result.agentId}` }
  return {
    taskId: typeof result.taskId === 'string' ? result.taskId : null,
    liveKey: typeof result.runId === 'string' ? `workflow:${result.runId}` : null,
  }
}

/**
 * Reads the question and background-work signals out of one record.
 *
 * A notification is written in three places depending on whether the model
 * was busy when it arrived — a new prompt, a queued-command attachment, or a
 * queue operation — and any of them ends the wait. Subagent records are
 * skipped: a subagent's own background work never resumes the main
 * conversation, and it cannot ask the user anything.
 */
export function parseClaudeSignals(line: string): ClaudeSignals | null {
  // Cheap prefilter before committing to a JSON parse on every line.
  if (!line.includes('tool_use') && !line.includes(NOTIFICATION_PREFIX) && !line.includes('"user"') && !line.includes('queued_command')) {
    return null
  }
  return claudeSignalsOf(parseRecord(line))
}

function claudeSignalsOf(record: any): ClaudeSignals | null {
  if (!record || typeof record !== 'object' || record.isSidechain === true) return null

  const sessionId = typeof record?.sessionId === 'string' ? record.sessionId : ''
  if (!sessionId) return null
  const ts = Date.parse(record.timestamp)

  const signals: ClaudeSignals = {
    sessionId,
    asked: [],
    answered: [],
    launched: [],
    settled: [],
    progressed: [],
    at: ts,
    wrapUps: [],
    humanPrompt: false,
    reports: [],
    stopped: [],
  }
  const readNotification = (text: unknown, queued = false) => {
    const settled = notificationIds(text)
    signals.settled.push(...settled)
    signals.reports.push(...noticesOf(settled, text, queued))
    signals.stopped.push(...noticesOf(killedIds(text), text, queued))
    signals.progressed.push(...progressIds(text))
  }

  if (record.type === 'assistant' && Number.isFinite(ts) && Array.isArray(record.message?.content)) {
    for (const block of record.message.content) {
      if (block?.type !== 'tool_use' || typeof block.id !== 'string') continue
      if (QUESTION_TOOLS.has(block.name) || isOfferToStartSession(block)) signals.asked.push({ id: block.id, ts })
      if (isWrapUpTool(block.name)) {
        const ask = block.input?.ask
        signals.wrapUps.push({ id: block.id, ts, ask: typeof ask === 'string' && ask.trim().length > 0 })
      }
    }
  }

  if (record.type === 'user') {
    signals.humanPrompt = isHumanPrompt(record)
    const content = record.message?.content
    if (Array.isArray(content)) {
      const results = content.filter((block: any) => block?.type === 'tool_result' && typeof block.tool_use_id === 'string')
      signals.answered.push(...results.map((block: any) => block.tool_use_id))

      const task = backgroundTaskOf(record.toolUseResult)
      if (task !== undefined && Number.isFinite(ts)) {
        for (const block of results) {
          signals.launched.push({ toolUseId: block.tool_use_id, ...task, ts, ...outputOf(task, resultText(block.content)) })
        }
      }
      // A task stopped by hand often writes no notification at all; the stop's
      // own result is the only record that it ended.
      const stopped = record.toolUseResult
      if (typeof stopped?.task_id === 'string' && typeof stopped.task_type === 'string') {
        signals.settled.push(stopped.task_id)
        // Each stop is one, made when its result was written.
        signals.stopped.push({ id: stopped.task_id, key: 'TaskStop', queued: true })
      }
    } else {
      readNotification(content)
    }
  }

  if (record.type === 'attachment' && record.attachment?.type === 'queued_command') {
    readNotification(record.attachment.prompt)
    signals.humanPrompt = isQueuedHumanPrompt(record.attachment)
  }
  if (record.type === 'queue-operation' && record.operation === 'enqueue') {
    readNotification(record.content, true)
  }

  const found =
    signals.asked.length +
    signals.answered.length +
    signals.launched.length +
    signals.settled.length +
    signals.progressed.length +
    signals.wrapUps.length +
    (signals.humanPrompt ? 1 : 0)
  return found > 0 ? signals : null
}

/**
 * Cheap test that a line from a background agent's own file can carry any of
 * what agentWorkSignalsOf reads, before committing to a JSON parse.
 */
function mayCarryAgentWork(line: string): boolean {
  return (
    line.includes(NOTIFICATION_PREFIX) ||
    line.includes(AGENT_COMMAND_LAUNCH) ||
    line.includes(AGENT_MONITOR_LAUNCH) ||
    line.includes('task_type') ||
    // The launch shapes backgroundTaskOf reads, should the agent's records carry them.
    line.includes('backgroundTaskId') ||
    line.includes('async_launched') ||
    line.includes('resumedAgentId') ||
    line.includes('timeoutMs')
  )
}

/** Same as agentWorkSignalsOf, from one line of a background agent's own file. */
export function parseAgentWorkSignals(line: string): AgentWorkSignals | null {
  if (!mayCarryAgentWork(line)) return null
  return agentWorkSignalsOf(parseRecord(line))
}

const AGENT_COMMAND_LAUNCH = 'Command running in background with ID: '
const AGENT_MONITOR_LAUNCH = 'Monitor started (task '
/** How a TaskStop's result opens its message. */
const TASK_STOPPED = 'Successfully stopped task'

/** What a background agent's own record says; see agentWorkSignalsOf. */
export interface AgentWorkSignals extends ClaudeSignals {
  /** A report of the agent's own background work: it wakes the agent up. */
  woke: boolean
}

/**
 * What a background agent's own record says about background work it started.
 *
 * Such an agent can end its round with a command or a monitor still going — its
 * tests, say. It reports back to the conversation, and the work wakes it up again
 * when it ends; the desktop app shows the agent working all along. So the
 * conversation waits on that work as on its own. The records sit in the agent's
 * own file, under the conversation's session id. Only background work: an agent
 * cannot ask the user anything, and its prompts are not the user's.
 *
 * Its tool results carry no toolUseResult, so a launch is read from the result's
 * own opening words, and a stop from its JSON body.
 *
 * A report of that work wakes the agent up, which after it reported back means
 * it is at work again (see outstanding).
 */
function agentWorkSignalsOf(record: any): AgentWorkSignals | null {
  if (!record || typeof record !== 'object' || record.isSidechain !== true) return null
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
  if (!sessionId) return null
  const ts = Date.parse(record.timestamp)

  const signals: AgentWorkSignals = {
    sessionId,
    asked: [],
    answered: [],
    launched: [],
    settled: [],
    progressed: [],
    at: ts,
    wrapUps: [],
    humanPrompt: false,
    woke: false,
    reports: [],
    stopped: [],
  }
  const readNotification = (text: unknown) => {
    const settled = notificationIds(text)
    const progressed = progressIds(text)
    signals.settled.push(...settled)
    signals.reports.push(...noticesOf(settled, text, false))
    signals.progressed.push(...progressed)
    if (settled.length + progressed.length > 0) signals.woke = true
  }

  if (record.type === 'user') {
    const content = record.message?.content
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string' || block.is_error === true) continue
        const text = resultText(block.content)
        const task = backgroundTaskOf(record.toolUseResult) ?? agentLaunchIn(text)
        if (task !== undefined && Number.isFinite(ts)) {
          signals.launched.push({ toolUseId: block.tool_use_id, ...task, ts, ...outputOf(task, text) })
        }
        const stopped = record.toolUseResult ?? stopIn(text)
        if (typeof stopped?.task_id === 'string' && typeof stopped.task_type === 'string') signals.settled.push(stopped.task_id)
      }
    } else {
      readNotification(content)
    }
  }
  if (record.type === 'attachment' && record.attachment?.type === 'queued_command') {
    readNotification(record.attachment.prompt)
  }

  const found = signals.launched.length + signals.settled.length + signals.progressed.length
  return found > 0 ? signals : null
}

/** The file a background command's output goes to, as its launch says. Only one
 *  on this PC and named for the command: the text may quote anything. */
function outputOf(task: { taskId: string | null; liveKey: string | null }, launch: string): { output?: string } {
  if (task.liveKey !== null || task.taskId === null) return {}
  const output = /Output is being written to: ([a-z]:\\[^\r\n]*?\.output)\b/i.exec(launch)?.[1]
  return output?.endsWith(`\\${task.taskId}.output`) ? { output } : {}
}

/** A tool result's text, whether written as a string or as text blocks. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block: any) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('')
}

/**
 * The background work a background agent's tool result opens by reporting it
 * started. Only at the very start: a result that quotes these words further in —
 * a log, a transcript — started nothing.
 */
function agentLaunchIn(text: string): { taskId: string; liveKey: string | null } | undefined {
  const command = new RegExp(`^${escapeRegExp(AGENT_COMMAND_LAUNCH)}([\\w-]+)`).exec(text)
  if (command) return { taskId: command[1]!, liveKey: null }
  const monitor = new RegExp(`^${escapeRegExp(AGENT_MONITOR_LAUNCH)}([\\w-]+)`).exec(text)
  // A monitor's events show it alive (see progressIds).
  if (monitor) return { taskId: monitor[1]!, liveKey: `task:${monitor[1]}` }
  return undefined
}

/**
 * The stop a background agent's tool result reports, from its JSON body. Only
 * TaskStop's own: a command that merely prints task details stopped nothing.
 */
function stopIn(text: string): { task_id?: unknown; task_type?: unknown } | undefined {
  if (!text.startsWith('{') || !text.includes('"task_type"')) return undefined
  try {
    const body = JSON.parse(text)
    if (!body || typeof body !== 'object' || typeof body.message !== 'string') return undefined
    return body.message.startsWith(TASK_STOPPED) ? body : undefined
  } catch {
    return undefined
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { UsageEvent } from '../core/types.js'
import { SESSION_ACTIVE_WINDOW_MS, type SessionMeta, type TurnState } from '../shared/ipc.js'
import { FileWatchingSource, num, type FileSourceOptions } from './base.js'
import { mergeSessionActivity, projectOf } from './sessions.js'
import { forEachInSlices } from './slices.js'
import { readAllLines, walkFiles } from './tailer.js'

/** Rollouts scanned on startup to recover the last reported quota. It is
 *  account-wide, so the newest record wins and older sessions add nothing. */
const RATE_LIMIT_SCAN_FILES = 3

/** How often an unnamed thread may re-read Codex's session index (a few KB). */
const TITLE_RETRY_MS = 2_000

/** Codex honours CODEX_HOME; otherwise ~/.codex. */
export function codexHome(): string {
  const override = process.env.CODEX_HOME?.trim()
  return override && override.length > 0 ? override : join(homedir(), '.codex')
}

export function codexSessionsDir(home = codexHome()): string {
  return join(home, 'sessions')
}

/** The thread id a rollout belongs to, from its name: `rollout-<when>-<id>.jsonl`. */
export function codexThreadIdFromFile(file: string): string | null {
  const match = /rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(basename(file))
  return match ? match[1]!.toLowerCase() : null
}

/**
 * Whether a record is part of a turn — the model replying, calling tools,
 * reporting tokens, or a turn starting and ending.
 *
 * Not `session_meta` (written when a thread is created, before anything is
 * sent), not `thread_settings_applied` (written when a thread is merely
 * opened: on three threads opened and not typed into, it was the only record
 * added), and not any other top-level bookkeeping type. Event messages are
 * otherwise turn events, so an unfamiliar one counts.
 */
function isTurnActivity(record: any): boolean {
  switch (record?.type) {
    case 'response_item':
    case 'turn_context':
    case 'token_usage_record':
      return true
    case 'event_msg':
      return record.payload?.type !== 'thread_settings_applied'
    default:
      return false
  }
}

const QUESTION_REPLY_TAG = '<send_user_message_question_reply>'

/** A question still waiting on the user. */
interface OpenQuestion {
  askedAt: number
  /** Asked with the synchronous tool, whose own result is the answer. */
  sync: boolean
}

/** Context Codex adds to a thread as a user message: one element, start to end. */
const INJECTED_CONTEXT = /^<([A-Za-z][\w-]*)(?:\s[^>]*)?>[\s\S]*<\/\1>\s*$/

/**
 * Folds one record into a thread's open questions to the user, keyed by call
 * id; returns whether the record said anything about them.
 *
 * Codex asks with `request_user_input_async`, which is accepted at once —
 * `{"accepted":true}` only means the question was shown — and Codex may carry
 * on working while it waits. Only the latest question is ever open: a new one
 * replaces whatever was still waiting. The answer is a user message wrapped in
 * `<send_user_message_question_reply>`, and it closes whatever is open, even an
 * answer to an earlier question. The synchronous `request_user_input` instead
 * waits, and its result is the answer.
 *
 * A message the user wrote supersedes any open question: on real threads, a
 * question left open when the user wrote something else was never answered
 * afterwards. Codex also adds context of its own as user messages, but those
 * are always a single element from start to end; a message that merely starts
 * with a tag is still the user's (browser context Codex puts ahead of what the
 * user typed, or pasted markup).
 */
function foldCodexQuestion(open: Map<string, OpenQuestion>, record: any): boolean {
  if (record?.type !== 'response_item') return false
  const payload = record.payload
  if (
    (payload?.type === 'function_call' || payload?.type === 'custom_tool_call') &&
    (payload.name === 'request_user_input_async' || payload.name === 'request_user_input') &&
    typeof payload.call_id === 'string'
  ) {
    const ts = Date.parse(record.timestamp ?? '')
    // The newest question replaces any still open. On the one real thread
    // where Codex asked again before an answer, the earlier question was never
    // answered or withdrawn, and the app no longer showed it.
    open.clear()
    open.set(payload.call_id, {
      askedAt: Number.isFinite(ts) ? ts : Date.now(),
      sync: payload.name === 'request_user_input',
    })
    return true
  }
  if (payload?.type === 'function_call_output' || payload?.type === 'custom_tool_call_output') {
    if (!open.get(payload.call_id)?.sync) return false
    open.delete(payload.call_id)
    return true
  }
  if (payload?.type !== 'message' || payload.role !== 'user' || !Array.isArray(payload.content)) return false
  const text = payload.content
    .map((part: any) => (typeof part?.text === 'string' ? part.text : ''))
    .join('')
    .trim()
  if (text.startsWith(QUESTION_REPLY_TAG)) {
    // Answering any question answers them all, whichever it names. On real
    // threads an answer never left another question waiting: twice it named
    // several at once, and once (2026-11-13) it answered an older one after
    // a newer had replaced it, the newer was never answered, and the app showed
    // nothing waiting.
    open.clear()
    return true
  }
  if (text.length > 0 && !INJECTED_CONTEXT.test(text)) {
    open.clear()
    return true
  }
  return false
}

/**
 * Where a turn stands, from Codex's own markers: `task_started` opens a turn,
 * `task_complete` or `turn_aborted` ends it. Everything else says nothing.
 */
function codexTurnStateOf(record: any): TurnState {
  if (record?.type !== 'event_msg') return 'unknown'
  const type = record.payload?.type
  if (type === 'task_started') return 'working'
  if (type === 'task_complete' || type === 'turn_aborted') return 'finished'
  return 'unknown'
}

/** Running totals for one session, so per-turn usage can be recovered. */
interface Cumulative {
  input: number
  cachedInput: number
  cacheWrite: number
  output: number
}

const ZERO: Cumulative = { input: 0, cachedInput: 0, cacheWrite: 0, output: 0 }

/**
 * Token usage as Codex reports it.
 *
 * Two shapes appear in a `token_count` event: `last_token_usage` (this turn
 * alone) and `total_token_usage` (the session so far). The per-turn figure is
 * used when present; otherwise consecutive totals are differenced.
 */
interface CodexUsage {
  input_tokens?: number
  cached_input_tokens?: number
  cache_write_input_tokens?: number
  output_tokens?: number
  reasoning_output_tokens?: number
}

function readUsage(raw: CodexUsage | undefined): Cumulative | null {
  if (!raw || typeof raw !== 'object') return null
  return {
    input: num(raw.input_tokens),
    cachedInput: num(raw.cached_input_tokens),
    cacheWrite: num(raw.cache_write_input_tokens),
    // reasoning tokens are billed as output and are already included in
    // output_tokens; they are not added again here.
    output: num(raw.output_tokens),
  }
}

/**
 * Splits Codex's accounting into the four categories used everywhere else.
 *
 * OpenAI reports `input_tokens` as the whole prompt with `cached_input_tokens`
 * as the subset served from cache, whereas Claude reports the two disjointly.
 * Subtracting here makes them mean the same thing.
 */
function toEvent(delta: Cumulative, id: string, ts: number, model: string): UsageEvent | null {
  const cacheRead = Math.max(0, delta.cachedInput)
  const cacheWrite = Math.max(0, delta.cacheWrite)
  const input = Math.max(0, delta.input - cacheRead)
  const output = Math.max(0, delta.output)

  if (input === 0 && cacheRead === 0 && cacheWrite === 0 && output === 0) return null

  return { id, provider: 'codex', ts, model, input, cacheWrite, cacheRead, output }
}

/**
 * Quota state as Codex itself reports it.
 *
 * Codex writes a `rate_limits` block alongside every `token_count` event —
 * the real used-percentage, the window length, and the exact reset instant.
 * Claude Code writes nothing of the sort (its `rateLimits` field is always
 * null), which is why every other provider has to be calibrated by hand. Where
 * this exists it is authoritative and no estimation is needed.
 */
export interface CodexRateLimit {
  usedPercent: number
  windowMinutes: number
  /** Epoch milliseconds. */
  resetsAt: number
}

export interface CodexRateLimits {
  primary: CodexRateLimit | null
  secondary: CodexRateLimit | null
  planType: string | null
  observedAt: number
}

function readRateLimit(raw: any): CodexRateLimit | null {
  if (!raw || typeof raw !== 'object') return null
  const usedPercent = num(raw.used_percent)
  const windowMinutes = num(raw.window_minutes)
  const resetsAtSeconds = num(raw.resets_at)
  if (windowMinutes <= 0 || resetsAtSeconds <= 0) return null
  // resets_at is in epoch seconds; everything else here is milliseconds.
  return { usedPercent, windowMinutes, resetsAt: resetsAtSeconds * 1000 }
}

export interface CodexSourceOptions extends FileSourceOptions {
  /** Overrides the auto-detected CODEX_HOME. Used by tests. */
  home?: string
}

export class CodexSource extends FileWatchingSource {
  readonly id = 'codex' as const
  readonly displayName = 'Codex'

  private readonly home: string
  /** Last cumulative total seen per rollout file, for differencing. */
  private readonly running = new Map<string, Cumulative>()
  /** Files resumed partway through, whose baseline is not yet known. */
  private readonly awaitingBaseline = new Set<string>()
  /** Most recent quota reading Codex reported. */
  private rateLimits: CodexRateLimits | null = null
  /** Conversations seen working while the pet was watching, by thread id. */
  private readonly sessions = new Map<string, SessionMeta>()
  /**
   * Whether a thread is one of Codex's internal sub-threads — the guardian that
   * vets each step — rather than a conversation someone started. Unknown until
   * its first record has been read; such threads stay off the list meanwhile.
   */
  private readonly internal = new Map<string, boolean>()
  /** Threads whose transcript has been scanned once; see resolveConversation. */
  private readonly resolved = new Set<string>()
  /** When each thread last looked its name up; see observeConversation. */
  private readonly titleTriedAt = new Map<string, number>()
  /** Questions still waiting on the user, per thread, by call id. */
  private readonly questions = new Map<string, Map<string, OpenQuestion>>()
  /** Threads where a question or a reply has been seen live; the transcript
   *  scan then has nothing newer to say about them. */
  private readonly questionSeenLive = new Set<string>()
  /** Tool results seen live while a thread's transcript is being read, by call
   *  id; one may answer a question the read still finds open. */
  private readonly resultsDuringRead = new Map<string, Set<string>>()

  /** Every conversation seen running, newest activity first. */
  listSessions(): SessionMeta[] {
    return [...this.sessions.values()]
      .filter((session) => session.lastActivityTs > 0 && this.internal.get(session.sessionId) === false)
      .map((session) => {
        const open = this.questions.get(session.sessionId)
        const askedAt = [...(open?.values() ?? [])].map((question) => question.askedAt)
        return { ...session, askingSince: askedAt.length > 0 ? Math.min(...askedAt) : null }
      })
      .sort((a, b) => b.lastActivityTs - a.lastActivityTs)
  }

  /** Folds one live record into the running-conversation list. */
  private observeConversation(record: any, file: string): void {
    const threadId = codexThreadIdFromFile(file)
    if (!threadId) return

    if (record?.type === 'session_meta') this.noteThread(threadId, record.payload)
    // Only a turn's own records count. Opening an old thread, or a new one
    // before anything is sent, writes bookkeeping alone — and listing it would
    // claim a conversation is running when someone only looked at it.
    if (!isTurnActivity(record)) return

    let open = this.questions.get(threadId)
    if (!open) this.questions.set(threadId, (open = new Map()))
    if (foldCodexQuestion(open, record)) this.questionSeenLive.add(threadId)
    const payload = record.payload
    if (payload?.type === 'function_call_output' || payload?.type === 'custom_tool_call_output') {
      this.resultsDuringRead.get(threadId)?.add(payload.call_id)
    }

    const ts = Date.parse(record?.timestamp ?? '')
    const turnState = codexTurnStateOf(record)
    this.sessions.set(
      threadId,
      mergeSessionActivity(this.sessions.get(threadId), threadId, 'codex', {
        ...(Number.isFinite(ts) ? { lastActivityTs: ts } : {}),
        turnState,
      }),
    )

    this.resolveConversation(threadId, file)

    // Codex writes a new thread's name into its index 2–6 s after the first
    // turn starts, and the next turn boundary can be many minutes later. So an
    // unnamed thread re-reads the index as its records arrive, at most every
    // TITLE_RETRY_MS; every turn boundary re-reads it too, to follow renames.
    const now = Date.now()
    const unnamed = this.sessions.get(threadId)?.title == null
    const lastTry = this.titleTriedAt.get(threadId) ?? 0
    if (turnState !== 'unknown' || (unnamed && now - lastTry >= TITLE_RETRY_MS)) {
      this.titleTriedAt.set(threadId, now)
      void this.refreshTitle(threadId)
    }
  }

  /** What a thread's first record says about it. */
  private noteThread(threadId: string, payload: any): void {
    this.internal.set(threadId, Boolean(payload?.source?.subagent || payload?.parent_thread_id))
    const project = projectOf(payload?.cwd)
    const existing = this.sessions.get(threadId)
    if (existing && project) this.sessions.set(threadId, { ...existing, project })
  }

  /**
   * Reads a thread's transcript once, when it is first seen working.
   *
   * After a restart the read offset sits past the thread's first record — the
   * one that says whether it is a sub-thread and which project it is in — and
   * past the `task_started` of a turn already underway. Both are recovered
   * here, along with the run's true start.
   */
  private resolveConversation(threadId: string, file: string): void {
    if (this.resolved.has(threadId)) return
    this.resolved.add(threadId)
    this.resultsDuringRead.set(threadId, new Set())

    void (async () => {
      try {
        let turnState: TurnState = 'unknown'
        let runStart = 0
        let previousTs = 0
        let sawMeta = false
        // Questions still unanswered at the end of the file.
        const fileQuestions = new Map<string, OpenQuestion>()

        for await (const batch of readAllLines(file)) {
          await forEachInSlices(batch.lines, (line) => {
            let record: any
            try {
              record = JSON.parse(line)
            } catch {
              return
            }
            if (record?.type === 'session_meta' && !sawMeta) {
              sawMeta = true
              this.noteThread(threadId, record.payload)
            }
            const state = codexTurnStateOf(record)
            if (state !== 'unknown') turnState = state
            foldCodexQuestion(fileQuestions, record)
            // Runs are measured by turn activity alone; see isTurnActivity.
            if (!isTurnActivity(record)) return
            const ts = Date.parse(record?.timestamp ?? '')
            if (!Number.isFinite(ts)) return
            if (previousTs === 0 || ts - previousTs > SESSION_ACTIVE_WINDOW_MS) runStart = ts
            previousTs = ts
          })
        }

        // A synchronous question's answer can land after the file was read but
        // before this point; the live side saw it, the read did not.
        for (const callId of this.resultsDuringRead.get(threadId) ?? []) {
          if (fileQuestions.get(callId)?.sync) fileQuestions.delete(callId)
        }
        // A question asked before the app was watching and still open. Not if a
        // question or reply has been seen live since: that is newer.
        if (fileQuestions.size > 0 && !this.questionSeenLive.has(threadId)) {
          this.questions.set(threadId, new Map(fileQuestions))
        }

        // A rollout with no first record says nothing about being internal.
        if (!this.internal.has(threadId)) this.internal.set(threadId, false)

        const existing = this.sessions.get(threadId)
        if (existing) {
          this.sessions.set(threadId, {
            ...existing,
            startedAt: runStart > 0 ? Math.min(existing.startedAt, runStart) : existing.startedAt,
            // Anything seen live is newer than the file.
            turnState: existing.turnState === 'unknown' ? turnState : existing.turnState,
          })
        }
        await this.refreshTitle(threadId)
      } catch {
        // Unreadable transcript; the row keeps whatever live tailing gave it.
        if (!this.internal.has(threadId)) this.internal.set(threadId, false)
      } finally {
        this.resultsDuringRead.delete(threadId)
      }
    })()
  }

  /** Takes the thread's latest name from Codex's session index. */
  private async refreshTitle(threadId: string): Promise<void> {
    try {
      let title: string | null = null
      for (const line of (await readFile(join(this.home, 'session_index.jsonl'), 'utf8')).split('\n')) {
        if (!line.includes(threadId)) continue
        try {
          const entry = JSON.parse(line)
          if (entry?.id === threadId && typeof entry.thread_name === 'string' && entry.thread_name) title = entry.thread_name
        } catch {
          // A torn line mid-write; the next refresh reads it whole.
        }
      }
      const existing = this.sessions.get(threadId)
      if (existing && title && existing.title !== title) this.sessions.set(threadId, { ...existing, title })
    } catch {
      // No index yet; the row stays unnamed until there is one.
    }
  }

  /** Codex's own quota figures, or null if none have been seen yet. */
  latestRateLimits(): CodexRateLimits | null {
    return this.rateLimits
  }

  /**
   * Recovers the last reported quota by re-reading recent rollouts.
   *
   * The quota rides along on `token_count` records, so it is only learned by
   * parsing. After a restart the read offsets sit at end-of-file and nothing is
   * parsed until Codex writes again — leaving the panel with no quota to show
   * and falling back to estimated bars, including a session bar for a plan that
   * has no session limit.
   *
   * Only the newest few rollouts are scanned: the quota is account-wide, so the
   * most recent record wins and older sessions add nothing.
   */
  protected override onWatchStarted(): void {
    void (async () => {
      try {
        const files = await walkFiles(this.logRoot, (p) => this.matches(p))
        const newest = files.sort().slice(-RATE_LIMIT_SCAN_FILES)

        for (const file of newest) {
          for await (const batch of readAllLines(file)) {
            for (const line of batch.lines) {
              if (!line.includes('rate_limits')) continue
              // Reuse the live parser so there is one definition of the shape.
              this.absorbRateLimits(line)
            }
          }
        }
      } catch {
        // Unreadable rollouts; the panel falls back to estimated bars.
      }
    })()
  }

  /** Pulls the quota out of a token_count line, keeping the newest reading. */
  private absorbRateLimits(line: string): void {
    let record: any
    try {
      record = JSON.parse(line)
    } catch {
      return
    }

    const payload = record?.payload ?? record
    if (payload?.type !== 'token_count') return

    const limits = payload.rate_limits
    if (!limits || typeof limits !== 'object') return

    const parsed = Date.parse(record?.timestamp ?? '')
    const observedAt = Number.isFinite(parsed) ? parsed : Date.now()
    if (this.rateLimits && observedAt < this.rateLimits.observedAt) return

    this.rateLimits = {
      primary: readRateLimit(limits.primary),
      secondary: readRateLimit(limits.secondary),
      planType: typeof limits.plan_type === 'string' ? limits.plan_type : null,
      observedAt,
    }
  }

  constructor(options: CodexSourceOptions = {}) {
    super(options)
    this.home = options.home ?? codexHome()
  }

  protected override get logRoot(): string {
    return codexSessionsDir(this.home)
  }

  protected override get configRoot(): string {
    return this.home
  }

  protected override get noDataDetail(): string {
    return 'Codex is installed but has not recorded any sessions yet'
  }

  protected override matches(path: string): boolean {
    const name = basename(path).toLowerCase()
    return name.startsWith('rollout-') && name.endsWith('.jsonl')
  }

  protected override resetFileState(file: string): void {
    this.running.delete(file)
    this.awaitingBaseline.delete(file)
  }

  protected override onResumeMidFile(file: string): void {
    // Only when there is genuinely no baseline. A backfill earlier in this same
    // run already read the file's totals, and discarding that would throw away
    // a turn for nothing.
    if (this.running.has(file)) return

    // Otherwise reading resumes partway through and the earlier totals were
    // never seen. The next cumulative record establishes the baseline instead
    // of being treated as a delta — charging a whole session's usage to one
    // turn. Records carrying a per-turn figure are unaffected.
    this.awaitingBaseline.add(file)
  }

  protected override parseLine(line: string, file: string): UsageEvent | null {
    let record: any
    try {
      record = JSON.parse(line)
    } catch {
      return null
    }

    if (this.live) this.observeConversation(record, file)

    const payload = record?.payload ?? record
    if (payload?.type !== 'token_count') return null

    const info = payload.info ?? payload
    const ts = Date.parse(record?.timestamp ?? info?.timestamp ?? '')
    const model = typeof info?.model === 'string' ? info.model : 'codex'

    // Codex reports its own quota state on every token_count. Keep the newest,
    // since it supersedes anything this app could estimate.
    this.absorbRateLimits(line)

    const totals = readUsage(info?.total_token_usage)
    const last = readUsage(info?.last_token_usage)

    // Prefer the per-turn figure; it needs no differencing and stays correct
    // even if a rollout file is read from partway through.
    if (last && (last.input > 0 || last.output > 0)) {
      if (totals) this.running.set(file, totals)
      return toEvent(last, this.eventId(file, totals ?? last), effectiveTs(ts), model)
    }

    if (!totals) return null

    if (this.awaitingBaseline.has(file)) {
      this.awaitingBaseline.delete(file)
      this.running.set(file, totals)
      return null // baseline only; this turn's share is unknowable
    }

    const previous = this.running.get(file) ?? ZERO
    this.running.set(file, totals)

    // A total that went backwards means a new session took over the file;
    // treat the new total as the baseline rather than emitting a negative.
    if (totals.input < previous.input || totals.output < previous.output) return null

    const delta: Cumulative = {
      input: totals.input - previous.input,
      cachedInput: totals.cachedInput - previous.cachedInput,
      cacheWrite: totals.cacheWrite - previous.cacheWrite,
      output: totals.output - previous.output,
    }

    return toEvent(delta, this.eventId(file, totals), effectiveTs(ts), model)
  }

  /**
   * Cumulative totals rise monotonically within a session, so pairing the file
   * with the running total uniquely names a turn — and stays stable across
   * restarts, unlike a line counter.
   */
  private eventId(file: string, totals: Cumulative): string {
    return `${basename(file)}:${totals.input}:${totals.output}`
  }
}

function effectiveTs(parsed: number): number {
  // Rollout records normally carry a timestamp; if one is missing, the event
  // still belongs to now rather than to 1970.
  return Number.isFinite(parsed) ? parsed : Date.now()
}

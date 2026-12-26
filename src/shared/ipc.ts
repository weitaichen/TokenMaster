import type { WeeklyMode } from '../core/blocks.js'
import type { WindowStats } from '../core/store.js'
import type { DetectResult, ProviderId, TokenCounts } from '../core/types.js'
import type { WeightMode } from '../core/weights.js'

/**
 * A conversation seen consuming tokens while the pet was watching.
 *
 * Only sessions observed live are tracked — the historical backfill reads
 * months of transcripts, and surfacing those would bury the list under
 * conversations that finished long before the app started.
 */
export interface SessionMeta {
  sessionId: string
  provider: ProviderId
  /** Conversation title, when the CLI has assigned one yet. */
  title: string | null
  /** Last segment of the working directory — which project this is. */
  project: string | null
  lastActivityTs: number
  /**
   * When the *current run* began — not when the conversation was created.
   *
   * A conversation resumed after two weeks has been running for minutes, not a
   * fortnight, so this resets whenever the session goes quiet for longer than
   * `SESSION_ACTIVE_WINDOW_MS` and then starts producing tokens again. That is
   * the same threshold the red "stopped" outline uses, so the readout and the
   * status always agree.
   */
  startedAt: number
  /**
   * What the conversation was last doing, from the provider's own turn marker.
   *
   * Claude Code records why each turn ended: `tool_use` means more work is
   * coming, `end_turn` means it is finished and waiting for the user. Trusting
   * that in both directions is what makes the status right:
   *
   *   - `finished` stops immediately, rather than staying green for two minutes.
   *   - `working` stays green through a long tool call — an SSH session, a
   *     build, a test run — which can write nothing for many minutes without
   *     having stopped.
   *   - `unknown` is the only case that falls back to guessing from idle time.
   */
  turnState: TurnState
  /**
   * When the oldest question still waiting on the user was asked — an
   * AskUserQuestion, or a plan waiting for approval. Null or absent when none
   * is open. Tracked by the question's own id rather than read off the latest
   * record: tool calls sent alongside a question return before the user
   * answers, and would otherwise mark the turn as working again.
   */
  askingSince?: number | null
  /**
   * For each piece of background work the conversation started and has not
   * yet heard back from — background agents, workflows and background commands
   * — when it last showed signs of life: the latest write to its own
   * transcript, or its launch for a command, which writes none. Each reports
   * back with a task notification, which ends its wait. A side session Claude
   * started counts too, for as long as its own row shows it at work.
   */
  backgroundSeenAt?: number[]
  /**
   * The user themselves stopped the turn or closed its question, and nothing has
   * happened since. They were looking right at it, so it is no news to them.
   */
  closedByUser?: boolean
  /** What it is asking is for the user to allow something: Claude Code's Allow buttons. */
  waitingForPermission?: boolean
}

export type TurnState = 'working' | 'finished' | 'unknown'

/**
 * How long a conversation with no turn marker may stay quiet before it counts
 * as stopped. Only reached when the provider told us nothing about the turn.
 */
export const SESSION_ACTIVE_WINDOW_MS = 120_000

/**
 * Safety net for a conversation the provider said was mid-turn.
 *
 * A long tool call — SSH, a build, a test suite — writes nothing while it runs,
 * so elapsed silence proves nothing there. This exists only to stop a session
 * staying green forever if the CLI was killed mid-tool.
 */
export const SESSION_MIDTURN_WINDOW_MS = 30 * 60_000

/**
 * How long a question may wait on the user before the session stops counting
 * as waiting. Long, because people step away from a question for hours; the
 * limit only exists so a session killed mid-question is not yellow forever.
 */
export const SESSION_ASKING_WINDOW_MS = 8 * 60 * 60_000

/**
 * How long background work may go without a sign of life before it no longer
 * counts as out. Measured from its last sign, not its launch: a workflow can
 * run overnight. A task never reports back if Claude Code was closed while it
 * ran, so silence this long means it is gone.
 */
export const SESSION_BACKGROUND_WINDOW_MS = 2 * 60 * 60_000

/**
 * What a conversation is doing, as the list draws it.
 *
 *   - `asking`: a question is waiting on the user (yellow).
 *   - `working`: the model is mid-turn (green).
 *   - `background`: the turn ended but background work it started has not
 *     reported back yet, and will resume it when it does (blue).
 *   - `finished`: the turn ended with nothing outstanding.
 *   - `stopped`: went quiet without saying it had finished.
 *
 * Lives here rather than in the renderer because it defines what the data
 * means, not how it looks — and both the UI and its tests must agree on it.
 *
 * The provider's own markers win. Idle time is consulted only as a backstop:
 * generously when the model said it was mid-turn (a long tool call is silent
 * but very much alive), tightly when nothing is known.
 */
export type SessionStatus = 'asking' | 'working' | 'background' | 'finished' | 'stopped'

export function sessionStatus(session: SessionMeta, now: number): SessionStatus {
  const askingSince = session.askingSince ?? null
  if (askingSince !== null && now - askingSince < SESSION_ASKING_WINDOW_MS) return 'asking'

  if (session.turnState === 'finished') return pendingBackground(session, now) > 0 ? 'background' : 'finished'

  const allowance =
    session.turnState === 'working' ? SESSION_MIDTURN_WINDOW_MS : SESSION_ACTIVE_WINDOW_MS
  return now - session.lastActivityTs < allowance ? 'working' : 'stopped'
}

/** How many background tasks are still out, ignoring any too old to report. */
export function pendingBackground(session: SessionMeta, now: number): number {
  return (session.backgroundSeenAt ?? []).filter((ts) => now - ts < SESSION_BACKGROUND_WINDOW_MS).length
}

/** Whether a conversation is still working, in the foreground or background. */
export function isSessionRunning(session: SessionMeta, now: number): boolean {
  const status = sessionStatus(session, now)
  return status === 'working' || status === 'background'
}

/**
 * Whether the row may be clicked away.
 *
 * Only finished and stopped rows: clearing a running one would just bring it
 * back on the next token, and clearing a question would hide the one row that
 * needs the user. The tracker revives a dismissal by the same predicate, so
 * the two cannot disagree about what a click did.
 */
export function isSessionDismissible(session: SessionMeta, now: number): boolean {
  const status = sessionStatus(session, now)
  return status === 'finished' || status === 'stopped'
}

/** Questions to the user first, then finished work, then whatever is still going. */
const STATUS_RANK: Record<SessionStatus, number> = {
  asking: 0,
  finished: 1,
  stopped: 1,
  working: 2,
  background: 2,
}

/** List order: by what needs the user most, then newest activity first. */
export function compareSessions(now: number): (a: SessionMeta, b: SessionMeta) => number {
  return (a, b) =>
    STATUS_RANK[sessionStatus(a, now)] - STATUS_RANK[sessionStatus(b, now)] || b.lastActivityTs - a.lastActivityTs
}

/**
 * A quota figure the provider reported itself, rather than one this app
 * inferred. Codex writes these; Claude Code does not. Where present it
 * overrides the calibrated estimate entirely — no guessing required.
 */
export interface ReportedQuota {
  usedPercent: number
  windowMinutes: number
  /** Epoch milliseconds. */
  resetsAt: number
}

/**
 * What the provider's own usage endpoint reports, fetched on demand.
 *
 * Percentages are whole numbers, exactly as the provider rounds them, and
 * `resetsAt` is an exact instant rather than a reconstructed one — which is
 * the whole reason for asking.
 */
export interface FetchedQuota {
  percent: number
  resetsAt: number | null
}

/**
 * Only the two windows the panel calibrates against.
 *
 * The endpoint also returns model-scoped sub-limits and a per-surface
 * breakdown of the week. Neither is drawn, so neither crosses this boundary —
 * `usage-api.ts` still reads them, but sending data the UI has no use for
 * would invite it being shown by accident.
 */
export interface FetchedUsage {
  session: FetchedQuota | null
  weekly: FetchedQuota | null
}

export type FetchUsageResult =
  | { ok: true; usage: FetchedUsage }
  | { ok: false; detail: string }

/** One provider's live figures, as the pet renders them. */
export interface ProviderView {
  provider: ProviderId
  displayName: string
  detect: DetectResult
  /** Null when no 5-hour block is currently running. */
  fiveHour: WindowStats | null
  weekly: WindowStats
  lastEventTs: number | null
  /** Weighted tokens ever seen — the pet's cultivation rank comes from this. */
  lifetimeWeighted: number
  /**
   * Quota the provider reported for itself. Null for providers that do not
   * publish one, which is when the calibrated bars are used instead.
   */
  reportedSession: ReportedQuota | null
  reportedWeekly: ReportedQuota | null
  /**
   * A manual calibration exists but was solved against different windows, so
   * the bars have fallen back to estimates. Surfaced rather than hidden: a
   * silently mis-applied ceiling reports a confident wrong percentage.
   */
  calibrationStale: boolean
}

export interface AppSnapshot {
  now: number
  activeProvider: ProviderId
  providers: ProviderView[]
  /** True while the first-run history scan is still going. */
  backfilling: boolean
  /** A rolling weekly window never "resets", so the panel labels it
   *  differently from an anchored one. */
  weeklyMode: WeeklyMode
  /**
   * Lifetime weighted tokens summed across every provider.
   *
   * There is one pet, so there is one cultivation total: training under Codex
   * or Gemini advances the same rank as training under Claude. The per-provider
   * figures stay separate on `ProviderView` because the bars are per-quota.
   */
  totalLifetimeWeighted: number
  /**
   * Every conversation seen running, across all providers, newest activity
   * first. Dismissed ones are already filtered out.
   */
  sessions: SessionMeta[]
}

/** A fresh burst of usage — drives the floating "+N". */
export interface GainEvent {
  provider: ProviderId
  /** Weighted value, the number actually shown. */
  amount: number
  /** Raw per-category totals behind that number, for the detail panel. */
  counts: TokenCounts
  model: string
  ts: number
}

/**
 * Which pet is on the desktop.
 *
 * `character` draws one of the installed sprite packs. `tamagotchi` ignores
 * them and draws the built-in evolving creature instead, whose form is decided
 * by the cultivation total rather than by choice — so the character menu has
 * nothing to say while it is active.
 */
export type PetMode = 'character' | 'tamagotchi'

export interface Settings {
  activeProvider: ProviderId
  petMode: PetMode
  character: string
  /** Per-character display-name overrides, keyed by pack id. */
  characterNames: Record<string, string>
  weightMode: WeightMode
  weeklyMode: WeeklyMode
  weeklyAnchorDay: number
  weeklyAnchorHour: number
  weeklyAnchorMinute: number
  /**
   * Where the 5-hour grid sits within the cycle, derived from a reset time the
   * provider reported. Null falls back to reconstructing window starts from
   * message timestamps, which is only ever an approximation.
   */
  sessionPhaseMs: number | null
  /** Last window position, in screen DIP. Null until first move. */
  windowPosition: { x: number; y: number } | null
  scale: number
  showBarsAlways: boolean
  /** Flash the whole screen when a conversation finishes or stops to ask. */
  flashOnAlert: boolean
  /**
   * How often to sweep the transcript directories for sessions that started or
   * ended, in seconds.
   *
   * File-system events normally deliver this within ~200 ms, so the sweep is a
   * safety net: Windows coalesces and drops notifications under rapid appends,
   * and it cannot report growth that happened while the app was closed at all.
   * Lower means a finished session is noticed sooner at the cost of a `stat`
   * per transcript per sweep; higher is cheaper but laggier when an event goes
   * missing. Clamped to 1–300 s.
   */
  scanIntervalSeconds: number
  /**
   * One-shot calibration copied from the provider's own usage screen.
   *
   * None of this is discoverable on disk — Claude Code's `/usage` shows the
   * real percentages and reset countdowns, but writes none of them anywhere.
   * Entering what it displays lets the app solve for the matching ceilings and
   * lock the windows to the right phase, instead of guessing.
   *
   * All four are cleared once applied, so a stale figure cannot silently
   * re-apply on a later launch. Re-enter them any time the bars drift.
   */
  knownSessionPercent: number | null
  knownWeeklyPercent: number | null
  /** "Resets in 2 hr 22 min" -> 142. */
  knownSessionResetInMinutes: number | null
  /** "Resets in 18 hr 52 min" -> 1132. */
  knownWeeklyResetInMinutes: number | null
}

export const DEFAULT_SETTINGS: Settings = {
  activeProvider: 'claude',
  petMode: 'character',
  character: 'lixiaoyao',
  characterNames: {},
  weightMode: 'price',
  // Anchored by default so the weekly bar has a real reset instant to show.
  // A rolling window ends at "now", which would make the countdown read zero
  // forever. Anthropic's actual reset day is per-account and not discoverable
  // locally, so Monday 00:00 is a starting guess the user can correct.
  weeklyMode: 'anchored',
  weeklyAnchorDay: 1,
  weeklyAnchorHour: 0,
  weeklyAnchorMinute: 0,
  sessionPhaseMs: null,
  windowPosition: null,
  scale: 6,
  showBarsAlways: false,
  flashOnAlert: true,
  scanIntervalSeconds: 5,
  knownSessionPercent: null,
  knownWeeklyPercent: null,
  knownSessionResetInMinutes: null,
  knownWeeklyResetInMinutes: null,
}

export interface AnimationDefinition {
  /** Frame indices, counted left-to-right then top-to-bottom. */
  frames: number[]
  fps: number
  loop: boolean
}

export interface CharacterDefinition {
  name: string
  displayName: string
  /** Used only to group the character picker. */
  gender?: 'male' | 'female'
  sheet: string
  frameWidth: number
  frameHeight: number
  columns?: number
  animations: Record<string, AnimationDefinition>
  credit?: { source: string; license: string; author?: string }
}

/** A character pack with its sheet already inlined, ready to render. */
export interface CharacterPack {
  id: string
  definition: CharacterDefinition
  /** `data:image/png;base64,…` — see main/characters.ts for why. */
  sheetDataUrl: string
}

/** Channel names, kept in one place so main and renderer cannot drift. */
export const IPC = {
  /** main -> renderer */
  snapshot: 'tt:snapshot',
  gain: 'tt:gain',
  settings: 'tt:settings',
  characters: 'tt:characters',
  /** A second copy was launched; the running pet should make itself obvious. */
  attention: 'tt:attention',

  /** renderer -> main */
  ready: 'tt:ready',
  setInteractive: 'tt:set-interactive',
  dragStart: 'tt:drag-start',
  dragMove: 'tt:drag-move',
  dragEnd: 'tt:drag-end',
  setActiveProvider: 'tt:set-active-provider',
  setCharacter: 'tt:set-character',
  setCharacterName: 'tt:set-character-name',
  setFocusable: 'tt:set-focusable',
  dismissSession: 'tt:dismiss-session',
  showContextMenu: 'tt:show-context-menu',
  requestSnapshot: 'tt:request-snapshot',
  applyCalibration: 'tt:apply-calibration',
  /** renderer -> main -> renderer. The only channel that awaits a reply. */
  fetchUsage: 'tt:fetch-usage',
  quit: 'tt:quit',
} as const

/**
 * What the user reads off their provider's own usage screen.
 *
 * Reset instants are given as wall-clock times because that is how they are
 * displayed and how people think about them, rather than as the internal phase
 * offset. Percentages are optional and independent of the times: correcting a
 * reset day without knowing the current percentage is a normal thing to want,
 * and so is the reverse. Null means "leave this as it is".
 */
export interface CalibrationInput {
  /** "HH:MM" the session window next resets at. */
  sessionResetAt: string | null
  /** Weekday the weekly window resets, 0 = Sunday. */
  weeklyResetDay: number | null
  /** "HH:MM" on that weekday. */
  weeklyResetAt: string | null
  /** Percent of the session limit already used, 0–100. */
  sessionPercent: number | null
  /** Percent of the weekly limit already used, 0–100. */
  weeklyPercent: number | null
}

export interface CharacterNamePayload {
  character: string
  name: string
}

export interface DragMovePayload {
  /** Cursor offset from where the drag began, in CSS pixels. */
  dx: number
  dy: number
}

/** Shape exposed on `window.tokenTrainer` by the preload bridge. */
export interface TokenTrainerApi {
  onSnapshot(cb: (snapshot: AppSnapshot) => void): () => void
  onGain(cb: (gain: GainEvent) => void): () => void
  onSettings(cb: (settings: Settings) => void): () => void
  onCharacters(cb: (packs: CharacterPack[]) => void): () => void
  /** Fires when a second copy was launched and this one should stand out. */
  onAttention(cb: () => void): () => void
  ready(): void
  setInteractive(interactive: boolean): void
  dragStart(): void
  dragMove(payload: DragMovePayload): void
  dragEnd(): void
  setActiveProvider(provider: ProviderId): void
  setCharacter(character: string): void
  setCharacterName(payload: CharacterNamePayload): void
  /** Temporarily lets the window take keyboard focus — only while renaming. */
  setFocusable(focusable: boolean): void
  /** Removes a stopped conversation from the list. */
  dismissSession(sessionId: string): void
  /** Pops the native right-click menu — provider and character switching. */
  showContextMenu(): void
  requestSnapshot(): void
  /** Applies reset times and used-percentages read off the provider's own screen. */
  applyCalibration(input: CalibrationInput): void
  /**
   * Asks the provider for the real figures. The only call in this app that
   * reaches the network, and it happens only when the user presses the button.
   */
  fetchUsage(): Promise<FetchUsageResult>
  quit(): void
}

import type { DetectResult, ProviderId, UsageEvent } from '../core/types.js'
import type { SessionMeta } from '../shared/ipc.js'

export interface Watcher {
  close(): Promise<void>
}

/**
 * A provider-specific reader that normalises one CLI's on-disk records into
 * `UsageEvent`s.
 *
 * Providers differ in ways that must not leak past this boundary:
 *   - Claude writes absolute per-request counts, so events add up directly.
 *   - Codex writes cumulative per-session totals, so the reader must diff
 *     consecutive records to recover per-turn usage.
 *
 * Everything above this interface sees only absolute, already-differenced
 * events.
 */
export interface TokenSource {
  readonly id: ProviderId
  readonly displayName: string

  /** Whether this CLI is installed and has usable records. */
  detect(): Promise<DetectResult>

  /** Every historical event, oldest first. Used to calibrate limits on first run. */
  backfill(): AsyncIterable<UsageEvent>

  /**
   * Watches for new events. The callback receives batches, since one assistant
   * turn typically appends several records at once.
   */
  watch(onEvents: (events: UsageEvent[]) => void): Promise<Watcher>

  /**
   * Conversations seen running while watching, newest first. Optional: not
   * every CLI records enough to identify one.
   */
  listSessions?(): SessionMeta[]
}

/** Offsets are persisted so a restart does not re-read files from the start. */
export type FileOffsets = Record<string, number>

export interface SourceContext {
  /** Byte offsets from the previous run, keyed by absolute path. */
  offsets: FileOffsets
  /** Called when offsets advance so the store can persist them. */
  onOffsetsChanged(offsets: FileOffsets): void
}

export function isProviderId(value: unknown): value is ProviderId {
  return value === 'claude' || value === 'codex' || value === 'gemini'
}

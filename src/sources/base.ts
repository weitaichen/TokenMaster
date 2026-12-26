import { stat } from 'node:fs/promises'
import { watch as chokidarWatch, type FSWatcher } from 'chokidar'
import type { DetectResult, ProviderId, UsageEvent } from '../core/types.js'
import type { FileOffsets, TokenSource, Watcher } from './TokenSource.js'
import { forEachInSlices } from './slices.js'
import { coalesce, readAllLines, readNewLines, walkFiles } from './tailer.js'

/**
 * How often to reconcile recorded offsets against real file sizes.
 *
 * File-system events alone are not enough. On Windows `fs.watch` coalesces and
 * drops notifications under rapid appends, so the last write of a burst can go
 * unreported — and if that provider then goes idle, nothing ever triggers the
 * catch-up read. A CLI that writes continuously hides this (the next event
 * catches up), but one that finishes a task and stops loses its final chunk.
 *
 * The same sweep also recovers growth that happened while the app was closed,
 * which events cannot report at all.
 */
const RECONCILE_INTERVAL_MS = 5_000

export interface FileSourceOptions {
  /** Byte offsets carried over from a previous run. */
  offsets?: FileOffsets
  /** Fires whenever offsets advance, so they can be persisted. */
  onOffsetsChanged?: (offsets: FileOffsets) => void
  /** How long to let an append burst settle before reading. */
  debounceMs?: number
  /** How often to reconcile offsets against real file sizes. */
  reconcileIntervalMs?: number
}

/**
 * Shared machinery for every provider that logs usage to append-only JSONL:
 * incremental tailing against saved byte offsets, burst coalescing, and
 * three-way detection.
 *
 * Subclasses supply only the parts that genuinely differ — where the files
 * live, which ones count, and how to read a line. That difference is real:
 * Claude writes absolute per-request counts while Codex writes running totals
 * that must be differenced, so `parseLine` is allowed to keep per-file state
 * and is told when a file restarts from zero.
 */
export abstract class FileWatchingSource implements TokenSource {
  abstract readonly id: ProviderId
  abstract readonly displayName: string

  protected readonly offsets: Map<string, number>
  private readonly onOffsetsChanged: ((offsets: FileOffsets) => void) | undefined
  private readonly debounceMs: number
  private readonly reconcileIntervalMs: number

  /**
   * True once watching has begun.
   *
   * Session tracking keys off this: the backfill reads months of transcripts,
   * and treating those as "conversations that ran" would bury the list under
   * ones finished long before the app started. Only what happens while the pet
   * is watching counts.
   */
  protected live = false

  /** Files pumped at least once this run, so a mid-file resume is detected
   *  only on the first read rather than on every subsequent append. */
  private readonly pumpedOnce = new Set<string>()

  constructor(options: FileSourceOptions = {}) {
    this.offsets = new Map(Object.entries(options.offsets ?? {}))
    this.onOffsetsChanged = options.onOffsetsChanged
    this.debounceMs = options.debounceMs ?? 200
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? RECONCILE_INTERVAL_MS
  }

  /** Directory containing the usage logs. */
  protected abstract get logRoot(): string

  /** Directory whose mere existence proves the CLI is installed. */
  protected abstract get configRoot(): string

  protected abstract matches(path: string): boolean

  /** Returns null for lines that carry no usage. */
  protected abstract parseLine(line: string, file: string): UsageEvent | null

  /** Called before a file is read from byte zero, so stateful parsers can
   *  discard whatever they were accumulating for it. */
  protected resetFileState(_file: string): void {
    /* stateless by default */
  }

  /**
   * Called the first time a file is read starting partway through — a restart
   * resuming from a saved offset.
   *
   * Parsers that reconstruct per-turn values by differencing running totals
   * need to know this: without the earlier records they have no baseline, and
   * treating the next total as a delta would charge a whole session's usage to
   * a single turn.
   */
  protected onResumeMidFile(_file: string): void {
    /* stateless by default */
  }

  /** Called when a log file has been deleted while watching. */
  protected onFileRemoved(_file: string): void {
    /* nothing kept per file by default */
  }

  /**
   * Called once watching is live.
   *
   * Lets a source recover state that only appears inside records it has already
   * read past. After a restart the offsets sit at end-of-file, so anything
   * learned by parsing — not just the token counts themselves — is otherwise
   * unavailable until the provider happens to write again.
   */
  protected onWatchStarted(): void {
    /* nothing to recover by default */
  }

  /** Wording for the "installed but nothing logged" case. */
  protected abstract get noDataDetail(): string

  async detect(): Promise<DetectResult> {
    const files = await walkFiles(this.logRoot, (p) => this.matches(p))
    if (files.length > 0) {
      return {
        status: 'ready',
        root: this.logRoot,
        detail: `${files.length} session log${files.length === 1 ? '' : 's'}`,
      }
    }

    // Separating "never installed" from "installed, nothing logged yet" is what
    // stops the UI presenting an absent CLI as a provider sitting at 0% used.
    const configFiles = await walkFiles(this.configRoot, () => true)
    return configFiles.length === 0
      ? { status: 'not-installed', root: null, detail: `No config directory at ${this.configRoot}` }
      : { status: 'no-data', root: this.logRoot, detail: this.noDataDetail }
  }

  async *backfill(): AsyncIterable<UsageEvent> {
    const files = await walkFiles(this.logRoot, (p) => this.matches(p))

    // Watching starts before the backfill so nothing written during the scan is
    // missed, which means `live` is already true by the time we get here. Force
    // it off for the duration: months of historical transcripts must not land in
    // the running-conversations list.
    const wasLive = this.live
    this.live = false

    try {
      for (const file of files) {
        this.resetFileState(file)
        let offset = 0
        try {
          for await (const batch of readAllLines(file)) {
            offset = batch.offset
            for (const line of batch.lines) {
              const event = this.parseLine(line, file)
              if (event) yield event
            }
          }
        } catch {
          continue // unreadable file; skip rather than abort the whole scan
        }
        this.offsets.set(file, offset)
      }
    } finally {
      this.live = wasLive
    }

    this.emitOffsets()
  }

  async watch(onEvents: (events: UsageEvent[]) => void): Promise<Watcher> {
    const readNew = async (file: string): Promise<void> => {
      try {
        let more = true
        while (more) {
          const from = this.offsets.get(file) ?? 0
          if (from === 0) this.resetFileState(file)
          else if (!this.pumpedOnce.has(file)) this.onResumeMidFile(file)
          this.pumpedOnce.add(file)

          const result = await readNewLines(file, from)
          if (result.offset === from && result.lines.length === 0) return

          // A rotated file rewinds the offset; anything accumulated is stale.
          if (result.offset < from) this.resetFileState(file)

          // In slices: a backlog runs to megabytes, and parsing it in one go
          // stalled the cursor across the desktop; see PARSE_SLICE_MS.
          const events: UsageEvent[] = []
          await forEachInSlices(result.lines, (line) => {
            // One line, not the batch: the offset below only moves once the
            // batch is through, so a line that threw would otherwise pin it
            // and the file would never be read past that point again.
            try {
              const event = this.parseLine(line, file)
              if (event) events.push(event)
            } catch {
              // Unreadable in a way the parser did not anticipate; skip it.
            }
          })

          // Only now does the offset move. Parsing yields, and any other file
          // finishing in the meantime publishes every offset; one published
          // ahead of its events could be saved, and a quit before delivery
          // would then skip that usage for good. Reads of one file are
          // serialised, so nothing else reads from the old offset meanwhile.
          this.offsets.set(file, result.offset)
          if (events.length > 0) onEvents(events)
          this.emitOffsets()

          more = result.hasMore // burst larger than one chunk
        }
      } catch {
        // File vanished or is locked mid-read; the next event retries.
      }
    }

    // One read per file at a time. Parsing yields part-way through, so a second
    // read of the same file — a change event racing the sweep — could otherwise
    // interleave its lines with the first's. Order matters: a question's answer
    // handled before the question would leave it open for good, and Codex's
    // running totals are differenced line by line.
    const inFlight = new Map<string, Promise<void>>()
    const pump = (file: string): Promise<void> => {
      const run = (inFlight.get(file) ?? Promise.resolve()).then(() => readNew(file))
      inFlight.set(file, run)
      void run.finally(() => {
        if (inFlight.get(file) === run) inFlight.delete(file)
      })
      return run
    }

    const scheduler = coalesce<string>(this.debounceMs, (file) => void pump(file))

    const watcher: FSWatcher = chokidarWatch(this.logRoot, {
      ignoreInitial: true, // backfill already consumed what exists
      // Files only: returning true for a directory would stop chokidar
      // descending into it.
      ignored: (path, stats) => Boolean(stats?.isFile() && !this.matches(path)),
    })

    watcher.on('add', (path) => scheduler.schedule(path))
    watcher.on('change', (path) => scheduler.schedule(path))
    watcher.on('unlink', (path) => {
      this.offsets.delete(path)
      this.resetFileState(path)
      this.onFileRemoved(path)
      this.emitOffsets()
    })
    watcher.on('error', () => {
      // Transient watch errors are non-fatal; chokidar keeps running.
    })

    // chokidar's initial scan is asynchronous and writes landing before it
    // finishes go unreported. Resolving only once ready means the caller can
    // trust that everything from here on is observed.
    await new Promise<void>((resolve, reject) => {
      watcher.once('ready', resolve)
      watcher.once('error', reject)
    })

    this.live = true
    this.onWatchStarted()

    // Safety net for events that never arrive: compare every file's size with
    // the offset we have read to, and pump anything that has grown.
    //
    // Deliberately not run immediately. Watching starts before the backfill, so
    // at this moment no file has an offset yet and a sweep would read the entire
    // history in live mode — flooding the running-conversations list with work
    // that finished long ago. The `live` guard covers the same race if a
    // backfill outlasts the first tick.
    const reconcile = async (): Promise<void> => {
      if (!this.live) return
      try {
        for (const file of await walkFiles(this.logRoot, (p) => this.matches(p))) {
          const recorded = this.offsets.get(file)
          const size = await stat(file).then((s) => s.size).catch(() => 0)
          // An unseen file, or one longer than we have read, needs a pass.
          if (recorded === undefined || size > recorded) await pump(file)
        }
      } catch {
        // Directory vanished mid-sweep; the next tick retries.
      }
    }

    const reconcileTimer = setInterval(() => void reconcile(), this.reconcileIntervalMs)
    reconcileTimer.unref?.()

    return {
      close: async () => {
        this.live = false
        clearInterval(reconcileTimer)
        scheduler.cancelAll()
        await watcher.close()
      },
    }
  }

  getOffsets(): FileOffsets {
    return Object.fromEntries(this.offsets)
  }

  private emitOffsets(): void {
    this.onOffsetsChanged?.(this.getOffsets())
  }
}

export function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

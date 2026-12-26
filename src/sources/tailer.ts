import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'

const NEWLINE = 0x0a
const DEFAULT_CHUNK_BYTES = 16 * 1024 * 1024

export interface TailResult {
  /** Complete lines consumed in this pass. */
  lines: string[]
  /** New offset: the byte after the last complete line consumed. */
  offset: number
  /** True when the file holds more data beyond `offset`. */
  hasMore: boolean
  /**
   * Bytes discarded because a single line exceeded `chunkBytes`. Non-zero means
   * a record was dropped, so totals derived from this pass are incomplete —
   * callers should surface it rather than let the gap pass unnoticed.
   */
  skipped: number
}

/**
 * Reads whole lines from `filePath` starting at `fromOffset`, consuming at most
 * `chunkBytes` per call.
 *
 * Only bytes up to the final newline in the chunk are consumed, so a record
 * still being written is left for the next call rather than parsed half-formed.
 * Cutting on a byte known to be a newline also rules out splitting a multi-byte
 * UTF-8 sequence.
 *
 * The cap makes this usable for both jobs: incremental tailing normally
 * finishes in one pass, while a multi-gigabyte backfill loops on `hasMore` with
 * memory bounded to one chunk. If the file shrank below `fromOffset` it was
 * rotated or rewritten, so reading restarts from zero.
 */
export async function readNewLines(
  filePath: string,
  fromOffset: number,
  chunkBytes: number = DEFAULT_CHUNK_BYTES,
): Promise<TailResult> {
  const fh = await open(filePath, 'r')
  try {
    const { size } = await fh.stat()

    let start = fromOffset
    if (start > size) start = 0
    if (start >= size) return { lines: [], offset: start, hasMore: false, skipped: 0 }

    const want = Math.min(chunkBytes, size - start)
    const buf = Buffer.allocUnsafe(want)
    const { bytesRead } = await fh.read(buf, 0, want, start)
    if (bytesRead === 0) return { lines: [], offset: start, hasMore: false, skipped: 0 }

    const lastNewline = buf.lastIndexOf(NEWLINE, bytesRead - 1)

    if (lastNewline === -1) {
      // No line terminator in this chunk. Either the record is still being
      // written (leave it), or it is a single line larger than the chunk — in
      // which case skip past it rather than growing the buffer without bound.
      const chunkWasFull = start + bytesRead < size
      if (!chunkWasFull) return { lines: [], offset: start, hasMore: false, skipped: 0 }

      const skipTo = (await findNextNewline(fh, start + bytesRead, size, chunkBytes)) ?? size
      return {
        lines: [],
        offset: skipTo,
        hasMore: skipTo < size,
        skipped: skipTo - start,
      }
    }

    const text = buf.subarray(0, lastNewline).toString('utf8')
    const lines = text.length === 0 ? [] : text.split('\n')
    const offset = start + lastNewline + 1

    return {
      lines: lines.map(stripCr).filter((l) => l.length > 0),
      offset,
      hasMore: offset < size,
      skipped: 0,
    }
  } finally {
    await fh.close()
  }
}

/** Byte just past the next newline at or after `from`, or null if there is none. */
async function findNextNewline(
  fh: Awaited<ReturnType<typeof open>>,
  from: number,
  size: number,
  chunkBytes: number,
): Promise<number | null> {
  let pos = from
  const scratch = Buffer.allocUnsafe(Math.min(chunkBytes, 1024 * 1024))

  while (pos < size) {
    const want = Math.min(scratch.length, size - pos)
    const { bytesRead } = await fh.read(scratch, 0, want, pos)
    if (bytesRead === 0) return null

    const idx = scratch.subarray(0, bytesRead).indexOf(NEWLINE)
    if (idx !== -1) return pos + idx + 1
    pos += bytesRead
  }

  return null
}

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/**
 * Reads a file to its end from `fromOffset`, yielding each batch of lines.
 * Memory stays bounded to one chunk regardless of file size.
 */
export async function* readAllLines(
  filePath: string,
  fromOffset = 0,
  chunkBytes: number = DEFAULT_CHUNK_BYTES,
): AsyncGenerator<TailResult> {
  let offset = fromOffset
  for (;;) {
    const result = await readNewLines(filePath, offset, chunkBytes)
    if (result.offset === offset && result.lines.length === 0) return // no progress
    offset = result.offset
    if (result.lines.length > 0 || result.skipped > 0) yield result
    if (!result.hasMore) return
  }
}

/**
 * Recursively lists files under `root` matching `match`. A missing root yields
 * an empty list — the normal case for a CLI that was never installed.
 */
export async function walkFiles(root: string, match: (path: string) => boolean): Promise<string[]> {
  const found: string[] = []

  async function visit(dir: string): Promise<void> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return // unreadable, or removed mid-walk
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await visit(full)
      else if (entry.isFile() && match(full)) found.push(full)
    }
  }

  await visit(root)
  return found
}

/**
 * Coalesces rapid repeat calls per key into a single trailing invocation.
 * Session files are appended in bursts; without this one assistant turn would
 * trigger several redundant reads.
 */
export function coalesce<K>(
  delayMs: number,
  fn: (key: K) => void,
): { schedule(key: K): void; cancelAll(): void } {
  const timers = new Map<K, NodeJS.Timeout>()

  return {
    schedule(key: K): void {
      const existing = timers.get(key)
      if (existing) clearTimeout(existing)
      timers.set(
        key,
        setTimeout(() => {
          timers.delete(key)
          fn(key)
        }, delayMs),
      )
    },
    cancelAll(): void {
      for (const t of timers.values()) clearTimeout(t)
      timers.clear()
    },
  }
}

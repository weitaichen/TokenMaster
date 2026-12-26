import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { UsageEvent } from '../src/core/types.js'
import type { FileOffsets } from '../src/sources/TokenSource.js'
import { FileWatchingSource } from '../src/sources/base.js'

const SLOW_LINES = 300

/** A source whose lines in the "slow" file take long enough to parse that the
 *  read has to yield part-way through. */
class SlowSource extends FileWatchingSource {
  readonly id = 'claude' as const
  readonly displayName = 'Slow'
  constructor(
    private readonly root: string,
    options: ConstructorParameters<typeof FileWatchingSource>[0],
  ) {
    super(options)
  }
  slowStarted = false
  protected override get logRoot(): string {
    return this.root
  }
  protected override get configRoot(): string {
    return this.root
  }
  protected override get noDataDetail(): string {
    return 'none'
  }
  protected override matches(path: string): boolean {
    return path.endsWith('.jsonl')
  }
  protected override parseLine(line: string, file: string): UsageEvent | null {
    if (line === 'poison') throw new Error('unparseable in a way nobody anticipated')
    if (file.endsWith('slow.jsonl')) {
      this.slowStarted = true
      const end = performance.now() + 2
      while (performance.now() < end) {
        /* a heavy line */
      }
    }
    return { id: `${file}:${line}`, provider: 'claude', ts: 1, model: 'm', input: 0, cacheWrite: 0, cacheRead: 0, output: 1 }
  }
}

describe('read offsets', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-offsets-'))
    await mkdir(join(dir, 'logs'), { recursive: true })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('are never saved past lines whose usage has not been handed over yet', async () => {
    // Parsing yields part-way through a batch. If the offset moved before the
    // batch was delivered, another file finishing meanwhile would publish it,
    // and a save followed by a quit would skip that usage on the next launch.
    const slow = join(dir, 'logs', 'slow.jsonl')
    const quick = join(dir, 'logs', 'quick.jsonl')
    const slowBody = Array.from({ length: SLOW_LINES }, (_, i) => `line-${i}`).join('\n') + '\n'

    let delivered = 0
    const unsafe: string[] = []
    const src = new SlowSource(join(dir, 'logs'), {
      debounceMs: 10,
      onOffsetsChanged: (offsets: FileOffsets) => {
        if (offsets[slow] === Buffer.byteLength(slowBody) && delivered < SLOW_LINES) {
          unsafe.push(`offset at end with ${delivered}/${SLOW_LINES} delivered`)
        }
      },
    })
    const watcher = await src.watch((events) => {
      delivered += events.filter((e) => e.id.startsWith(slow)).length
    })
    try {
      await writeFile(slow, slowBody, 'utf8')
      while (!src.slowStarted) await new Promise((r) => setTimeout(r, 5))
      await appendFile(quick, 'only\n', 'utf8')

      const deadline = Date.now() + 8_000
      while (delivered < SLOW_LINES && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))

      expect(delivered).toBe(SLOW_LINES)
      expect(unsafe).toEqual([])
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('move past a line the parser chokes on, keeping the rest of the file live', async () => {
    // The offset only moves once a batch is parsed; a line that throws must
    // not pin it there, or that file would stop being read for good.
    const file = join(dir, 'logs', 'mixed.jsonl')
    const seen: string[] = []
    const src = new SlowSource(join(dir, 'logs'), { debounceMs: 10 })
    const watcher = await src.watch((events) => seen.push(...events.map((e) => e.id.split(':').at(-1)!)))
    try {
      await writeFile(file, 'before\npoison\nafter\n', 'utf8')
      const wait = async (want: string) => {
        const deadline = Date.now() + 5_000
        while (!seen.includes(want) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
      }
      await wait('after')
      expect(seen).toEqual(['before', 'after'])

      await appendFile(file, 'later\n', 'utf8')
      await wait('later')
      expect(seen).toEqual(['before', 'after', 'later'])
    } finally {
      await watcher.close()
    }
  }, 20_000)
})

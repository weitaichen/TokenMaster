import { mkdtemp, rm, writeFile, appendFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { coalesce, readAllLines, readNewLines, walkFiles } from '../src/sources/tailer.js'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tt-tailer-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function collect(file: string, from = 0, chunk?: number): Promise<string[]> {
  const out: string[] = []
  for await (const batch of readAllLines(file, from, chunk)) out.push(...batch.lines)
  return out
}

describe('readNewLines', () => {
  it('reads complete lines and reports the next offset', async () => {
    const f = join(dir, 'a.jsonl')
    await writeFile(f, 'one\ntwo\n', 'utf8')

    const r = await readNewLines(f, 0)
    expect(r.lines).toEqual(['one', 'two'])
    expect(r.offset).toBe(8)
    expect(r.hasMore).toBe(false)
  })

  it('leaves a trailing partial line for the next pass', async () => {
    const f = join(dir, 'b.jsonl')
    await writeFile(f, 'done\npartia', 'utf8')

    const first = await readNewLines(f, 0)
    expect(first.lines).toEqual(['done'])
    expect(first.offset).toBe(5)

    // The rest of the record arrives.
    await appendFile(f, 'l\n', 'utf8')
    const second = await readNewLines(f, first.offset)
    expect(second.lines).toEqual(['partial'])
  })

  it('returns nothing when no line is terminated yet', async () => {
    const f = join(dir, 'c.jsonl')
    await writeFile(f, 'incomplete', 'utf8')
    const r = await readNewLines(f, 0)
    expect(r.lines).toEqual([])
    expect(r.offset).toBe(0)
  })

  it('is a no-op when the offset is already at EOF', async () => {
    const f = join(dir, 'd.jsonl')
    await writeFile(f, 'x\n', 'utf8')
    const r = await readNewLines(f, 2)
    expect(r.lines).toEqual([])
    expect(r.hasMore).toBe(false)
  })

  it('restarts from zero when the file shrank', async () => {
    const f = join(dir, 'e.jsonl')
    await writeFile(f, 'aaaa\nbbbb\ncccc\n', 'utf8')
    await writeFile(f, 'new\n', 'utf8') // rewritten, now much shorter

    const r = await readNewLines(f, 15)
    expect(r.lines).toEqual(['new'])
    expect(r.offset).toBe(4)
  })

  it('does not split multi-byte characters across a chunk boundary', async () => {
    const f = join(dir, 'utf8.jsonl')
    const lines = ['李逍遙修練中', '御劍飛行', '仙劍奇俠傳']
    await writeFile(f, lines.join('\n') + '\n', 'utf8')

    // Lines are 19/13/16 bytes. A 20-byte chunk lands partway through a
    // 3-byte character on every pass, so a naive byte cut would corrupt them.
    expect(await collect(f, 0, 20)).toEqual(lines)
  })

  it('strips CRLF terminators', async () => {
    const f = join(dir, 'crlf.jsonl')
    await writeFile(f, 'one\r\ntwo\r\n', 'utf8')
    const r = await readNewLines(f, 0)
    expect(r.lines).toEqual(['one', 'two'])
  })

  it('skips past a single line larger than the chunk instead of stalling', async () => {
    const f = join(dir, 'huge.jsonl')
    const huge = 'x'.repeat(5000)
    await writeFile(f, `${huge}\nsmall\n`, 'utf8')

    // Chunk far smaller than the first line. It must be skipped, not looped on.
    expect(await collect(f, 0, 64)).toEqual(['small'])
  })

  it('signals hasMore when the chunk cap truncates the read', async () => {
    const f = join(dir, 'many.jsonl')
    await writeFile(f, Array.from({ length: 50 }, (_, i) => `line${i}`).join('\n') + '\n', 'utf8')

    const first = await readNewLines(f, 0, 32)
    expect(first.hasMore).toBe(true)
    expect(first.lines.length).toBeGreaterThan(0)
    expect(first.lines.length).toBeLessThan(50)
  })
})

describe('readAllLines', () => {
  it('reads a whole file across many chunks without losing lines', async () => {
    const f = join(dir, 'big.jsonl')
    const expected = Array.from({ length: 500 }, (_, i) => `record-${i}`)
    await writeFile(f, expected.join('\n') + '\n', 'utf8')

    expect(await collect(f, 0, 128)).toEqual(expected)
  })

  it('yields nothing for an empty file', async () => {
    const f = join(dir, 'empty.jsonl')
    await writeFile(f, '', 'utf8')
    expect(await collect(f)).toEqual([])
  })
})

describe('walkFiles', () => {
  it('finds matching files recursively', async () => {
    await mkdir(join(dir, 'p1', 'nested'), { recursive: true })
    await writeFile(join(dir, 'p1', 'a.jsonl'), '', 'utf8')
    await writeFile(join(dir, 'p1', 'nested', 'b.jsonl'), '', 'utf8')
    await writeFile(join(dir, 'p1', 'skip.txt'), '', 'utf8')

    const found = await walkFiles(dir, (p) => p.endsWith('.jsonl'))
    expect(found).toHaveLength(2)
    expect(found.every((p) => p.endsWith('.jsonl'))).toBe(true)
  })

  it('returns empty for a missing root rather than throwing', async () => {
    expect(await walkFiles(join(dir, 'does-not-exist'), () => true)).toEqual([])
  })
})

describe('coalesce', () => {
  it('collapses a burst into one trailing call per key', async () => {
    const calls: string[] = []
    const c = coalesce<string>(20, (k) => calls.push(k))

    c.schedule('a')
    c.schedule('a')
    c.schedule('a')
    c.schedule('b')

    await new Promise((r) => setTimeout(r, 60))
    expect(calls.sort()).toEqual(['a', 'b'])
  })

  it('cancelAll prevents pending invocations', async () => {
    const calls: string[] = []
    const c = coalesce<string>(20, (k) => calls.push(k))
    c.schedule('a')
    c.cancelAll()

    await new Promise((r) => setTimeout(r, 60))
    expect(calls).toEqual([])
  })
})

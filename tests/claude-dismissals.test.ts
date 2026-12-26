import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dismissedQuestionReader } from '../src/sources/claude-dismissals.js'
import { readLogEntries, readTableEntries } from '../src/sources/leveldb.js'

const varint = (n: number): Buffer => {
  const out: number[] = []
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80)
    n = Math.floor(n / 0x80)
  }
  out.push(n)
  return Buffer.from(out)
}
const sized = (b: Buffer) => Buffer.concat([varint(b.length), b])

/** One write batch, as LevelDB's log carries it. Null value: a deletion. */
function batch(entries: Array<[string, Buffer | null]>): Buffer {
  const parts: Buffer[] = [Buffer.alloc(8), Buffer.alloc(4)]
  parts[1]!.writeUInt32LE(entries.length)
  for (const [key, value] of entries) {
    parts.push(Buffer.from([value === null ? 0 : 1]), sized(Buffer.from(key, 'latin1')))
    if (value !== null) parts.push(sized(value))
  }
  return Buffer.concat(parts)
}

const FULL = 1
const FIRST = 2
const LAST = 4
function record(type: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(7)
  header.writeUInt16LE(payload.length, 4)
  header[6] = type
  return Buffer.concat([header, payload])
}

/** A block of prefix-compressed entries, as LevelDB's tables hold them. */
function block(entries: Array<[Buffer, Buffer]>): Buffer {
  const parts: Buffer[] = []
  let previous: Buffer = Buffer.alloc(0)
  for (const [key, value] of entries) {
    let shared = 0
    while (shared < key.length && shared < previous.length && key[shared] === previous[shared]) shared++
    parts.push(varint(shared), varint(key.length - shared), varint(value.length), key.subarray(shared), value)
    previous = key
  }
  const trailer = Buffer.alloc(8)
  trailer.writeUInt32LE(0, 0) // one restart, at the start
  trailer.writeUInt32LE(1, 4)
  return Buffer.concat([...parts, trailer])
}

/** Snappy of `run` twice over then `tail`: a literal, a copy of it, another literal. */
function snappyRepeated(run: Buffer, tail: Buffer): Buffer {
  const literal = (b: Buffer) => Buffer.concat([Buffer.from([(b.length - 1) << 2]), b])
  const copy = Buffer.from([((run.length - 1) << 2) | 2, run.length & 0xff, run.length >> 8])
  return Buffer.concat([varint(run.length * 2 + tail.length), literal(run), copy, literal(tail)])
}

/** A table of one data block, followed as LevelDB does: index block, then footer. */
function table(data: Buffer, compressed: boolean): Buffer {
  const dataTrailer = Buffer.from([compressed ? 1 : 0, 0, 0, 0, 0])
  const handle = Buffer.concat([varint(0), varint(data.length)])
  const index = block([[Buffer.from('z'), handle]])
  const indexOffset = data.length + dataTrailer.length
  const footer = Buffer.alloc(48)
  Buffer.concat([varint(0), varint(0), varint(indexOffset), varint(index.length)]).copy(footer)
  Buffer.from('57fb808b247547db', 'hex').copy(footer, 40)
  return Buffer.concat([data, dataTrailer, index, Buffer.from([0, 0, 0, 0, 0]), footer])
}

const internalKey = (key: string, type = 1) => {
  const tag = Buffer.alloc(8)
  tag[0] = type
  return Buffer.concat([Buffer.from(key, 'latin1'), tag])
}

const KEY = '_https://claude.ai\x00\x01epitaxy.dismissedTurnReceipts'
/** Chromium's value: a format byte, here Latin-1, then the text. */
const stored = (value: unknown) => Buffer.concat([Buffer.from([1]), Buffer.from(JSON.stringify(value), 'latin1')])

describe('LevelDB files', () => {
  const entriesOfLog = (file: Buffer) => {
    const seen: Array<[string, string]> = []
    readLogEntries(file, (k, v) => seen.push([k.toString('latin1'), v.toString('latin1')]))
    return seen
  }
  const entriesOfTable = (file: Buffer) => {
    const seen: Array<[string, string]> = []
    readTableEntries(file, (k, v) => seen.push([k.toString('latin1'), v.toString('latin1')]))
    return seen
  }

  it('reads a log, leaving out deletions', () => {
    const log = record(FULL, batch([['a', Buffer.from('1')], ['gone', null], ['b', Buffer.from('2')]]))
    expect(entriesOfLog(log)).toEqual([['a', '1'], ['b', '2']])
  })

  it('reads a batch split across log records', () => {
    const whole = batch([['key', Buffer.from('value')]])
    const log = Buffer.concat([record(FIRST, whole.subarray(0, 10)), record(LAST, whole.subarray(10))])
    expect(entriesOfLog(log)).toEqual([['key', 'value']])
  })

  it('skips the padding at the end of a 32 KB log block', () => {
    const big = record(FULL, batch([['big', Buffer.alloc(32_768 - 7 - 12 - 2 - 3 - 3 - 3, 0x41)]]))
    const padded = Buffer.concat([big, Buffer.alloc(32_768 - big.length)])
    const log = Buffer.concat([padded, record(FULL, batch([['next', Buffer.from('v')]]))])
    expect(entriesOfLog(log).map(([k]) => k)).toEqual(['big', 'next'])
  })

  it('stops at a record still being written', () => {
    const whole = record(FULL, batch([['done', Buffer.from('1')]]))
    const partial = record(FULL, batch([['partial', Buffer.from('2')]])).subarray(0, 12)
    expect(entriesOfLog(Buffer.concat([whole, partial]))).toEqual([['done', '1']])
  })

  it('reads a table block stored as is, leaving out deletions', () => {
    const data = block([
      [internalKey('apple'), Buffer.from('1')],
      [internalKey('apricot', 0), Buffer.alloc(0)],
      [internalKey('banana'), Buffer.from('2')],
    ])
    expect(entriesOfTable(table(data, false))).toEqual([['apple', '1'], ['banana', '2']])
  })

  it('reads a table block compressed with snappy', () => {
    // A copy needs repetition: the same entry twice, then the block's trailer.
    const whole = block([[internalKey('key'), Buffer.from('value')]])
    const entry = whole.subarray(0, -8)
    const trailer = whole.subarray(-8)
    expect(entriesOfTable(table(snappyRepeated(entry, trailer), true))).toEqual([['key', 'value'], ['key', 'value']])
  })
})

describe('dismissedQuestionReader', () => {
  let dir: string

  beforeEach(async () => {
    dir = join(await mkdtemp(join(tmpdir(), 'tt-ls-')), 'leveldb')
    await mkdir(dir)
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const log = (name: string, ...batches: Buffer[]) =>
    writeFile(join(dir, name), Buffer.concat(batches.map((b) => record(FULL, b))))

  it('finds the boxes closed, whichever conversation they belong to', async () => {
    await log('000001.log', batch([[KEY, stored({ local_a: ['toolu_1'], local_b: ['toolu_2', 'toolu_3'] })]]))
    const found = await dismissedQuestionReader(dir)()
    expect([...found].sort()).toEqual(['toolu_1', 'toolu_2', 'toolu_3'])
  })

  it('finds them in a table, once the log has been compacted', async () => {
    const data = block([[internalKey(KEY), stored({ local_a: ['toolu_1'] })]])
    await writeFile(join(dir, '000002.ldb'), table(data, false))
    expect([...(await dismissedQuestionReader(dir)())]).toEqual(['toolu_1'])
  })

  it('takes a value stored as UTF-16', async () => {
    const text = Buffer.from(JSON.stringify({ local_a: ['toolu_1'] }), 'utf16le')
    await log('000001.log', batch([[KEY, Buffer.concat([Buffer.from([0]), text])]]))
    expect([...(await dismissedQuestionReader(dir)())]).toEqual(['toolu_1'])
  })

  it('finds the key when a log block boundary falls inside it', async () => {
    // A record header then sits between its bytes, so the file does not contain it whole.
    const name = Buffer.from('epitaxy.dismissedTurnReceipts')
    const value = stored({ local_a: ['toolu_1'] })
    const room = 32_768 - 7
    const withFiller = (size: number) => batch([['f', Buffer.alloc(size, 0x41)], [KEY, value]])
    const nameAt = withFiller(30_000).indexOf(name)
    const whole = withFiller(30_000 + room - 10 - nameAt)
    const file = Buffer.concat([record(FIRST, whole.subarray(0, room)), record(LAST, whole.subarray(room))])
    expect(file.includes(name)).toBe(false)

    await writeFile(join(dir, '000001.log'), file)
    expect([...(await dismissedQuestionReader(dir)())]).toEqual(['toolu_1'])
  })

  it('takes no notice of other keys', async () => {
    await log('000001.log', batch([['_https://claude.ai\x00\x01other', stored({ local_a: ['toolu_1'] })]]))
    expect([...(await dismissedQuestionReader(dir)())]).toEqual([])
  })

  it('follows new closes, and keeps what it has seen when the key moves or the read fails', async () => {
    const read = dismissedQuestionReader(dir)
    await log('000001.log', batch([[KEY, stored({ local_a: ['toolu_1'] })]]))
    expect([...(await read())]).toEqual(['toolu_1'])

    await log('000001.log', batch([[KEY, stored({ local_a: ['toolu_1', 'toolu_2'] })]]))
    expect([...(await read())].sort()).toEqual(['toolu_1', 'toolu_2'])

    // Mid-compaction the old log has gone and the new table is not there yet.
    await rm(join(dir, '000001.log'))
    expect([...(await read())].sort()).toEqual(['toolu_1', 'toolu_2'])

    // A value that does not parse, a table that does not either.
    await log('000003.log', batch([[KEY, Buffer.concat([Buffer.from([1]), Buffer.from('{"local_a":["tool')])]]))
    await writeFile(join(dir, '000004.ldb'), Buffer.from('not a table'))
    expect([...(await read())].sort()).toEqual(['toolu_1', 'toolu_2'])
  })

  it('finds nothing without the desktop app', async () => {
    expect([...(await dismissedQuestionReader(join(dir, 'missing'))())]).toEqual([])
    expect([...(await dismissedQuestionReader(null)())]).toEqual([])
  })
})

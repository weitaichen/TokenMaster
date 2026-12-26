/**
 * Reads the two kinds of file LevelDB keeps, which is how Chromium stores an
 * app's local storage on disk.
 *
 * Just enough to walk what they hold: no checksums, and no notion of which
 * version of a key is the current one. A caller sees every version still on
 * disk, in no promised order. Deletions are left out.
 */
export type OnEntry = (key: Buffer, value: Buffer) => void

const LOG_BLOCK_BYTES = 32_768
const LOG_HEADER_BYTES = 7
const FOOTER_BYTES = 48
const TABLE_MAGIC = Buffer.from('57fb808b247547db', 'hex')

const enum LogRecord {
  Full = 1,
  First = 2,
  Middle = 3,
  Last = 4,
}

function readVarint(b: Buffer, start: number): [value: number, next: number] {
  let value = 0
  let scale = 1
  for (let p = start; p < b.length; p++) {
    const byte = b[p]!
    value += (byte & 0x7f) * scale
    if (byte < 0x80) return [value, p + 1]
    scale *= 128
  }
  throw new RangeError('truncated varint')
}

/** Everything in a write-ahead log. A record still being written ends the walk. */
export function readLogEntries(file: Buffer, onEntry: OnEntry): void {
  let p = 0
  let pending: Buffer[] = []
  while (p + LOG_HEADER_BYTES <= file.length) {
    const left = LOG_BLOCK_BYTES - (p % LOG_BLOCK_BYTES)
    // Too little room for a header: the rest of the block is padding.
    if (left < LOG_HEADER_BYTES) {
      p += left
      continue
    }
    const length = file.readUInt16LE(p + 4)
    const type = file[p + 6]!
    if (type === 0 && length === 0) {
      p += left
      continue
    }
    if (p + LOG_HEADER_BYTES + length > file.length) return
    const part = file.subarray(p + LOG_HEADER_BYTES, p + LOG_HEADER_BYTES + length)
    p += LOG_HEADER_BYTES + length

    if (type === LogRecord.Full) {
      readBatch(part, onEntry)
    } else if (type === LogRecord.First) {
      pending = [part]
    } else if (type === LogRecord.Middle) {
      pending.push(part)
    } else if (type === LogRecord.Last) {
      pending.push(part)
      readBatch(Buffer.concat(pending), onEntry)
      pending = []
    }
  }
}

function readBatch(batch: Buffer, onEntry: OnEntry): void {
  // A batch opens with its sequence number and entry count.
  let p = 12
  while (p < batch.length) {
    const type = batch[p++]
    let length: number
    ;[length, p] = readVarint(batch, p)
    const key = batch.subarray(p, p + length)
    p += length
    if (type === 1) {
      ;[length, p] = readVarint(batch, p)
      onEntry(key, batch.subarray(p, p + length))
      p += length
    }
  }
}

/** Everything in a table file. Throws on a file that is not one, or not yet whole. */
export function readTableEntries(file: Buffer, onEntry: OnEntry): void {
  if (file.length < FOOTER_BYTES || !file.subarray(file.length - TABLE_MAGIC.length).equals(TABLE_MAGIC)) {
    throw new Error('not a whole table file')
  }
  // The footer holds where the metaindex is, then where the index is.
  let p = file.length - FOOTER_BYTES
  for (let skip = 0; skip < 2; skip++) [, p] = readVarint(file, p)
  let indexOffset: number
  let indexSize: number
  ;[indexOffset, p] = readVarint(file, p)
  ;[indexSize] = readVarint(file, p)

  walkBlock(blockAt(file, indexOffset, indexSize), (_, handle) => {
    const [offset, next] = readVarint(handle, 0)
    const [size] = readVarint(handle, next)
    walkBlock(blockAt(file, offset, size), (internalKey, value) => {
      // A key ends in eight bytes of sequence number and type, the type first.
      const tag = internalKey.length - 8
      if (internalKey[tag] === 1) onEntry(internalKey.subarray(0, tag), value)
    })
  })
}

function blockAt(file: Buffer, offset: number, size: number): Buffer {
  const raw = file.subarray(offset, offset + size)
  const compression = file[offset + size]
  if (compression === 0) return raw
  if (compression === 1) return unsnappy(raw)
  throw new Error(`unknown block compression ${compression}`)
}

function walkBlock(block: Buffer, onEntry: OnEntry): void {
  const restarts = block.readUInt32LE(block.length - 4)
  const end = block.length - 4 - restarts * 4
  let key = Buffer.alloc(0)
  let p = 0
  while (p < end) {
    let shared: number
    let unshared: number
    let valueLength: number
    ;[shared, p] = readVarint(block, p)
    ;[unshared, p] = readVarint(block, p)
    ;[valueLength, p] = readVarint(block, p)
    key = Buffer.concat([key.subarray(0, shared), block.subarray(p, p + unshared)])
    p += unshared
    onEntry(key, block.subarray(p, p + valueLength))
    p += valueLength
  }
}

/** Snappy's block format: literals, and copies of what has already been written. */
function unsnappy(source: Buffer): Buffer {
  const [length, start] = readVarint(source, 0)
  const out = Buffer.allocUnsafe(length)
  let o = 0
  let p = start
  while (p < source.length) {
    const tag = source[p++]!
    const kind = tag & 3
    if (kind === 0) {
      let count = tag >> 2
      if (count >= 60) {
        const extra = count - 59
        count = source.readUIntLE(p, extra)
        p += extra
      }
      count += 1
      source.copy(out, o, p, p + count)
      o += count
      p += count
      continue
    }
    let count: number
    let distance: number
    if (kind === 1) {
      count = ((tag >> 2) & 7) + 4
      distance = ((tag >> 5) << 8) | source[p]!
      p += 1
    } else if (kind === 2) {
      count = (tag >> 2) + 1
      distance = source.readUInt16LE(p)
      p += 2
    } else {
      count = (tag >> 2) + 1
      distance = source.readUInt32LE(p)
      p += 4
    }
    if (distance === 0 || distance > o) throw new RangeError('bad snappy copy')
    // One byte at a time: a copy may overlap what it is writing.
    for (let i = 0; i < count; i++, o++) out[o] = out[o - distance]!
  }
  return out.subarray(0, o)
}

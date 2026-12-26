import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ClaudeSource } from '../src/sources/claude.js'
import { sessionStatus } from '../src/shared/ipc.js'

/** Holds a transcript scan at the two points where live tailing can overtake it. */
const scan = vi.hoisted(() => ({
  /** Read from the file, not yet looked at. */
  read: new Set<string>(),
  beforeParsing: Promise.resolve() as Promise<void>,
  /** All read and looked at, not yet finished. */
  atEnd: new Set<string>(),
  beforeFinishing: Promise.resolve() as Promise<void>,
  /** Files whose next read fails. */
  failOnce: new Set<string>(),
}))

vi.mock('../src/sources/tailer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/sources/tailer.js')>()
  return {
    ...real,
    readAllLines: async function* (file: string) {
      if (scan.failOnce.delete(file)) throw new Error('EBUSY: resource busy or locked')
      for await (const batch of real.readAllLines(file)) {
        scan.read.add(file)
        await scan.beforeParsing
        yield batch
      }
      scan.atEnd.add(file)
      await scan.beforeFinishing
    },
  }
})

let seq = 0
const assistant = (extra: Record<string, unknown>, content: unknown[] = []) =>
  JSON.stringify({
    type: 'assistant',
    isSidechain: false,
    requestId: `r_${seq}`,
    timestamp: new Date().toISOString(),
    message: {
      id: `m_${seq++}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5',
      content,
      stop_reason: 'tool_use',
      usage: { input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 50 },
    },
    ...extra,
  })

const answer = () =>
  JSON.stringify({
    type: 'user',
    isSidechain: false,
    sessionId: 'parent',
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_q', content: 'answered' }] },
  })

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('timed out waiting for condition')
}

describe('a transcript scan that fails', () => {
  it('is tried again for a conversation only it can list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tt-scan-'))
    scan.beforeParsing = Promise.resolve()
    scan.beforeFinishing = Promise.resolve()
    const project = join(dir, 'projects', 'proj-a')
    await mkdir(project, { recursive: true })
    const parentFile = join(project, 'parent.jsonl')
    const childFile = join(project, 'child.jsonl')
    await writeFile(parentFile, assistant({ sessionId: 'parent' }) + '\n', 'utf8')
    await writeFile(childFile, '', 'utf8')
    scan.failOnce.add(parentFile)

    const src = new ClaudeSource({
      configDir: dir,
      offsets: { [parentFile]: (await stat(parentFile)).size },
      debounceMs: 10,
      reconcileIntervalMs: 200,
      sideSessionCheckIntervalMs: 50,
      sideSessions: async () => new Map([['parent', ['child']]]),
    })
    const watcher = await src.watch(() => {})
    try {
      await appendFile(childFile, assistant({ sessionId: 'child' }) + '\n', 'utf8')
      await waitFor(() => !scan.failOnce.has(parentFile))
      await waitFor(() => src.listSessions().some((s) => s.sessionId === 'parent'))
    } finally {
      await watcher.close()
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)
})

describe('a question tool still open when a transcript scan ends', () => {
  let dir: string
  let parentFile: string
  let releaseParsing: () => void
  let releaseFinishing: () => void
  let src: ClaudeSource
  let watcher: { close(): Promise<void> }

  const parentRow = () => src.listSessions().find((s) => s.sessionId === 'parent')

  /** A conversation asking since before the app started, listed through a session it started. */
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-scan-'))
    scan.read.clear()
    scan.atEnd.clear()
    scan.beforeParsing = new Promise((resolve) => (releaseParsing = resolve))
    scan.beforeFinishing = new Promise((resolve) => (releaseFinishing = resolve))

    const project = join(dir, 'projects', 'proj-a')
    await mkdir(project, { recursive: true })
    parentFile = join(project, 'parent.jsonl')
    const childFile = join(project, 'child.jsonl')
    await writeFile(
      parentFile,
      JSON.stringify({ type: 'custom-title', sessionId: 'parent', customTitle: 'The parent' }) +
        '\n' +
        assistant({ sessionId: 'parent' }, [{ type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: {} }]) +
        '\n',
      'utf8',
    )
    await writeFile(childFile, '', 'utf8')

    src = new ClaudeSource({
      configDir: dir,
      offsets: { [parentFile]: (await stat(parentFile)).size },
      debounceMs: 10,
      reconcileIntervalMs: 200,
      sideSessionCheckIntervalMs: 50,
      sideSessions: async () => new Map([['parent', ['child']]]),
    })
    watcher = await src.watch(() => {})

    await appendFile(childFile, assistant({ sessionId: 'child' }) + '\n', 'utf8')
    await waitFor(() => scan.read.has(parentFile))
  })

  afterEach(async () => {
    releaseParsing()
    releaseFinishing()
    await watcher.close()
    await rm(dir, { recursive: true, force: true })
  })

  async function scanToTheEnd(): Promise<void> {
    releaseParsing()
    await waitFor(() => scan.atEnd.has(parentFile))
  }

  /** Writes a record, waits for the live tail to take it in, then lets the scan finish. */
  async function whileScanning(record: string): Promise<void> {
    await appendFile(parentFile, record + '\n', 'utf8')
    // Not listed until the scan ends, except by what the live tail has just read.
    await waitFor(() => parentRow() !== undefined)
    releaseParsing()
    releaseFinishing()
    await waitFor(() => parentRow()!.title === 'The parent')
  }

  it('stands through unrelated activity', async () => {
    await scanToTheEnd()
    // A background agent of this conversation, at work.
    await whileScanning(assistant({ sessionId: 'parent', isSidechain: true }))
    expect(sessionStatus(parentRow()!, Date.now())).toBe('asking')
  }, 20_000)

  it('is gone once answered after the scan has taken the question in', async () => {
    await scanToTheEnd()
    await whileScanning(answer())
    expect(parentRow()!.askingSince).toBeNull()
  }, 20_000)

  it('is gone once answered after the scan read the question but before it looked at it', async () => {
    await whileScanning(answer())
    expect(parentRow()!.askingSince).toBeNull()
  }, 20_000)
})

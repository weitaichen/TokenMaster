import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openSessions, waitingHosts } from '../src/sources/claude-hosts.js'

/**
 * Claude Code writes one file per running process under `sessions/`, shaped
 * like this (desktop app, 2.1.309): which conversation it hosts, its pid, and
 * when the process started as Windows file time.
 */
const entry = (pid: number, sessionId: string, procStart: string) =>
  JSON.stringify({ pid, sessionId, cwd: 'D:\\x', procStart, kind: 'interactive', entrypoint: 'claude-desktop', status: 'idle' })

/** 2026-10-29 14:09:38 +08:00 — a real procStart and the moment it names. */
const PROC_START = '134377277784189921'
const PROC_START_MS = Date.parse('2026-10-29T06:09:38.418Z')

describe('openSessions', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-hosts-'))
    await mkdir(join(dir, 'sessions'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('finds a conversation whose Claude Code process is still the one that wrote the file, and when it started', async () => {
    await writeFile(join(dir, 'sessions', '107828.json'), entry(107828, 'detr', PROC_START), 'utf8')
    const started = async (pids: number[]) => new Map(pids.map((pid) => [pid, PROC_START]))
    const open = await openSessions(dir, new Set(['detr']), started)
    expect([...open.keys()]).toEqual(['detr'])
    expect(Math.abs(open.get('detr')![0]! - PROC_START_MS)).toBeLessThan(1)
  })

  it('does not trust a pid that Windows has since given to another process', async () => {
    // A leftover file from a closed session: the pid now belongs to svchost.
    await writeFile(join(dir, 'sessions', '13260.json'), entry(13260, 'old', '134364362199154087'), 'utf8')
    await writeFile(join(dir, 'sessions', '400.json'), entry(400, 'gone', PROC_START), 'utf8')
    const started = async () => new Map([[13260, '134377999999999999']])
    expect(await openSessions(dir, new Set(['old', 'gone']), started)).toEqual(new Map())
  })

  it('asks only about the conversations it was given, and survives a half-written file', async () => {
    await writeFile(join(dir, 'sessions', '1.json'), entry(1, 'wanted', PROC_START), 'utf8')
    await writeFile(join(dir, 'sessions', '2.json'), entry(2, 'other', PROC_START), 'utf8')
    await writeFile(join(dir, 'sessions', '3.json'), '{"pid": 3, "sess', 'utf8')
    const asked: number[][] = []
    const started = async (pids: number[]) => {
      asked.push(pids)
      return new Map(pids.map((pid) => [pid, PROC_START]))
    }
    expect([...(await openSessions(dir, new Set(['wanted']), started)).keys()]).toEqual(['wanted'])
    expect(asked).toEqual([[1]])
  })

  it('finds nothing when Claude Code keeps no session files', async () => {
    await rm(join(dir, 'sessions'), { recursive: true })
    expect(await openSessions(dir, new Set(['x']), async () => new Map())).toEqual(new Map())
    expect(await waitingHosts(dir)).toEqual([])
  })
})

describe('waitingHosts', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-waiting-'))
    await mkdir(join(dir, 'sessions'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** As Claude Code 2.1.330 writes it while a permission request is out to the desktop app. */
  const waiting = (pid: number, sessionId: string, waitingFor: string, statusUpdatedAt = 1_793_000_000_000) =>
    JSON.stringify({ ...JSON.parse(entry(pid, sessionId, PROC_START)), status: 'waiting', waitingFor, statusUpdatedAt })

  it('finds the conversations waiting on the user, with what for and since when', async () => {
    await writeFile(join(dir, 'sessions', '1.json'), waiting(1, 'asks', 'permission prompt'), 'utf8')
    await writeFile(join(dir, 'sessions', '2.json'), waiting(2, 'question', 'input needed'), 'utf8')
    await writeFile(join(dir, 'sessions', '3.json'), entry(3, 'busy', PROC_START).replace('"idle"', '"busy"'), 'utf8')
    const found = await waitingHosts(dir)
    expect(found.sort((a, b) => a.pid - b.pid)).toEqual([
      { sessionId: 'asks', pid: 1, procStart: PROC_START, since: 1_793_000_000_000, waitingFor: 'permission prompt' },
      { sessionId: 'question', pid: 2, procStart: PROC_START, since: 1_793_000_000_000, waitingFor: 'input needed' },
    ])
  })

  it('leaves out a dialog the user opened themselves, and a half-written file', async () => {
    await writeFile(join(dir, 'sessions', '1.json'), waiting(1, 'config', 'dialog open'), 'utf8')
    await writeFile(join(dir, 'sessions', '2.json'), '{"pid": 2, "status": "wait', 'utf8')
    expect(await waitingHosts(dir)).toEqual([])
  })
})

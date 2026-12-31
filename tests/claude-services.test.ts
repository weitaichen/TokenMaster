import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseProcessTable, runningServices, type ProcessTable } from '../src/sources/claude-services.js'

/** Windows file time, in text, as Claude Code records when it started. */
const fileTime = (ms: number) => String((BigInt(ms) + 11_644_473_600_000n) * 10_000n)

const NOW = Date.parse('2026-12-30T02:40:00.000Z')
const HOST = 17460
const HOST_AT = NOW - 20 * 60_000
const LAUNCHED = NOW - 17 * 60_000

type Row = [pid: number, parent: number, name: string, createdAt?: number]

describe('runningServices', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-services-'))
    await mkdir(join(dir, 'sessions'))
    await host('s', HOST, HOST_AT)
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const host = (sessionId: string, pid: number, startedAt: number) =>
    writeFile(join(dir, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId, procStart: fileTime(startedAt), status: 'idle' }), 'utf8')

  /** Processes under the host; each starts at LAUNCHED unless told otherwise. */
  const table = (
    rows: Row[],
    listening: number[],
    busy: number[] = [],
    cpuMs: Record<number, number> = {},
    lifeCpuMs: Record<number, number> = {},
  ): ProcessTable => ({
    processes: [
      { pid: HOST, parent: 1, name: 'claude.exe', createdAt: HOST_AT, busy: true, cpuMs: 900, lifeCpuMs: 90_000 },
      ...rows.map(([pid, parent, name, createdAt]) => ({
        pid,
        parent,
        name,
        createdAt: createdAt ?? LAUNCHED,
        busy: busy.includes(pid),
        cpuMs: cpuMs[pid] ?? 0,
        lifeCpuMs: lifeCpuMs[pid] ?? 0,
      })),
    ],
    listening: new Set(listening),
  })

  /** Commands by name, with when their output files were made: one, just before
   *  LAUNCHED, unless told otherwise. */
  const look = async (
    rows: Row[],
    listening: number[],
    {
      commands = { web: LAUNCHED - 2 } as Record<string, number | null>,
      now = NOW,
      busy = [] as number[],
      cpuMs = {} as Record<number, number>,
      lifeCpuMs = {} as Record<number, number>,
    } = {},
  ) =>
    Object.fromEntries(
      await runningServices(
        dir,
        new Map([['s', Object.keys(commands)]]),
        now,
        async () => table(rows, listening, busy, cpuMs, lifeCpuMs),
        async (output) => commands[output] ?? null,
      ),
    )

  it('knows a command holding a port open, however many shells deep, for a service', async () => {
    // The reported case (2026-12-30): three services left running,
    // each a chain of shells down to the one process that listens.
    expect(
      await look(
        [
          [24400, HOST, 'bash.exe'],
          [13344, 24400, 'bash.exe'],
          [33700, 13344, 'conhost.exe'],
          [36404, 13344, 'bash.exe'],
          [38904, 36404, 'powershell.exe'],
          [20636, 38904, 'cmd.exe'],
          [35124, 20636, 'python.exe'],
          // What the service itself runs is its own business.
          [37964, 35124, 'claude.exe'],
        ],
        [35124],
      ),
    ).toEqual({ web: true })
  })

  it('takes a command that is still doing something for work, a server among it or not', async () => {
    expect(await look([[10, HOST, 'bash.exe'], [11, 10, 'python.exe']], [])).toEqual({ web: false })
    // A test run with a web server up for its tests.
    expect(await look([[10, HOST, 'bash.exe'], [11, 10, 'node.exe'], [12, 11, 'node.exe'], [13, 11, 'chrome.exe']], [12])).toEqual({
      web: false,
    })
    // Several servers started together are all there is to it.
    expect(await look([[10, HOST, 'bash.exe'], [12, 10, 'node.exe'], [13, 10, 'python.exe']], [12, 13])).toEqual({ web: true })
  })

  it('takes a script busy testing against its own server for work', async () => {
    // Nothing under the script but the server: it does the testing itself.
    const rows: Row[] = [[10, HOST, 'bash.exe'], [11, 10, 'python.exe'], [12, 11, 'python.exe']]
    expect(await look(rows, [12])).toEqual({ web: true })
    expect(await look(rows, [12], { busy: [11] })).toEqual({ web: false })
    // A server answering the odd request is no less a server.
    expect(await look(rows, [12], { busy: [12], cpuMs: { 12: 30 } })).toEqual({ web: true })
  })

  it('cannot tell a service in heavy use from a job that holds a port itself', async () => {
    // A training run with its master port open; a web console running someone's task.
    const rows: Row[] = [[10, HOST, 'bash.exe'], [11, 10, 'python.exe'], [12, 11, 'python.exe']]
    expect(await look(rows, [11], { cpuMs: { 11: 4_000 } })).toEqual({})
    expect(await look(rows, [11], { cpuMs: { 12: 4_000 } })).toEqual({})
    // What it started has worked all along, if not these few seconds.
    expect(await look(rows, [11], { lifeCpuMs: { 12: 15 * 60_000 } })).toEqual({})
  })

  it('knows a job that holds a port for work, a lull or not', async () => {
    // Up 17 minutes, and at work for most of them.
    const rows: Row[] = [[10, HOST, 'bash.exe'], [11, 10, 'python.exe']]
    expect(await look(rows, [11], { lifeCpuMs: { 11: 15 * 60_000 } })).toEqual({ web: false })
    expect(await look(rows, [11], { lifeCpuMs: { 11: 60_000 } })).toEqual({})
    // A server took a while to start, and little since.
    expect(await look(rows, [11], { lifeCpuMs: { 11: 20_000 } })).toEqual({ web: true })
  })

  it('gives a server a moment to prove it stays', async () => {
    const rows: Row[] = [[10, HOST, 'bash.exe'], [11, 10, 'node.exe']]
    expect(await look(rows, [11], { now: LAUNCHED + 10_000 })).toEqual({})
    expect(await look(rows, [11], { now: LAUNCHED + 40_000 })).toEqual({ web: true })
  })

  it('tells commands apart by when their output files were made, and work wins where it cannot', async () => {
    const later = LAUNCHED + 60_000
    const rows: Row[] = [[10, HOST, 'bash.exe'], [11, 10, 'node.exe'], [20, HOST, 'bash.exe', later], [21, 20, 'python.exe', later + 100]]
    expect(await look(rows, [11], { commands: { web: LAUNCHED - 17, tests: later - 1 } })).toEqual({ web: true, tests: false })
    // Started in the same breath: no telling which is which.
    const together: Row[] = [[10, HOST, 'bash.exe'], [11, 10, 'node.exe'], [20, HOST, 'bash.exe', LAUNCHED + 200], [21, 20, 'python.exe']]
    expect(await look(together, [11], { commands: { web: LAUNCHED - 1 } })).toEqual({ web: false })
    // Nor can anything be said of one whose file, or whose processes, are gone.
    expect(await look(rows, [11], { commands: { gone: null, ended: LAUNCHED - 5_000 } })).toEqual({})
  })

  it('looks no further than the Claude Code that launched the command', async () => {
    const rows: Row[] = [[10, HOST, 'bash.exe'], [11, 10, 'node.exe']]
    // The host's pid since handed to another process.
    await host('s', HOST, HOST_AT - 60_000)
    expect(await look(rows, [11])).toEqual({})
    // A child older than its parent belonged to an earlier holder of that pid.
    await host('s', HOST, HOST_AT)
    expect(await look([[10, HOST, 'bash.exe'], [11, 10, 'node.exe', LAUNCHED - 60_000]], [11])).toEqual({ web: false })
  })

  it('goes by when the output file was made on disk', async () => {
    const output = join(dir, 'web.output')
    await writeFile(output, '')
    const made = Date.now()
    const rows: Row[] = [[10, HOST, 'bash.exe', made + 5], [11, 10, 'node.exe', made + 40]]
    const commands = new Map([['s', [output, join(dir, 'never.output')]]])
    expect(await runningServices(dir, commands, made + 60_000, async () => table(rows, [11]))).toEqual(new Map([[output, true]]))
  })

  it('starts no process of its own when no Claude Code is open', async () => {
    let asked = 0
    const read = async () => {
      asked++
      return table([], [])
    }
    expect(await runningServices(dir, new Map([['other', ['web']]]), NOW, read)).toEqual(new Map())
    await rm(join(dir, 'sessions'), { recursive: true })
    expect(await runningServices(dir, new Map([['s', ['web']]]), NOW, read)).toEqual(new Map())
    expect(asked).toBe(0)
  })
})

describe('parseProcessTable', () => {
  it('reads processes and listeners, and rejects an answer cut short', () => {
    const text = `P 17460 34172 ${fileTime(NOW)} 1 47 5210 claude.exe\r\nP 8 4 ${fileTime(NOW)} 0 0 31 My App.exe\r\nL 17460\r\nL 17460\r\nEND\r\n`
    expect(parseProcessTable(text)).toEqual({
      processes: [
        { pid: 17460, parent: 34172, name: 'claude.exe', createdAt: NOW, busy: true, cpuMs: 47, lifeCpuMs: 5_210 },
        { pid: 8, parent: 4, name: 'My App.exe', createdAt: NOW, busy: false, cpuMs: 0, lifeCpuMs: 31 },
      ],
      listening: new Set([17460]),
    })
    expect(parseProcessTable(text.replace('END\r\n', ''))).toBeNull()
    expect(parseProcessTable('')).toBeNull()
  })

  it('finds the parent Windows lost track of, for what Git Bash runs', () => {
    // `npm run dev` from Git Bash, as Windows and Git's `ps -l` list it: npm is a
    // shell script, and the process that started it (37316) is gone.
    const at = (ms: number) => fileTime(LAUNCHED + ms)
    const lines = [
      `P 1716 13248 ${at(0)} 0 0 0 bash.exe`,
      `P 13248 42700 ${at(-10)} 0 0 0 bash.exe`,
      `P 2500 37316 ${at(300)} 0 0 0 bash.exe`,
      `P 40560 2500 ${at(500)} 0 0 0 bash.exe`,
      `P 40524 40560 ${at(510)} 0 0 0 node.exe`,
      // Its lost parent's pid is in use again, by something newer.
      `P 40912 5555 ${at(200)} 0 0 0 timeout.exe`,
      `P 5555 4 ${at(9_000)} 0 0 0 svchost.exe`,
      'G',
      'M       PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND',
      'M      2755       1    2755       1716  ?        1049935 10:51:18 /usr/bin/bash',
      'M      2760    2755    2755       2500  ?        1049935 10:51:23 /usr/bin/bash',
      'M      2770    2760    2755      40524  ?        1049935 10:51:23 /c/Program Files/nodejs/node',
      'M S    2740    2755    2740      40912  ?        1049935 10:50:53 /usr/bin/timeout',
      // Another copy of Git numbers its own.
      'G',
      'M      2755       1    2755       7777  ?        1049935 10:51:18 /usr/bin/bash',
      'END',
    ]
    const parents = new Map(parseProcessTable(lines.join('\r\n'))!.processes.map((p) => [p.pid, p.parent]))
    expect(parents.get(2500)).toBe(1716)
    expect(parents.get(40912)).toBe(1716)
    // Where Windows knows, Windows it is.
    expect(parents.get(40524)).toBe(40560)
    expect(parents.get(1716)).toBe(13248)
  })
})

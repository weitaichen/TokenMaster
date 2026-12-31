import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { fileTimeToMs, sessionHosts } from './claude-hosts.js'

export interface ProcessInfo {
  pid: number
  /** The process that started it; see parseProcessTable. */
  parent: number
  name: string
  /** Epoch milliseconds. */
  createdAt: number
  /** Whether it did anything at all while watched (see WATCH_SECONDS). */
  busy: boolean
  /** CPU time it took while watched. */
  cpuMs: number
  /** CPU time it has taken since it started. */
  lifeCpuMs: number
}

export interface ProcessTable {
  processes: ProcessInfo[]
  /** Pids holding a port of their own choosing open (see DYNAMIC_PORTS_FROM). */
  listening: ReadonlySet<number>
}

/** Every process on this PC and which of them listen; null when that cannot be told. */
export type ReadProcessTable = () => Promise<ProcessTable | null>

/** Where Windows' temporary ports begin. A port up here was handed out rather
 *  than chosen — a test's own server, a debugger — so nobody is meant to visit it. */
const DYNAMIC_PORTS_FROM = 49_152

/** Where Chrome and Node let a debugger in: open on any job run under one. */
const DEBUGGER_PORTS = [9222, 9229]

/** How long a process must have been up to count: a script's passing test
 *  server is gone by then. */
const SETTLED_AFTER_MS = 30_000

/** How long after a command's output file its shell can have started: 17 ms at
 *  most as seen, more on a PC with its hands full. */
const STARTS_WITHIN_MS = 1_000

/** Deeper than any chain of shells goes; process parents could in theory loop. */
const MAX_DEPTH = 32

/**
 * How long processes are watched for signs of work. Over five seconds the shells
 * and `npm` waiting on a server did nothing whatever — no CPU time, not one read
 * or write — while scripts testing against a server of their own did dozens.
 */
const WATCH_SECONDS = 5

/**
 * What listens may be the work itself: a training run holds a port too. Told by
 * the share of a processor core it takes. The 22 servers up on one PC had taken
 * 3% at most since they started, all but two of them under 0.3%. A program going
 * flat out takes a whole core, though Windows can count as little as a tenth.
 * In between there is no telling.
 */
const AT_REST = 0.03
const HARD_AT_WORK = 0.1

/**
 * Which background commands are services — a dev server, a web console — rather
 * than work. Commands go in per conversation, each named by the file its output
 * goes to. Those it cannot tell are left out: their Claude Code is closed, say,
 * or a server is too busy to be sure of.
 *
 * The transcript cannot tell the two apart. Of 2,424 background commands on
 * record, 13 of the 15 that never reported back were services, but nothing in
 * how the longest-lived were written says so, while plenty that mention a server
 * are builds and tests that end. What a service does is hold a port open, with
 * nothing else going on beside it, and that shows in its processes: under the
 * Claude Code that launched it, only idle ones down to the one that listens. A
 * test run can have a server up too, but something above it is busy testing.
 *
 * Nothing in a process names the command it came from, but Claude Code makes the
 * output file and starts the shell in the same breath, so the two are matched by
 * that. The transcript's times will not do: a shell can be up 12 s before the
 * command is recorded as given, and for minutes before it is moved to the
 * background. Of several commands started together all must be services: taking
 * work for a service would call it finished while it runs.
 */
export async function runningServices(
  configDir: string,
  commands: ReadonlyMap<string, readonly string[]>,
  now = Date.now(),
  readTable: ReadProcessTable = readProcessTable,
  madeAt: (path: string) => Promise<number | null> = fileMadeAt,
): Promise<Map<string, boolean>> {
  const answers = new Map<string, boolean>()
  const hosts = await sessionHosts(configDir, new Set(commands.keys()))
  if (hosts.size === 0) return answers
  const table = await readTable()
  if (!table) throw new Error('process list unavailable')

  const byPid = new Map(table.processes.map((process) => [process.pid, process]))
  const byParent = new Map<number, ProcessInfo[]>()
  for (const process of table.processes) {
    // conhost only draws a console window's text; every shell may have one.
    if (process.name.toLowerCase() === 'conhost.exe') continue
    // Older than its parent: the parent it names is gone, its pid used again.
    if (process.createdAt < (byPid.get(process.parent)?.createdAt ?? Infinity)) continue
    byParent.set(process.parent, [...(byParent.get(process.parent) ?? []), process])
  }
  const childrenOf = (process: ProcessInfo) => byParent.get(process.pid) ?? []
  const under = (process: ProcessInfo, depth = 0): ProcessInfo[] =>
    depth > MAX_DEPTH ? [] : [process, ...childrenOf(process).flatMap((child) => under(child, depth + 1))]
  const listenerIsService = (process: ProcessInfo): boolean | null => {
    const age = now - process.createdAt
    if (age < SETTLED_AFTER_MS) return null
    // Its whole life counts as well as these few seconds: a job has its lulls.
    if (process.lifeCpuMs / age >= HARD_AT_WORK) return false
    // Hard at work only now, or through what it started: a service in use, or a job.
    const all = under(process)
    const watched = all.reduce((sum, { cpuMs }) => sum + cpuMs, 0) / (WATCH_SECONDS * 1_000)
    const life = all.reduce((sum, { lifeCpuMs }) => sum + lifeCpuMs, 0) / age
    return Math.max(watched, life) <= AT_REST ? true : null
  }
  const allServices = (processes: ProcessInfo[], depth = 0): boolean | null => {
    if (processes.length === 0 || depth > MAX_DEPTH) return false
    const each = processes.map((process) =>
      table.listening.has(process.pid) ? listenerIsService(process) : !process.busy && allServices(childrenOf(process), depth + 1),
    )
    return each.includes(false) ? false : each.includes(null) ? null : true
  }

  for (const [pid, host] of hosts) {
    // To the millisecond: the process list drops the last digit Claude Code keeps.
    if (Math.abs((byPid.get(pid)?.createdAt ?? -Infinity) - fileTimeToMs(host.procStart)) > 1) continue
    const shells = byParent.get(pid) ?? []
    for (const output of commands.get(host.sessionId) ?? []) {
      const made = await madeAt(output)
      if (made === null) continue
      // A millisecond's grace: the two clocks round differently.
      const started = shells.filter(({ createdAt }) => createdAt >= made - 1 && createdAt <= made + STARTS_WITHIN_MS)
      const answer = started.length > 0 ? allServices(started) : null
      if (answer !== null) answers.set(output, answer)
    }
  }
  return answers
}

function fileMadeAt(path: string): Promise<number | null> {
  return stat(path).then(
    (file) => file.birthtimeMs,
    () => null,
  )
}

/**
 * Reads what readProcessTable's script prints; null if it was cut short.
 *
 * Windows names the process each was started by, but one started by Git Bash
 * running another of its own programs — `npm`, `timeout`, any shell script — is
 * left naming a stand-in that exits at once. Git's own `ps` still knows the
 * parent, so it is asked where Windows' answer leads nowhere. Its numbering is
 * its own, hence WINPID, and separate for each copy of Git (`G`).
 */
export function parseProcessTable(text: string): ProcessTable | null {
  const processes: ProcessInfo[] = []
  const listening = new Set<number>()
  let git = new Map<string, { parent: string; pid: number }>()
  const gits = [git]
  for (const line of text.split(/\r?\n/)) {
    if (line === 'END') return { processes: withGitParents(processes, gits), listening }
    if (line === 'G') gits.push((git = new Map()))
    // PID, PPID, PGID, WINPID, after a letter for one that is stopped.
    const shell = /^M\s+(?:[A-Z]\s+)?(\d+)\s+(\d+)\s+\d+\s+(\d+)\s/.exec(line)
    if (shell) git.set(shell[1]!, { parent: shell[2]!, pid: Number(shell[3]) })
    const process = /^P (\d+) (\d+) (\d+) ([01]) (\d+) (\d+) (.*)$/.exec(line)
    if (process) {
      const [, pid, parent, createdAt, busy, cpuMs, lifeCpuMs, name] = process
      processes.push({
        pid: Number(pid),
        parent: Number(parent),
        name: name!,
        createdAt: fileTimeToMs(createdAt!),
        busy: busy === '1',
        cpuMs: Number(cpuMs),
        lifeCpuMs: Number(lifeCpuMs),
      })
    }
    const listener = /^L (\d+)$/.exec(line)
    if (listener) listening.add(Number(listener[1]))
  }
  return null
}

function withGitParents(
  processes: ProcessInfo[],
  gits: ReadonlyArray<ReadonlyMap<string, { parent: string; pid: number }>>,
): ProcessInfo[] {
  const createdAt = new Map(processes.map((process) => [process.pid, process.createdAt]))
  const gitParent = new Map<number, number>()
  for (const git of gits) {
    for (const { parent, pid } of git.values()) {
      const started = git.get(parent)
      if (started) gitParent.set(pid, started.pid)
    }
  }
  return processes.map((process) => {
    // Gone, or its pid since given to a newer process.
    const lost = (createdAt.get(process.parent) ?? Infinity) > process.createdAt
    return lost ? { ...process, parent: gitParent.get(process.pid) ?? process.parent } : process
  })
}

/** Windows only; elsewhere nothing is known. Takes WATCH_SECONDS and a second or two. */
const readProcessTable: ReadProcessTable = () => {
  if (process.platform !== 'win32') return Promise.resolve(null)
  const script =
    `$ErrorActionPreference = 'Stop'; ` +
    // Both only ever grow. CPU time is in units of 100 ns.
    `function Cpu($p) { $p.KernelModeTime + $p.UserModeTime }; ` +
    `function Io($p) { $p.ReadOperationCount + $p.WriteOperationCount + $p.OtherOperationCount }; ` +
    `$cpu = @{}; $io = @{}; Get-CimInstance Win32_Process | ForEach-Object { $cpu[$_.ProcessId] = Cpu $_; $io[$_.ProcessId] = Io $_ }; ` +
    `Start-Sleep -Seconds ${WATCH_SECONDS}; ` +
    `$all = Get-CimInstance Win32_Process; ` +
    `$all | ForEach-Object { if ($_.CreationDate) { ` +
    // A pid used again in the meantime can come out below zero.
    `$took = [math]::Max(0, (Cpu $_) - $cpu[$_.ProcessId]); ` +
    `'P {0} {1} {2} {3} {4:0} {5:0} {6}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToFileTimeUtc(), ` +
    `[int]($took -gt 0 -or $io[$_.ProcessId] -ne (Io $_)), ($took / 10000), ((Cpu $_) / 10000), $_.Name } }; ` +
    `Get-NetTCPConnection -State Listen | ` +
    `Where-Object { $_.LocalPort -lt ${DYNAMIC_PORTS_FROM} -and $_.LocalPort -notin ${DEBUGGER_PORTS.join(', ')} } | ` +
    `ForEach-Object { 'L {0}' -f $_.OwningProcess }; ` +
    `$all | Where-Object { $_.Name -in 'bash.exe', 'sh.exe' -and $_.ExecutablePath -like '*\\usr\\bin\\*' } | ` +
    `ForEach-Object { [IO.Path]::GetFullPath([IO.Path]::GetDirectoryName($_.ExecutablePath)) } | Sort-Object -Unique | ` +
    `ForEach-Object { 'G'; & (Join-Path $_ 'ps.exe') -l | ForEach-Object { 'M ' + $_ } }; 'END'`
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (_error, stdout) => resolve(parseProcessTable(String(stdout ?? ''))),
    )
  })
}

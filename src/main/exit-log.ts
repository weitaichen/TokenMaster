import { appendFileSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { uptime } from 'node:os'
import { join } from 'node:path'

/**
 * The pet's black box: a plain-text record of how each run ended.
 *
 * Windows keeps none of this. A forced kill leaves no trace by nature, and on a
 * PC where error reporting is switched off, neither does a crash — so "the pet
 * suddenly vanished" could not be told apart from one or the other afterwards.
 *
 * A program cannot write down its own sudden death, so it works the other way
 * round. While running, a small file says when the pet was last seen alive, and
 * a proper exit removes it. Finding that file at the next start means the last
 * run was cut short, and whether a crash report was left behind says how.
 *
 * Writes are synchronous: the ones that matter happen while the process is on
 * its way out, and one still in flight then could put the file back after it was
 * removed. They are a few hundred bytes each.
 */

/** How closely the moment of a sudden end can be known. */
const HEARTBEAT_MS = 15_000

/** Keeps the log readable, and from growing forever. */
const MAX_LINES = 1000

export interface Vitals {
  /** Memory used by the pet, all its processes together. */
  petMb: number
  /** Physical memory the PC had left. */
  freeMb: number
  /** Memory Windows could still promise to programs. Running out of this is what
   *  makes programs fall over, even with physical memory to spare. */
  allocatableMb: number
}

interface RunRecord {
  pid: number
  startedAt: number
  seenAt: number
  vitals: Vitals | null
}

export interface ExitLogOptions {
  /** Where the log goes: beside the usage data. */
  dir: string
  /** Where crash reports are written. */
  crashDir: string
  version: string
  vitals: () => Vitals
  now?: () => number
  /** When the PC was last started. */
  bootedAt?: () => number
}

export class ExitLog {
  private readonly logPath: string
  private readonly runPath: string
  private readonly now: () => number
  private run: RunRecord | null = null
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly options: ExitLogOptions) {
    this.logPath = join(options.dir, 'exit-log.txt')
    this.runPath = join(options.dir, 'running.json')
    this.now = options.now ?? Date.now
  }

  /** Reports on the last run if it was cut short, then starts recording this one. */
  start(): void {
    if (this.run) return
    this.trim()
    const last = this.readRun()
    if (last) this.write(last.seenAt, this.explain(last))

    const now = this.now()
    this.run = { pid: process.pid, startedAt: now, seenAt: now, vitals: null }
    this.write(now, [`啟動（版本 ${this.options.version}，程序編號 ${process.pid}）`])
    this.beat()
    this.timer = setInterval(() => this.beat(), HEARTBEAT_MS)
    // Never hold the process open on this alone.
    this.timer.unref?.()
  }

  /**
   * Something worth knowing that did not end the pet.
   *
   * Counts as a sign of life too: a helper process that crashes leaves a report of
   * its own, and marking the pet as alive after it keeps that report from being
   * taken for the pet's if the run is cut short later.
   */
  note(text: string): void {
    if (!this.run) return
    this.write(this.now(), [text])
    this.beat()
  }

  /** A proper exit. Only the first reason counts; the rest are its consequences. */
  end(reason: string): void {
    if (!this.run) return
    this.run = null
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.write(this.now(), [`正常結束：${reason}`])
    quietly(() => rmSync(this.runPath, { force: true }))
  }

  private beat(): void {
    const run = this.run
    if (!run) return
    run.seenAt = this.now()
    run.vitals = quietly(() => this.options.vitals()) ?? null
    quietly(() => {
      const tmp = `${this.runPath}.tmp`
      writeFileSync(tmp, JSON.stringify(run), 'utf8')
      renameSync(tmp, this.runPath)
    })
  }

  private readRun(): RunRecord | null {
    const run = quietly(() => JSON.parse(readFileSync(this.runPath, 'utf8')) as RunRecord)
    return run && Number.isFinite(run.startedAt) && Number.isFinite(run.seenAt) ? run : null
  }

  private explain(run: RunRecord): string[] {
    const lines = [
      `不正常結束：這是最後一次確認還在執行的時間，之後 ${HEARTBEAT_MS / 1000} 秒內中止（程序編號 ${run.pid}，已執行 ${duration(run.seenAt - run.startedAt)}）`,
    ]
    const bootedAt = (this.options.bootedAt ?? (() => this.now() - uptime() * 1000))()
    const report = this.crashReportSince(run.seenAt)
    if (report) lines.push('判斷：程式自己當機', `當機報告：${report}`)
    else if (bootedAt > run.seenAt) lines.push(`判斷：電腦在 ${stamp(bootedAt)} 重新開機，可能是斷電或強制重開`)
    else lines.push('判斷：沒有當機報告，電腦也沒重開，多半是被其他程式或工作管理員強制關閉')
    if (run.vitals) {
      const { petMb, freeMb, allocatableMb } = run.vitals
      lines.push(`當時記憶體：寵物使用 ${mb(petMb)}，電腦剩餘 ${mb(freeMb)}，還能分配 ${mb(allocatableMb)}`)
    }
    return lines
  }

  /** The newest report written once the run was last seen alive. */
  private crashReportSince(seenAt: number): string | null {
    const dir = join(this.options.crashDir, 'reports')
    const reports = quietly(() =>
      readdirSync(dir)
        .filter((name) => name.endsWith('.dmp'))
        .map((name) => ({ path: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
        .filter((report) => report.at >= seenAt)
        .sort((a, b) => b.at - a.at),
    )
    return reports?.[0]?.path ?? null
  }

  private trim(): void {
    quietly(() => {
      const lines = readFileSync(this.logPath, 'utf8').split('\n')
      if (lines.length > MAX_LINES) writeFileSync(this.logPath, lines.slice(-MAX_LINES / 2).join('\n'), 'utf8')
    })
  }

  private write(at: number, lines: string[]): void {
    const [first, ...rest] = lines
    const text = [`${stamp(at)}  ${first}`, ...rest.map((line) => `    ${line}`)].join('\n') + '\n'
    quietly(() => appendFileSync(this.logPath, text, 'utf8'))
  }
}

/** Keeping a record must never be what brings the pet down. */
function quietly<T>(action: () => T): T | undefined {
  try {
    return action()
  } catch {
    return undefined
  }
}

const mb = (value: number): string => `${Math.round(value).toLocaleString('en-US')} MB`

function stamp(ms: number): string {
  const d = new Date(ms)
  const two = (n: number): string => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ` +
    `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
  )
}

function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  return [days && `${days} 天`, hours && `${hours} 小時`, `${minutes % 60} 分`].filter(Boolean).join(' ')
}

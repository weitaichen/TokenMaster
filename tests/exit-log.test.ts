import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExitLog, type ExitLogOptions } from '../src/main/exit-log.js'

const START = new Date(2026, 11, 22, 11, 0, 0).getTime()
const MINUTE = 60_000

describe('ExitLog', () => {
  let dir: string

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    dir = mkdtempSync(join(tmpdir(), 'tt-exit-'))
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  const open = (options: Partial<ExitLogOptions> = {}): ExitLog => {
    const log = new ExitLog({
      dir,
      crashDir: join(dir, 'crash-reports'),
      version: '1.2.3',
      vitals: () => ({ petMb: 512.4, freeMb: 4096, allocatableMb: 12000 }),
      bootedAt: () => START - 24 * 60 * MINUTE,
      ...options,
    })
    log.start()
    return log
  }
  const text = () => readFileSync(join(dir, 'exit-log.txt'), 'utf8')
  const running = () => existsSync(join(dir, 'running.json'))
  /** What a kill does: the timer stops with the process, and nothing is written. */
  const cutShort = () => vi.clearAllTimers()
  const crashReport = (at: number, name = 'a.dmp') => {
    mkdirSync(join(dir, 'crash-reports', 'reports'), { recursive: true })
    const path = join(dir, 'crash-reports', 'reports', name)
    writeFileSync(path, 'MDMP')
    utimesSync(path, at / 1000, at / 1000)
    return path
  }

  it('records a start and a proper exit, and has nothing to report next time', () => {
    const log = open()
    expect(running()).toBe(true)
    vi.advanceTimersByTime(MINUTE)
    log.end('按了 ✕')
    expect(running()).toBe(false)
    open()
    expect(text()).toContain('2026-12-22 11:00:00  啟動（版本 1.2.3')
    expect(text()).toContain('2026-12-22 11:01:00  正常結束：按了 ✕')
    expect(text()).not.toContain('不正常結束')
  })

  it('says when a run that was cut short was last seen, and that nothing crashed', () => {
    open()
    vi.advanceTimersByTime(65 * MINUTE + 20_000)
    cutShort()
    vi.setSystemTime(START + 90 * MINUTE)
    open()
    expect(text()).toContain('2026-12-22 12:05:15  不正常結束')
    expect(text()).toContain('已執行 1 小時 5 分')
    expect(text()).toContain('沒有當機報告')
    expect(text()).toContain('寵物使用 512 MB，電腦剩餘 4,096 MB，還能分配 12,000 MB')
  })

  it('calls it a crash when a report was left behind, and points to it', () => {
    open()
    vi.advanceTimersByTime(MINUTE)
    cutShort()
    const path = crashReport(START + MINUTE + 5000)
    open()
    expect(text()).toContain('判斷：程式自己當機')
    expect(text()).toContain(path)
  })

  it('does not blame a report from before the run was last seen', () => {
    crashReport(START - MINUTE)
    open()
    vi.advanceTimersByTime(MINUTE)
    cutShort()
    open()
    expect(text()).toContain('沒有當機報告')
  })

  it('does not blame the crash of a helper process the pet outlived', () => {
    const log = open()
    vi.advanceTimersByTime(4000)
    crashReport(START + 3000)
    log.note('畫面程序中止')
    cutShort()
    open()
    expect(text()).toContain('沒有當機報告')
  })

  it('recognises that the PC itself went down', () => {
    open()
    vi.advanceTimersByTime(MINUTE)
    cutShort()
    vi.setSystemTime(START + 30 * MINUTE)
    open({ bootedAt: () => START + 20 * MINUTE })
    expect(text()).toContain('電腦在 2026-12-22 11:20:00 重新開機')
    expect(text()).not.toContain('強制關閉')
  })

  it('reports a cut-short run once', () => {
    open()
    cutShort()
    open().end('x')
    open()
    expect(text().match(/不正常結束/g)).toHaveLength(1)
  })

  it('keeps the first reason, and stays quiet after the end', () => {
    const log = open()
    log.end('第一個')
    log.end('第二個')
    log.note('之後的事')
    vi.advanceTimersByTime(MINUTE)
    expect(text()).toContain('第一個')
    expect(text()).not.toContain('第二個')
    expect(text()).not.toContain('之後的事')
    expect(running()).toBe(false)
  })

  it('notes things that went wrong along the way', () => {
    open().note('畫面程序中止')
    expect(text()).toContain('2026-12-22 11:00:00  畫面程序中止')
  })

  it('starts normally over a damaged record', () => {
    for (const damaged of ['', '{"pid":', 'null', '{}']) {
      writeFileSync(join(dir, 'running.json'), damaged)
      open().end('x')
    }
    expect(text()).not.toContain('不正常結束')
  })

  it('never throws, even with nowhere to write or no readings', () => {
    const log = open({ dir: join(dir, 'missing', 'folder') })
    expect(() => {
      log.note('x')
      vi.advanceTimersByTime(MINUTE)
      log.end('x')
    }).not.toThrow()
    expect(() =>
      open({
        vitals: () => {
          throw new Error('no readings')
        },
      }),
    ).not.toThrow()
    expect(running()).toBe(true)
  })

  it('does not grow forever', () => {
    writeFileSync(join(dir, 'exit-log.txt'), 'old\n'.repeat(5000))
    open()
    expect(text().split('\n').length).toBeLessThan(600)
    expect(text()).toContain('啟動')
  })
})

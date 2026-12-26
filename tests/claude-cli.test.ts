import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeExecutable, cliEnv, runUntil } from '../src/main/claude-cli.js'

describe('cliEnv', () => {
  it('drops the markers of a Claude Code host session so the CLI manages its own login', () => {
    // Launched from inside Claude Code (or its desktop app), these tell the CLI
    // a host owns authentication — and a CLI that defers to a host never
    // refreshes the credentials file this app reads.
    const env = cliEnv({
      PATH: 'C:/bin',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
      CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH: '1',
      CLAUDE_CONFIG_DIR: 'D:/claude-config',
      HTTPS_PROXY: 'http://proxy:8080',
    })
    expect(env).toEqual({
      PATH: 'C:/bin',
      CLAUDE_CONFIG_DIR: 'D:/claude-config',
      HTTPS_PROXY: 'http://proxy:8080',
    })
  })
})

describe('claudeExecutable', () => {
  it('prefers the native installer location when it exists', () => {
    const native = join('C:/Users/u', '.local', 'bin', 'claude.exe')
    expect(claudeExecutable('C:/Users/u', 'win32', (p) => p === native)).toBe(native)
  })

  it('looks for a plain binary off Windows', () => {
    const native = join('/home/u', '.local', 'bin', 'claude')
    expect(claudeExecutable('/home/u', 'linux', (p) => p === native)).toBe(native)
  })

  it('falls back to a PATH lookup when there is no native install', () => {
    expect(claudeExecutable('C:/Users/u', 'win32', () => false)).toBe('claude')
  })
})

describe('runUntil', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-cli-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  // Node stands in for the CLI. The real one is `claude mcp serve`: it starts
  // the token refresh at launch and, unlike `auth status`, stays alive until
  // told to stop — `auth status` exits ~0.3 s after sending the refresh,
  // usually before the answer arrives, so the login was never actually renewed.
  const forever = ['-e', 'setInterval(() => {}, 1000)']
  const exists = (path: string) =>
    readFile(path).then(
      () => true,
      () => false,
    )

  it('stops the process as soon as the work is done', async () => {
    const started = Date.now()
    let checks = 0
    const outcome = await runUntil(process.execPath, forever, {
      deadlineMs: 20_000,
      pollMs: 20,
      done: async () => ++checks >= 5,
    })
    expect(outcome).toBe('done')
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('lets the process end on its own by closing its input', async () => {
    // A clean exit releases the CLI's refresh lock; a kill mid-refresh is what
    // leaves a stale one behind and blocks the next attempt for minutes.
    const marker = join(dir, 'stdin-closed')
    const script = `process.stdin.resume(); process.stdin.on('end', () => { require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); process.exit(0) })`
    let checks = 0
    await runUntil(process.execPath, ['-e', script], { deadlineMs: 20_000, pollMs: 20, done: async () => ++checks >= 3 })
    expect(await exists(marker)).toBe(true)
  })

  it('gives up at the deadline and does not leave the process running', async () => {
    const pidFile = join(dir, 'pid')
    const script = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`
    const started = Date.now()
    const outcome = await runUntil(process.execPath, ['-e', script], { deadlineMs: 600, pollMs: 20, done: async () => false })
    expect(outcome).toBe('timeout')
    expect(Date.now() - started).toBeLessThan(6_000)
    const pid = Number(await readFile(pidFile, 'utf8'))
    await new Promise((r) => setTimeout(r, 300))
    expect(() => process.kill(pid, 0)).toThrow()
  })

  it('reports a process that ended before the work was done', async () => {
    const outcome = await runUntil(process.execPath, ['-e', 'process.exit(3)'], {
      deadlineMs: 20_000,
      pollMs: 20,
      done: async () => false,
    })
    expect(outcome).toBe('exited')
  })

  it('reports not-found when there is no such executable', async () => {
    const outcome = await runUntil(join(dir, 'no-such-claude.exe'), [], { deadlineMs: 5_000, done: async () => false })
    expect(outcome).toBe('not-found')
  })

  it('resolves rather than throws when the process cannot even be started', async () => {
    // spawn throws synchronously on some inputs; a rejection would leave the
    // fetch unanswered and the button disabled.
    await expect(runUntil('bad\0name', [], { deadlineMs: 5_000, done: async () => false })).resolves.toBe('not-found')
  })

  it('passes its environment through', async () => {
    const out = join(dir, 'seen.txt')
    const script = `require('fs').writeFileSync(process.env.TT_OUT, 'ok'); setInterval(() => {}, 1000)`
    await runUntil(process.execPath, ['-e', script], {
      deadlineMs: 20_000,
      pollMs: 20,
      env: { ...process.env, TT_OUT: out },
      done: () => exists(out),
    })
    expect(await readFile(out, 'utf8')).toBe('ok')
  })
})

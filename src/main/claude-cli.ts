import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Asks the official Claude Code CLI to bring its stored login up to date.
 *
 * The usage endpoint needs the OAuth access token Claude Code keeps in
 * `.credentials.json`, and that token lives about eight hours. Only the CLI
 * renews it. Claude Code running inside the desktop app has its login managed
 * by the app instead and never rewrites the file — so for someone who works
 * there, the token on disk is almost always stale and the fetch button failed
 * every time.
 *
 * Renewal is left to the CLI rather than done here. Refresh tokens rotate, and
 * the CLI coordinates that across its own processes with a lock; a second
 * client spending the same refresh token could leave the CLI holding a dead
 * one, which logs the user out.
 *
 * Every CLI command starts a refresh at launch when the token has expired, but
 * a short one does not wait for it: `auth status` sends the request ~0.3 s
 * before exiting, so the answer usually arrives to a process that is already
 * gone. Nothing is renewed — and the refresh lock it took is left behind,
 * which makes the next attempts give up as well for a minute or two. So the
 * CLI is started as `mcp serve`, which stays alive until its input closes: it
 * makes no API call, starts no other servers, and is stopped as soon as the
 * renewed token is on disk.
 */

export type CliOutcome = 'done' | 'exited' | 'not-found' | 'timeout'

/** Long enough for a cold start plus one token request on a slow link. */
const REFRESH_DEADLINE_MS = 20_000
/** How long a process may take to exit once its input is closed. */
const EXIT_GRACE_MS = 3_000

/**
 * The environment to launch the CLI with.
 *
 * Inside a Claude Code session these variables tell a child CLI that a host
 * owns authentication, which is precisely the mode that never refreshes the
 * file. Everything else — `PATH`, proxies, `CLAUDE_CONFIG_DIR` — is the user's
 * own configuration and passes through untouched.
 */
export function cliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => key !== 'CLAUDECODE' && !key.startsWith('CLAUDE_CODE_')),
  )
}

/**
 * Where the CLI is.
 *
 * The native installer puts it in `~/.local/bin`, which an app started from
 * Explorer may not have on its `PATH`. A bare name is the fallback; without a
 * shell, Windows resolves that only to `.exe`, so an npm `claude.cmd` shim is
 * reported as not found rather than run through `cmd.exe`.
 */
export function claudeExecutable(
  home: string,
  platform: NodeJS.Platform,
  exists: (path: string) => boolean,
): string {
  const native = join(home, '.local', 'bin', platform === 'win32' ? 'claude.exe' : 'claude')
  return exists(native) ? native : 'claude'
}

/**
 * Keeps a process running until `done` reports true, then lets it end.
 *
 * It is ended by closing its input, so it exits on its own terms — a kill
 * mid-refresh is what leaves the CLI's refresh lock behind. Only a process
 * that ignores that is killed. Output is discarded: nothing here needs it.
 *
 * `exited` means it ended before the work was done; `timeout` that the
 * deadline passed first. Neither is retried here.
 */
export function runUntil(
  executable: string,
  args: readonly string[],
  options: {
    deadlineMs: number
    done: () => Promise<boolean>
    pollMs?: number
    env?: NodeJS.ProcessEnv
  },
): Promise<CliOutcome> {
  const pollMs = options.pollMs ?? 250

  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(executable, args, {
        env: options.env ?? process.env,
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      })
    } catch {
      // Thrown rather than emitted — Windows refuses a .cmd without a shell
      // this way. Either way there is nothing that could have run.
      resolve('not-found')
      return
    }

    let exited = false
    let settled = false
    const exitedPromise = new Promise<void>((r) => child.once('exit', () => r()))
    child.once('exit', () => (exited = true))
    child.stdin?.on('error', () => undefined) // closing a pipe the child already shut

    const stop = async (): Promise<void> => {
      if (exited) return
      child.stdin?.end()
      const ended = await Promise.race([
        exitedPromise.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), EXIT_GRACE_MS)),
      ])
      if (!ended) child.kill()
    }

    const finish = (outcome: CliOutcome): void => {
      if (settled) return
      settled = true
      void stop().then(() => resolve(outcome))
    }

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      resolve(error.code === 'ENOENT' ? 'not-found' : 'exited')
    })

    const started = Date.now()
    const poll = async (): Promise<void> => {
      while (!settled) {
        if (await options.done().catch(() => false)) return finish('done')
        if (exited) return finish('exited')
        if (Date.now() - started >= options.deadlineMs) return finish('timeout')
        await new Promise((r) => setTimeout(r, pollMs))
      }
    }
    void poll()
  })
}

/**
 * Has the CLI renew the stored login, returning once it is on disk.
 *
 * `isFresh` reads the credentials file; the CLI is stopped the moment it
 * reports a renewed token.
 */
export function refreshClaudeLogin(isFresh: () => Promise<boolean>): Promise<CliOutcome> {
  const executable = claudeExecutable(homedir(), process.platform, existsSync)
  return runUntil(executable, ['mcp', 'serve'], {
    deadlineMs: REFRESH_DEADLINE_MS,
    done: isFresh,
    env: cliEnv(process.env),
  })
}

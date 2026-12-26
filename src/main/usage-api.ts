import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parseJson } from '../core/json.js'
import type { QuotaAnchor, UsageAnchor } from '../core/store.js'
import { refreshClaudeLogin, type CliOutcome } from './claude-cli.js'

/**
 * Reads the account's real quota utilisation from the endpoint Claude Code's
 * own `/usage` calls.
 *
 * Everything else in this app is an estimate reconstructed from transcripts,
 * and estimates cannot close two structural gaps: usage from claude.ai, the
 * desktop app and Cowork shares the same limit while writing nothing locally,
 * and a second device is invisible entirely. Measured on a real account, 9% of
 * a week's consumption came from a surface no transcript records. This is the
 * only way to see that.
 *
 * Deliberately never automatic. It is reached from a button the user presses,
 * because it is the one thing here that leaves the machine, and it carries an
 * account credential when it does. Nothing polls, nothing runs at startup —
 * including the CLI run that renews an expired login, which happens only as
 * part of that same press.
 */

/** Anthropic's own client identifies itself this way, and the endpoint refuses
 *  anything else with persistent 429s rather than an explanatory error. */
const FALLBACK_VERSION = '2.1.260'
const ENDPOINT = 'https://api.anthropic.com/api/oauth/usage'
const OAUTH_BETA = 'oauth-2025-04-20'

/** The endpoint tolerates a request every three minutes. A button cannot be
 *  held down, but it can be clicked repeatedly, and a 429 locks out the token
 *  rather than just the request. */
export const FETCH_COOLDOWN_MS = 180_000

export interface QuotaWindow {
  /** 0–100, as the provider reports it. Whole numbers. */
  percent: number
  /** Epoch milliseconds, or null when the window has no scheduled reset. */
  resetsAt: number | null
}

/** Where a week's usage came from, by product surface. */
export interface SurfaceShare {
  key: string
  label: string
  percent: number
}

export interface UsageSnapshot {
  session: QuotaWindow | null
  weekly: QuotaWindow | null
  /** Weekly sub-limits scoped to one model, e.g. Fable. */
  scoped: Array<QuotaWindow & { label: string }>
  /** Empty when the account reports no breakdown. */
  surfaces: SurfaceShare[]
}

export type UsageResult =
  | { ok: true; usage: UsageSnapshot }
  | { ok: false; reason: UsageFailure; detail: string }

export type UsageFailure =
  | 'no-credentials'
  | 'expired'
  | 'unauthorized'
  | 'rate-limited'
  | 'cooldown'
  | 'network'
  | 'unexpected'

interface OAuth {
  accessToken: string
  expiresAt?: number
}

/**
 * Pulls the access token Claude Code stores for itself.
 *
 * Returned rather than held, and never logged: the diagnostic file this app
 * writes on every launch would otherwise be a credential on disk in a second
 * place.
 */
async function readOAuth(claudeDir: string): Promise<OAuth | null> {
  try {
    const raw = parseJson<{ claudeAiOauth?: OAuth }>(
      await readFile(join(claudeDir, '.credentials.json'), 'utf8'),
    )
    const oauth = raw?.claudeAiOauth
    return oauth?.accessToken ? oauth : null
  } catch {
    return null
  }
}

/**
 * The Claude Code version, read from the newest transcript.
 *
 * Sent as the User-Agent because the endpoint requires that shape. Taking it
 * from the transcripts means it reports the version actually installed rather
 * than a number frozen into this source.
 */
async function claudeCodeVersion(claudeDir: string): Promise<string> {
  try {
    const projects = join(claudeDir, 'projects')
    let newest: { path: string; mtime: number } | null = null

    for (const dir of await readdir(projects, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue
      for (const file of await readdir(join(projects, dir.name), { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith('.jsonl')) continue
        const path = join(projects, dir.name, file.name)
        const mtime = (await stat(path)).mtimeMs
        if (!newest || mtime > newest.mtime) newest = { path, mtime }
      }
    }
    if (!newest) return FALLBACK_VERSION

    // Read from the end: the newest records carry the current version, and a
    // transcript can be megabytes.
    const text = await readFile(newest.path, 'utf8')
    const lines = text.split('\n')
    for (let i = lines.length - 1; i >= 0 && i > lines.length - 400; i--) {
      const line = lines[i]
      if (!line || !line.includes('"version"')) continue
      const record = parseJson<{ version?: string }>(line)
      if (record?.version) return record.version
    }
  } catch {
    // Fall through to the pinned version.
  }
  return FALLBACK_VERSION
}

function windowOf(raw: unknown): QuotaWindow | null {
  const w = raw as { utilization?: number; resets_at?: string } | null
  if (!w || typeof w.utilization !== 'number') return null
  const resets = w.resets_at ? Date.parse(w.resets_at) : Number.NaN
  return { percent: w.utilization, resetsAt: Number.isFinite(resets) ? resets : null }
}

interface LimitRow {
  kind?: string
  percent?: number
  resets_at?: string
  scope?: { model?: { display_name?: string } } | null
}

/**
 * Reads the response.
 *
 * `limits[]` is preferred over the top-level `five_hour` / `seven_day` keys: it
 * is the same data in one list, and it is where model-scoped sub-limits appear
 * at all. The top-level keys are the fallback for a response shaped the old
 * way.
 */
export function parseUsage(body: Record<string, unknown>): UsageSnapshot {
  const rows = Array.isArray(body.limits) ? (body.limits as LimitRow[]) : []
  const rowOf = (kind: string) => {
    const row = rows.find((r) => r.kind === kind)
    if (!row || typeof row.percent !== 'number') return null
    const resets = row.resets_at ? Date.parse(row.resets_at) : Number.NaN
    return { percent: row.percent, resetsAt: Number.isFinite(resets) ? resets : null }
  }

  const scoped = rows
    .filter((r) => r.kind === 'weekly_scoped' && typeof r.percent === 'number')
    .map((r) => {
      const resets = r.resets_at ? Date.parse(r.resets_at) : Number.NaN
      return {
        label: r.scope?.model?.display_name ?? 'scoped',
        percent: r.percent as number,
        resetsAt: Number.isFinite(resets) ? resets : null,
      }
    })

  const breakdown = body.seven_day_breakdown as { rows?: Array<Record<string, unknown>> } | null
  const surfaces: SurfaceShare[] = (breakdown?.rows ?? [])
    .filter((r) => typeof r.percent === 'number')
    .map((r) => ({
      key: String(r.key ?? ''),
      label: String(r.display_name ?? r.key ?? ''),
      percent: r.percent as number,
    }))

  return {
    session: rowOf('session') ?? windowOf(body.five_hour),
    weekly: rowOf('weekly_all') ?? windowOf(body.seven_day),
    scoped,
    surfaces,
  }
}

/**
 * Turns a reading into the anchors the bars are drawn from.
 *
 * The endpoint reports a session with no reset when none is running. That is
 * still information: whatever window existed has ended by the reading, so it
 * is recorded as a boundary there, and the next window is reconstructed from
 * the first message after it. A week with no reset cannot be placed in time
 * and is left out.
 */
export function anchorFrom(
  usage: Pick<UsageSnapshot, 'session' | 'weekly'>,
  fetchedAt: number,
): UsageAnchor {
  const pin = (w: QuotaWindow | null): QuotaAnchor | null =>
    w && w.resetsAt !== null ? { percent: w.percent, resetsAt: w.resetsAt, fetchedAt } : null
  const session = usage.session
  return {
    session:
      session && session.resetsAt === null
        ? { percent: session.percent, resetsAt: fetchedAt, fetchedAt }
        : pin(session),
    weekly: pin(usage.weekly),
  }
}

let lastFetchAt = 0

/** Milliseconds until another fetch is allowed; 0 when one may go now. */
export function cooldownRemaining(now: number): number {
  return Math.max(0, lastFetchAt + FETCH_COOLDOWN_MS - now)
}

export interface FetchUsageDeps {
  /**
   * Renews an expired login, returning once `isFresh` — which reads the
   * credentials file — reports the renewed token, or it gives up. Defaults to
   * running the Claude Code CLI.
   */
  refreshLogin?: (isFresh: () => Promise<boolean>) => Promise<CliOutcome>
  fetch?: typeof fetch
}

function isExpired(oauth: OAuth, now: number): boolean {
  return typeof oauth.expiresAt === 'number' && oauth.expiresAt <= now
}

/**
 * Why a renewal attempt left the login expired, phrased as what to do next.
 *
 * Each names something to type because the old advice — run anything in
 * Claude Code — is wrong for the desktop app, where running things never
 * touches the file this reads. Opening the CLI interactively is what reliably
 * renews: it stays open while it does. `claude auth status` does not — it
 * exits before its own refresh completes.
 */
const OPEN_CLAUDE = '請在終端機執行一次 claude(開啟後輸入 /exit 離開)再按一次'
const EXPIRED_DETAIL: Record<CliOutcome, string> = {
  'not-found': `登入已過期,也找不到 claude 指令可自動更新。${OPEN_CLAUDE}`,
  timeout: `登入已過期,自動更新逾時(可能是網路問題)。${OPEN_CLAUDE}`,
  // The CLI ended without renewing: the refresh token itself is likely dead.
  exited: '登入已過期且無法自動更新,請在終端機執行 claude auth login 重新登入後再按一次',
  done: `登入已過期,更新後仍無法讀到新的登入資訊。${OPEN_CLAUDE}`,
}

export async function fetchUsage(
  claudeDir: string,
  now: number,
  deps: FetchUsageDeps = {},
): Promise<UsageResult> {
  const { refreshLogin = refreshClaudeLogin, fetch: fetchImpl = fetch } = deps

  const wait = cooldownRemaining(now)
  if (wait > 0) {
    return { ok: false, reason: 'cooldown', detail: `請再等 ${Math.ceil(wait / 1000)} 秒` }
  }

  let oauth = await readOAuth(claudeDir)
  if (!oauth) {
    return {
      ok: false,
      reason: 'no-credentials',
      detail: '找不到 Claude Code 的登入資訊,請先在 Claude Code 登入',
    }
  }
  // Checked before spending a request: an expired token returns a bare 401,
  // which is far less actionable than saying the login has lapsed. The CLI is
  // given one chance to renew it, and the file — not the CLI's exit code — is
  // what says whether that worked.
  let sentAt = now
  if (isExpired(oauth, now)) {
    const renewalStarted = Date.now()
    // Judged against the real clock, not the press: renewal takes seconds.
    const isFresh = async () => {
      const current = await readOAuth(claudeDir)
      return current !== null && !isExpired(current, now + Math.max(0, Date.now() - renewalStarted))
    }
    const outcome = await refreshLogin(isFresh)
    // Renewal can take half a minute. The cooldown has to count from when the
    // request actually goes out, or the next one slips through early.
    sentAt = now + Math.max(0, Date.now() - renewalStarted)
    oauth = await readOAuth(claudeDir)
    if (!oauth || isExpired(oauth, sentAt)) {
      return { ok: false, reason: 'expired', detail: EXPIRED_DETAIL[outcome] }
    }
  }

  lastFetchAt = sentAt

  let response: Response
  try {
    response = await fetchImpl(ENDPOINT, {
      headers: {
        Authorization: `Bearer ${oauth.accessToken}`,
        'anthropic-beta': OAUTH_BETA,
        'User-Agent': `claude-code/${await claudeCodeVersion(claudeDir)}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    // The message is reported but the request is not: it embeds the URL, and
    // nothing that touched the token should reach a log.
    return { ok: false, reason: 'network', detail: `連線失敗:${(error as Error).name}` }
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, reason: 'unauthorized', detail: '憑證被拒絕,請在 Claude Code 重新登入' }
  }
  if (response.status === 429) {
    return { ok: false, reason: 'rate-limited', detail: '被限流,請稍後再試' }
  }
  if (!response.ok) {
    return { ok: false, reason: 'unexpected', detail: `HTTP ${response.status}` }
  }

  try {
    const body = (await response.json()) as Record<string, unknown>
    const usage = parseUsage(body)
    if (!usage.session && !usage.weekly) {
      return { ok: false, reason: 'unexpected', detail: '回應中沒有可用的額度資料' }
    }
    return { ok: true, usage }
  } catch {
    return { ok: false, reason: 'unexpected', detail: '回應格式無法解析' }
  }
}

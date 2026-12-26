import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import type { UsageEvent } from '../core/types.js'
import { FileWatchingSource, num, type FileSourceOptions } from './base.js'

export function geminiHome(): string {
  const override = process.env.GEMINI_CLI_HOME?.trim()
  return override && override.length > 0 ? override : join(homedir(), '.gemini')
}

/** Chats live under ~/.gemini/tmp/<project_hash>/chats/. */
export function geminiChatsRoot(home = geminiHome()): string {
  return join(home, 'tmp')
}

/**
 * Gemini CLI's per-turn usage block, which follows the Gemini API's
 * `usageMetadata` naming.
 */
interface GeminiUsage {
  promptTokenCount?: number
  candidatesTokenCount?: number
  cachedContentTokenCount?: number
  thoughtsTokenCount?: number
  toolUsePromptTokenCount?: number
  totalTokenCount?: number
}

function extractUsage(record: any): GeminiUsage | null {
  // The block has appeared at a few different depths across versions; accept
  // whichever is present rather than pinning to one layout.
  const candidates = [record?.usageMetadata, record?.tokens, record?.metadata?.usageMetadata, record?.usage]
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object') return candidate as GeminiUsage
  }
  return null
}

export interface GeminiSourceOptions extends FileSourceOptions {
  /** Overrides the auto-detected ~/.gemini. Used by tests. */
  home?: string
}

export class GeminiSource extends FileWatchingSource {
  readonly id = 'gemini' as const
  readonly displayName = 'Gemini CLI'

  private readonly home: string
  /** Per-file turn counter, used only when a record carries no usable id. */
  private readonly turnCounter = new Map<string, number>()

  constructor(options: GeminiSourceOptions = {}) {
    super(options)
    this.home = options.home ?? geminiHome()
  }

  protected override get logRoot(): string {
    return geminiChatsRoot(this.home)
  }

  protected override get configRoot(): string {
    return this.home
  }

  protected override get noDataDetail(): string {
    return 'Gemini CLI is installed but has no saved chats yet'
  }

  protected override matches(path: string): boolean {
    // Only the chats directories — the same tree also holds OpenTelemetry
    // collector logs, which are not usage records.
    return path.toLowerCase().endsWith('.jsonl') && path.includes(`${sep}chats${sep}`)
  }

  protected override resetFileState(file: string): void {
    this.turnCounter.delete(file)
  }

  protected override parseLine(line: string, file: string): UsageEvent | null {
    let record: any
    try {
      record = JSON.parse(line)
    } catch {
      return null
    }

    const usage = extractUsage(record)
    if (!usage) return null

    const cacheRead = num(usage.cachedContentTokenCount)
    // promptTokenCount covers the whole prompt including any cached portion,
    // so the cached part is subtracted out to match the other providers.
    const input = Math.max(0, num(usage.promptTokenCount) + num(usage.toolUsePromptTokenCount) - cacheRead)
    // Thinking tokens bill as output but are reported separately here, unlike
    // Claude where they are already folded into output_tokens.
    const output = num(usage.candidatesTokenCount) + num(usage.thoughtsTokenCount)

    if (input === 0 && cacheRead === 0 && output === 0) return null

    const ts = Date.parse(record?.timestamp ?? record?.createdAt ?? record?.time ?? '')
    const model = typeof record?.model === 'string' ? record.model : 'gemini'

    const turn = (this.turnCounter.get(file) ?? 0) + 1
    this.turnCounter.set(file, turn)

    const id =
      typeof record?.id === 'string' && record.id.length > 0
        ? `${record.id}`
        : `${file}:${turn}:${input}:${output}`

    return {
      id,
      provider: 'gemini',
      ts: Number.isFinite(ts) ? ts : Date.now(),
      model,
      input,
      // Gemini's implicit caching is not billed as a separate write.
      cacheWrite: 0,
      cacheRead,
      output,
    }
  }
}

/**
 * Re-parses recent Claude transcripts through the real parser and weighs them
 * both ways, so the correction is measured on the code path that ships rather
 * than on a spreadsheet approximation of it.
 *
 * Run: npx tsx scripts/verify-pricing.ts
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { weighted } from '../src/core/weights.js'
import { parseClaudeLine } from '../src/sources/claude.js'
import type { UsageEvent } from '../src/core/types.js'

const root = join(homedir(), '.claude', 'projects')
const files: string[] = []
for (const proj of readdirSync(root)) {
  const dir = join(root, proj)
  if (!statSync(dir).isDirectory()) continue
  for (const f of readdirSync(dir)) if (f.endsWith('.jsonl')) files.push(join(dir, f))
}
files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)

const cutoff = Date.now() - 14 * 24 * 3600 * 1000
const seen = new Set<string>()
const byModel = new Map<string, { n: number; old: number; fresh: number; cw: number; cw1h: number }>()

for (const file of files.slice(0, 150)) {
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"usage"')) continue
    let e: UsageEvent | null
    try { e = parseClaudeLine(line) } catch { continue }
    if (!e || e.ts < cutoff || seen.has(e.id)) continue
    seen.add(e.id)

    // "old": what the previous build computed — no model, no lifetime split.
    const old = weighted({ input: e.input, cacheWrite: e.cacheWrite, cacheRead: e.cacheRead, output: e.output })
    const fresh = weighted(e)

    const r = byModel.get(e.model) ?? { n: 0, old: 0, fresh: 0, cw: 0, cw1h: 0 }
    r.n++; r.old += old; r.fresh += fresh; r.cw += e.cacheWrite; r.cw1h += e.cacheWrite1h ?? 0
    byModel.set(e.model, r)
  }
}

const M = (n: number) => (n / 1e6).toFixed(1).padStart(7) + 'M'
const pct = (a: number, b: number) => ((a / b - 1) * 100).toFixed(0).padStart(4) + '%'
console.log('\n近 14 天,經真實 parser + weighted() 重算(去重後 ' + seen.size + ' 筆):\n')
console.log('  model                       events     舊算法     新算法    差異   parser 讀到的 1h 佔比')
let to = 0, tf = 0
for (const [m, r] of [...byModel].sort((a, b) => b[1].fresh - a[1].fresh)) {
  to += r.old; tf += r.fresh
  const share = r.cw ? ((r.cw1h / r.cw) * 100).toFixed(0) + '%' : '—'
  console.log('  ' + m.padEnd(27) + String(r.n).padStart(6) + '  ' + M(r.old) + '  ' + M(r.fresh) + '  ' + pct(r.fresh, r.old) + '   ' + share.padStart(6))
}
console.log('  ' + '合計'.padEnd(27) + String(seen.size).padStart(6) + '  ' + M(to) + '  ' + M(tf) + '  ' + pct(tf, to))

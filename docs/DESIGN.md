# TokenTrainer

A desktop pet that tracks how much of your LLM subscription you have burned
through. A pixel cultivator sits on your desktop, floats `+N` experience
whenever tokens are consumed, and shows HP (5-hour window) and MP (weekly
window) bars above its head when clicked.

Supports **Claude Code**, **Codex**, and **Gemini CLI**.

## Why

Subscription quotas — Claude's rolling 5-hour window and its weekly cap — are
invisible locally. You find out you have run out by running out. Nothing on disk
reports the real figure: the `rateLimits` field in Claude Code's session
transcripts is always `null`, and `stats-cache.json` is a snapshot that can sit
weeks behind. TokenTrainer reconstructs the windows from the raw session logs so
"how much is left" becomes something you glance at rather than discover.

## How usage is counted

Every provider is normalised into four categories, then combined into one
weighted figure. The weights track list price, because spend is the closest
local proxy for quota burn — Anthropic exposes no quota state on disk.

### Per-model prices

Prices differ by model, and not proportionally. From the official pricing page
(USD per million tokens):

| model | input | cache write 5m | cache write 1h | cache read | output |
| --- | ---: | ---: | ---: | ---: | ---: |
| Fable 5.1 | 10 | 12.50 | 20 | **0.25** | 50 |
| Opus 5 / 4.8 / 4.7 / 4.6 / 4.5 | 5 | 6.25 | 10 | 0.50 | 25 |
| Opus 4.1 / 4 (retired) | 15 | 18.75 | 30 | 1.50 | 75 |
| Sonnet 5 | 2 | 2.50 | 4 | 0.20 | 10 |
| Haiku 4.5 | 1 | 1.25 | 2 | 0.10 | 5 |

Everything is normalised so **Opus 5 input = 1.0**. That is deliberate: Opus 5
is nearly all real usage, and pinning it to the weight it always had means an
existing calibration, cultivation total and level thresholds stay valid across
the change — only what was being mis-weighted moves. Model ids match by
longest prefix (so `claude-haiku-4-5-20251001` resolves), fall back by family
name, and default to Opus 5.

### Two mistakes the first version made

Both were found by reading real transcript records, not by reasoning.

**One price vector for every model.** The first version applied Opus 4.1's
ratios (1 : 1.25 : 0.1 : 5) to everything. Those ratios happen to match Opus 5,
so an Opus-only history read correctly and the error stayed hidden. It surfaced
the moment Fable 5.1 appeared: Fable's cache reads cost 0.025× input rather than
0.1×, while everything else costs 2×. Sonnet and Haiku went the other way,
overcounted 2.5× and 5×.

**Every cache write priced as a 5-minute write.** Claude Code writes 1-hour
cache entries — every one of 20,000 recent records, across every model, had
`ephemeral_1h_input_tokens` set and `ephemeral_5m_input_tokens` at zero. A
1-hour write costs 2× input, not 1.25×: a 37.5% undercount on the whole
category. The parser now reads the split (`UsageEvent.cacheWrite1h`) and
`weighted()` prices each share at its own rate.

Measured on this machine's last 14 days, re-parsed through the shipping code
(5,194 deduplicated events):

| model | events | before | after | change |
| --- | ---: | ---: | ---: | ---: |
| claude-opus-5 | 4,793 | 331.4M | 377.0M | **+14%** |
| claude-opus-4-8 | 189 | 18.5M | 22.7M | +23% |
| claude-fable-5-1 | 134 | 11.0M | 16.7M | **+53%** |
| claude-sonnet-5 | 66 | 8.4M | 5.2M | −38% |
| claude-haiku-4-5 | 12 | 0.7M | 0.2M | −69% |
| total | 5,194 | 369.9M | 421.8M | +14% |

Opus's +14% is the 1-hour correction alone; Fable's +53% is both corrections
compounding. `scripts/verify-pricing.ts` reproduces this table.

### Effort needs no term of its own

Higher effort produces more thinking, and the API bills thinking as output.
The transcript's `output_tokens_details.thinking_tokens` is a **subset** of
`output_tokens`, not an addition to it — so it is already counted. On this
machine Fable 5.1 runs at `xhigh` with thinking at 47% of output; Opus 5 at
`max` sits around 17%. Either way the figure is in the number the bar reads.

### Migrating rows that predate the split

Rows in `events.jsonl` written before `cacheWrite1h` existed carry no split.
Left alone they would price at the 5-minute rate beside new rows at 1-hour, and
the retained window would spend a fortnight summing two different units — the
bars wrong for two weeks after the fix. For Claude the split is not in doubt
(see above) and retention is 14 days, so an unsplit **Claude** row is treated as
a 1-hour write on load. Other providers get no such assumption.

**After upgrading, recalibrate once from ⚙.** The ceilings in `state.json` were
solved against the old numerator; with Opus usage reading ~14% higher, a
ceiling solved before the change reads ~14% too full until re-solved against
the same `/usage` percentage.

### Why the bars will never exactly match the usage screen

Five reasons, in rough order of size. The first two are structural: no amount
of better arithmetic closes them.

**1. Other surfaces share the same limit.** Anthropic's help centre is explicit:
"your usage of all different Claude product surfaces (claude.ai, Claude Code,
Claude Desktop) counts towards the same usage limit." TokenTrainer reads only
`~/.claude`. A conversation in the desktop app or on the web consumes quota and
writes nothing this app can see, so the official number is legitimately higher.

**2. Other devices are invisible.** Same cause, different axis: a second machine
signed into the account spends the same weekly budget and leaves no trace here.

**3. The quota unit is unknown.** Anthropic never publishes what a limit is
measured in. The help centre says usage "is affected by ... which Claude model
you're chatting with, and the effort level you've selected", which confirms
model choice matters but gives no multipliers. Price-weighted tokens are a
proxy chosen because spend is the only locally computable quantity that tracks
model choice at all — it is not a claim about the real formula.

**4. Window phase drifts.** The 5-hour window start is reconstructed by
rounding the first local entry down to the hour, which is what every
transcript-based tool does. Measured against a real reset countdown, the grid
sat 22 minutes early. Entering the reset time in the ⚙ panel pins it.

**5. Percentages are rounded to whole numbers.** Calibrating at 2% carries up
to 25% error; at 20%, about 2.5%.

### What model and effort can be recovered

Every assistant record carries `message.model` and a top-level `effort`
(`high` / `max` / `xhigh`, absent on some models), so usage splits cleanly
along both axes. `scripts/usage-report.ts` prints the breakdown; on a real
fortnight:

| model | effort | events | weighted | share | thinking/output |
| --- | --- | ---: | ---: | ---: | ---: |
| opus-5 | max | 5,411 | 416.3M | 76.2% | 40.4% |
| fable-5-1 | xhigh | 881 | 48.1M | 8.8% | 49.0% |
| opus-5 | high | 407 | 39.4M | 7.2% | 40.4% |
| opus-4-8 | high | 189 | 22.7M | 4.1% | 70.8% |
| opus-5 | xhigh | 410 | 11.1M | 2.0% | 42.9% |

Subagent and workflow transcripts live in nested `<session>/subagents/`
directories and are counted — `walkFiles` recurses — at 5.9% of the total.

Effort needs no weight of its own: it raises thinking tokens, and the API bills
thinking inside `output_tokens` (`output_tokens_details.thinking_tokens` is a
subset, not an addition). The table shows the mechanism working — the same
model at a higher effort spends more because it thinks more, and that is
already in the number.

### An authoritative source exists, at a cost

Claude Code's own `/usage` does not compute anything locally. It calls:

```
GET https://api.anthropic.com/api/oauth/usage
  Authorization: Bearer <token from ~/.claude/.credentials.json>
  anthropic-beta: oauth-2025-04-20
  User-Agent: claude-code/<version>
```

and gets back exactly what the app shows — `five_hour.utilization`,
`seven_day.utilization`, per-model buckets, and `resets_at`. The token is
already on disk. Reading it would make every estimate above unnecessary and
every mismatch disappear.

It is implemented, as a button and nothing else — `src/main/usage-api.ts`,
reached from the ⚙ panel. The shape of that decision matters more than the
feature:

- **Nothing polls.** No timer, no startup fetch, no background refresh. The
  request happens when a person presses a button and at no other time.
- **A 180-second cooldown** is enforced anyway, because a button can be clicked
  repeatedly and a 429 locks out the token rather than just the request.
- **The token is a header and nothing else.** Never logged, never copied, never
  written — notably not into the startup diagnostic, which would otherwise put
  a credential on disk in a second place.
- **The reading drives the bars; 套用 still drives the ceilings.** A successful
  fetch anchors both bars to Claude's own percentages and reset instants at
  once, and from then on they add only what has been logged locally since. That
  is what makes them agree with `/usage`: the reading already counts claude.ai,
  the desktop app and other machines, none of which write anything here, and an
  imprecise ceiling can now only scale the part logged after it. Ceilings still
  change only on 套用, and anything typed there is the newer reading and
  replaces the fetched one.
- **After a reading's session resets, the next window starts at the first
  message — not on a grid.** A phase grid assumes windows run back to back;
  any idle gap breaks that, and since a day is not a whole number of five-hour
  windows the grid drifts an hour a day from the real thing.
- **An expired login is renewed by the CLI, never here.** The access token
  lives about eight hours and only the CLI rewrites `.credentials.json` —
  Claude Code inside the desktop app has its login managed by the app and never
  does. So on an expired token the button runs `claude auth status` once and
  re-reads the file. (Checked against a copy of the credentials behind a
  dead-end proxy: with an expired token that command contacts the OAuth host,
  with a valid one it does not; `--version` and `--help` contact nothing.)
  Refresh tokens rotate under a lock the CLI coordinates across its own
  processes, so a second client spending one could log the CLI out.
- **Failures are sentences, not exceptions.** Missing credentials, an expired
  login, 401, 429, cooldown and network errors each say what to do. Expiry is
  checked before spending a request, since a bare 401 is far less actionable
  than "your login lapsed".

The `User-Agent` requirement is worth stating plainly: the endpoint returns
persistent 429s without `claude-code/<version>`, so the request identifies
itself as Claude Code. The version is read from the newest transcript rather
than pinned, so it reports what is actually installed. This is a user querying
their own account through their own credential, but it is an undocumented
endpoint and that is a fact the README states rather than buries.

`parseUsage` is exported and tested against a real captured response, including
the keys this app ignores and the ones that came back null — a change in the
response shape fails a test rather than a panel.

### Two caveats on any calibrated ceiling

- **Temporary boosts are invisible.** A measured Max (20x) account had its
  weekly limits "temporarily boosted 50% through September 13". A ceiling
  solved during a boost is 50% too generous the day it lapses, with nothing on
  disk to say so.
- **Rounding dominates early in a window.** The usage screen reports whole
  percents, so calibrating at 2% carries up to 25% error while calibrating at
  20% carries about 2.5%. Calibrate once the window is well under way.

### Why cache reads still dominate

On this machine cache reads are 93–97% of raw tokens depending on model.
Weighting compresses that but does not dethrone it — they outnumber output by
hundreds to one while being only 50× cheaper (200× on Fable 5.1). The
practical reading: **long conversations drain the quota, not verbose replies.**
A bar falling fast means the session should be split, not that the model is
being chatty.

The golden test in `tests/weights.test.ts` still asserts the first version's
arithmetic — 1,266,052,452 weighted for the reference history, with shares of
0.38 / 26.55 / 60.14 / 12.93% — for input that carries no model and no split.
That is the compatibility anchor: it proves the change moved nothing for the
case that dominated before it.

Switch to raw or cache-read-excluded weighting via `weightMode` in settings.

## Where the data comes from

| Provider | Path | Shape |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/**/*.jsonl` | `type:"assistant"` records; **absolute** per-request counts |
| Codex | `$CODEX_HOME/sessions/**/rollout-*.jsonl` | `token_count` events; **cumulative**, differenced per turn |
| Gemini CLI | `~/.gemini/tmp/<hash>/chats/*.jsonl` | `usageMetadata` per turn |

Switch between them from the **tray menu**. All three are always listed, whether
or not they are installed — the panel then says which state a provider is in
(`未安裝` / `尚無資料`) rather than showing a confident 0%. A provider only
starts producing numbers once its CLI has actually run and written a session.

Two details that are easy to get wrong:

- **Dedup is mandatory.** Resume and fork replay earlier turns into new
  transcript files. On the development machine that duplicated **59.8%** of
  weighted volume — without dedup on `requestId + message.id`, every figure
  would be roughly 2.4× too high.
- **Sidechain records count.** Subagent turns bill against the same quota.

## Bar calibration

**Codex needs none.** It writes a `rate_limits` block alongside every usage
record — the real used-percentage, window length, and exact reset instant — so
its bars come straight from the source and are labelled `官方回報`. Codex Pro
publishes only a weekly bucket and no session limit, so only the Weekly bar is
shown; inventing an estimated session bar there would imply a limit that does
not exist.

That quota only ever appears *inside* records, so it is learned by parsing. On
a restart the read offsets sit at end-of-file and nothing is parsed until Codex
writes again — which would leave the panel with no quota and fall back to
estimated bars. The reader therefore re-scans the three newest rollouts when
watching begins, purely to recover the last reported figure.

**Claude publishes nothing equivalent.** The `rateLimits` field in its session
transcripts is always null, and `/usage` shows the real figures on screen but
saves them nowhere. The ceilings are therefore built in — 175.5M weighted for
the 5-hour window, 409.7M for the week, both solved from `/usage` on a real
subscription — so a fresh install reads correctly without being told anything.

An earlier version inferred them instead, from the heaviest window you had
actually sustained plus 10% headroom. That fails in the one direction that
matters: a user whose peak sits below their real quota gets a ceiling below
their real quota, and the bar reads far fuller than the truth. In practice it
produced 228M against a real 409.7M, showing 78% where Claude reported 52%. The
observed peak now only ever *raises* the ceiling, never lowers it, so someone on
a larger plan is not pinned at 100%.

**To match your own account, click ⚙ on the panel** and enter what `/usage`
reports:

| Field | Taken from |
| --- | --- |
| Session 重置時間 | "Resets 3:00 PM" |
| Session 已使用 | "Current session — 24% used" |
| Weekly 重置日 / 重置時間 | "Resets Thursday 11:00" |
| Weekly 已使用 | "Weekly limits, All models — 43% used" |

Applying solves for the ceilings that reproduce those percentages, locks both
windows to the reset instants given, and writes `state.json` immediately. Every
field is independent — correcting a reset day without knowing the percentage is
a normal thing to want — and anything left blank is left alone.

The reset times matter as much as the percentages. Without them the 5-hour
window start is reconstructed from message timestamps rounded to the hour (up to
an hour out), and the weekly reset day is a pure guess — Anthropic's is
per-account and appears nowhere on disk. One reported reset instant pins both
exactly.

### Bar colours

Both bars share one severity scale, so the colour reads as "how much is left"
rather than "which bar is this":

| Used | Colour |
| --- | --- |
| 0–50% | green |
| 51–75% | yellow |
| above 75% | red |

Thresholds are on the upper bound, so the bands are continuous — 50% is still
green, 75% is still yellow, and there is no gap at either boundary. The
percentage number carries the same colour, so the reading survives a glance that
never reaches the bar.

Beating a calibrated ceiling stripes the bar rather than pinning it at 100%,
since that means a personal record, not a lockout.

### Two safeguards worth knowing about

**Peaks come only from windows that have closed.** Learning the ceiling from the
window still in progress is self-defeating: raising the peak to match current
usage makes the ratio `peak / (peak × headroom)` — a constant 91%, on both bars
at once, whatever was actually consumed. Excluding the live window lets the
ratio pass 1 and show the striped "new record" state instead, which is the
honest reading.

**A ceiling is stored with the window it was solved against.** The ceilings live
in `state.json` and the window definitions in `settings.json`, so editing or
resetting one without the other would leave the bars confidently reporting
nonsense. Each calibration records a signature of the windows it describes; if
they no longer match, the override is ignored in favour of the estimates and the
panel says `校準與目前視窗設定不符，已改用估算值` rather than quietly showing a
wrong number.

## Running it

```bash
npm install
```

If `node_modules/electron/dist` is missing afterwards, the binary download was
skipped — run it manually:

```bash
node node_modules/electron/install.js
```

Then:

```bash
npm run dev
```

Build a Windows installer:

```bash
npm run dist
```

## Giving it to another Windows user

`npm run dist` produces **two** single-file executables in `release\`. Both are
fully self-contained — Electron, the sprites, everything. The target machine
needs no Node, no npm, and no repository checkout. Send whichever suits.

| File | Size | Behaviour |
| --- | ---: | --- |
| `TokenTrainer Setup 0.1.0.exe` | 95 MB | Installs per-user to `%LOCALAPPDATA%\Programs\TokenTrainer`, no admin prompt, adds Start-menu and desktop shortcuts, and can be uninstalled from Windows Settings. |
| `TokenTrainer-0.1.0-portable.exe` | 95 MB | Runs with no install at all. Unpacks itself into `%TEMP%` and launches from there — first start takes ~15 s, later ones are quicker. Nothing to uninstall; just delete the file. |

Pick the installer for a machine someone will keep using, and the portable for a
quick try or a locked-down machine.

**Both keep their data in the folder holding the exe**, not under `%APPDATA%`.
For the portable build that means one exe plus `state.json`, `settings.json` and
`events.jsonl` beside it — copy the folder anywhere and the cultivation total
and calibration come with it. Put it somewhere permanent: a build output
directory like `release\` gets overwritten.

This is deliberate rather than conventional. `%APPDATA%` is resolved through a
per-process view that Windows redirects depending on how a program was launched,
so two runs of the same exe can read genuinely different files while both
reporting the same path — which is how a calibrated install came up showing
defaults, with its real ceilings sitting in a copy the running process could not
see. Beside the executable there is no such indirection. If that folder turns
out to be read-only (Program Files, a locked USB stick), it falls back to
`%APPDATA%\TokenTrainer` and says so in the startup log.

Only one copy runs at a time. Launching a second — including launching the
portable while the installed one is already running — makes the *existing* pet
open its panel and react, then the new copy exits. Without that the launch looks
like it did nothing, and you end up reading the older instance while believing
it is the one you just started.

### Two things to warn recipients about

**Windows SmartScreen will object.** The executables are unsigned — there is no
code-signing certificate — so the first launch shows "Windows protected your
PC". They have to click *More info → Run anyway*. Buying an OV/EV certificate
and setting `win.certificateFile` in `package.json` is the only real fix.

**It shows nothing until a CLI has run.** The app reads local transcripts, so on
a machine where Claude Code, Codex, and Gemini CLI have never been used, all
three providers report `未安裝` and the bars stay empty. That is correct
behaviour, not a fault.

### Send the exe alone, not your data files

Copy `TokenTrainer-0.1.0-portable.exe` on its own. `state.json` carries file
offsets pointing at transcripts that do not exist on the other machine, a
lifetime total that is your cultivation rather than theirs, and a calibration
solved against your account's quota — carrying it across produces confident,
wrong numbers. On a bare exe the recipient starts at 練氣 LV1 with zero
experience, the built-in ceilings, and a Monday 00:00 weekly reset, then
corrects the last of those from their own `/usage`.

## Configuration

`settings.json`, beside the executable:

| Key | Meaning |
| --- | --- |
| `activeProvider` | `claude` \| `codex` \| `gemini` |
| `character` | Folder name under `assets/characters/` |
| `weightMode` | `price` (default) \| `raw` \| `no-cache-read` |
| `weeklyMode` | `rolling` (trailing 7 days) \| `anchored` |
| `weeklyAnchorDay` / `weeklyAnchorHour` | Reset point when anchored (0 = Sunday) |
| `scale` | Sprite magnification, default 6 (16px → 96px) |
| `showBarsAlways` | Keep the panel open instead of click-to-toggle |
| `scanIntervalSeconds` | How often to sweep for sessions that started or ended, default 5, clamped to 1–300 |
| `petMode` | `character` (sprite packs) \| `tamagotchi` (built-in, evolves with rank) |

Anthropic resets the weekly cap on a fixed per-account day that is not
discoverable locally, so the default is `anchored` at Monday 00:00 — a starting
guess, corrected from the ⚙ panel rather than by editing this file.

Usage data lives beside it in `events.jsonl` (a rolling 14 days) and
`state.json` (offsets, calibration, lifetime totals). Deleting them is safe —
the next launch rescans.

### How the last run ended

`exit-log.txt`, in the same folder, records every start and exit. Windows does not
do this reliably: a forced kill leaves no trace, and on a PC with error reporting
switched off a crash leaves none either, so the two looked identical afterwards.

A process cannot log its own sudden death, so `running.json` is rewritten every
15 s with the time and memory readings, and removed on a proper exit. If it is
still there at the next start, that run was cut short, and what happened is
inferred in this order:

| Evidence | Verdict |
| --- | --- |
| a report in `crash-reports\` newer than the last sign of life | the pet crashed |
| the PC booted after the last sign of life | power loss or a forced restart |
| neither | ended from outside, most likely a kill |

The last one is an inference, not a sighting — nothing records who did it. Crash
reports are written by Electron's `crashReporter` with uploading off. They hold
process memory, so treat them as private.

## Interaction

- **⚙** (top-right of the panel) opens the calibration form: reset times and
  used-percentages for both windows. Applying rewrites `state.json` at once.
- **外觀 → 電子雞** on the right-click menu swaps the sprite packs for a pet that
  evolves: an egg until 1M weighted tokens, then a distinct form at every realm
  (練氣 → 築基 → 結丹 → 元嬰 → 化神). It plays its cultivating animation at the
  moment it changes, so an evolution is something you see rather than something
  you notice later. Its artwork is drawn in `src/renderer/tamagotchi.ts` rather
  than loaded from a pack — original to this project, no licence to honour.
- **Left-click** the character to open the panel; click again to close.
- **Right-click** the character for the menu: switch provider (Claude / Codex /
  Gemini), switch character image (grouped 男/女), pin the panel open, quit.
- **Drag** it to move. The panel closes while dragging and stays closed until
  the next click — carrying a large opaque rectangle across the desktop looks
  like a bug. The position persists.
- **Click the name** in the panel to rename the character. Renames are stored
  per character, so switching away and back keeps them.
- **× at the top-left** of the panel quits the app.
- The **tray icon** carries the same menu as the right-click. Both exist because
  neither is reliable alone: Windows hides tray icons behind an overflow
  chevron, and the pet can be dragged into a corner.
- Everything outside the character is click-through, so it never blocks what is
  underneath.

The window is normally unfocusable so it never steals focus from the editor you
are working in. It borrows focus only while you type a new name or while the
right-click menu is open, then hands it straight back.

### Running conversations

The panel lists every conversation seen consuming tokens, across all providers,
each with how long it has been going:

- **Green pulsing dot** — still working. The right-hand column shows the project
  and the elapsed time of the **current run**.
- **Red outline** — finished. Marked `完成` when the turn ended cleanly, or
  `停止` when it simply went quiet. Finished work is *kept*, not removed, so a
  session ending while you were looking elsewhere still registers. **Click a red
  row to clear it.** If it starts producing tokens again it comes back by itself.

Status comes from the provider's own turn marker, not from a timeout. Claude
Code records why each turn ended — `tool_use` means more work is coming,
`end_turn` means it is done and waiting for you — so a finished session turns red
immediately instead of staying green until an idle timer expires. The 2-minute
idle threshold is only a fallback for sessions that stopped without a clean
ending: a crash, a kill, or a record type carrying no marker.

"Elapsed" means the current run, not the age of the conversation. Resuming a
two-week-old session shows minutes, not a fortnight — the timer resets whenever
a session goes quiet for longer than the same 2-minute threshold that turns the
dot red, so the number and the colour can never disagree.

That figure survives a restart: the transcript is scanned once per session in
the background to recover both the real run start and the conversation title.
Neither is visible to live tailing, since titles sit behind the saved read
offset and a run already underway would otherwise appear to have begun at
launch.

Only conversations seen *live* are listed. The historical backfill reads months
of transcripts, and surfacing those would bury the list under work that finished
long before the app started — so a fresh launch shows an empty list until
something actually runs.

### How quickly a session appears

| Stage | Interval |
| --- | --- |
| File-change event → parsed | 200 ms (burst debounce) |
| Reconcile sweep, for dropped Windows FS events | 5 s — set `scanIntervalSeconds` |
| Panel refresh | 1 s |

The sweep is a safety net, not the main path: normally a file-change event
delivers within ~200 ms, and the sweep only matters when Windows drops a
notification or the app was closed while a transcript grew. Setting it to 10
halves the stat load; setting it to 1 makes a missed event invisible at the cost
of stat-ing every transcript each second.

The polling was never the bottleneck. A session is detected from its **submitted
prompt**, not from its first token record — because the usage record is only
written once the model has finished responding. Measured across real
transcripts, that is a median of **7 seconds** later and up to **130 seconds**
on a heavy first turn. Keying off the prompt closes that gap, and tool-result
records keep the dot lit through long tool sequences that produce no usage of
their own.

Prompt and tool-result records never contribute to the token maths — they move
the running indicator only.

## Cultivation ranks

One level per **30M weighted tokens**, ten levels per realm, advancing
練氣 → 築基 → 結丹 → 元嬰 → 化神. 化神 LV10 (1.5B) is the cap.

Every provider feeds the same total — training under Codex or Gemini advances
the same rank as Claude — because there is one pet. The per-provider figures
stay separate only for the bars, which measure separate quotas.

A fresh install starts at **練氣 LV1 with zero experience**. The months of
history already on disk are read to calibrate the bars, but they earn no rank:
that was training done before the pet existed. The total then survives retention
pruning, so the rank only ever climbs.

## Verification status

Be aware of what is and is not proven:

- **Claude reader — verified against real data.** Parsed 34,479 records from 531
  transcripts and cross-checked against an independent Python implementation:
  identical to the record (`parsed 34,479 / deduped 14,600 / output 16,996,910`).
  Live `+N` and bar movement confirmed on screen.
- **Codex reader — verified against real data.** A live Codex session was parsed
  end to end: 24 turns, 1.23M cache-read tokens, and its self-reported quota
  (4% used, 7-day window, `pro` plan) read correctly.
- **Gemini reader — still unverified.** Gemini CLI is not installed on the
  development machine. It is written against the documented record shape and
  covered by unit tests using that shape, but no real session has been through
  it. Treat the first real numbers with suspicion.

### A failure mode worth knowing about

File-system events alone are not enough on Windows. `fs.watch` coalesces and
drops notifications under rapid appends, so the last write of a burst can go
unreported — and if that CLI then goes idle, nothing ever triggers the catch-up
read. Claude hides this because it writes continuously; Codex exposed it by
finishing a review and stopping, stranding 327 KB of its rollout unread and its
tokens uncounted.

A reconcile sweep therefore runs every 5 seconds, comparing each file's size
against how far it has been read and pumping anything that grew. That also
recovers growth from while the app was closed, which events cannot report at
all.

```bash
npm test
```

The real-data checks are skipped by default since they depend on local history:

```bash
TT_REAL_DATA=1 npx vitest run tests/real-data.test.ts
```

## Assets

Character sprites are CC0 from the
[Ninja Adventure Asset Pack](https://pixel-boy.itch.io/ninja-adventure-asset-pack)
by pixel-boy. See [assets/characters/README.md](../assets/characters/README.md) for
provenance, a licensing caveat, and how to add your own character.

No 仙劍奇俠傳 artwork is used. "李逍遙" is only the default character's display
name.

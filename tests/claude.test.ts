import { mkdir, mkdtemp, rm, stat, writeFile, appendFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ClaudeSource, parseClaudeLine } from '../src/sources/claude.js'
import { SESSION_ACTIVE_WINDOW_MS, isSessionRunning, pendingBackground, sessionStatus } from '../src/shared/ipc.js'
import type { UsageEvent } from '../src/core/types.js'

/** Shaped after a real assistant record from ~/.claude/projects. */
function assistantRecord(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    parentUuid: '00000000-0000-4000-8000-000000000001',
    isSidechain: false,
    type: 'assistant',
    uuid: '00000000-0000-4000-8000-000000000002',
    requestId: 'req_01SampleRequestId',
    timestamp: '2026-08-05T03:55:21.062Z',
    sessionId: '00000000-0000-4000-8000-000000000003',
    cwd: 'D:\\work\\sample-app',
    version: '2.0.0',
    message: {
      id: 'msg_01ABCdef',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5',
      content: [],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 491,
        cache_read_input_tokens: 384406,
        output_tokens: 608,
        service_tier: 'standard',
        cache_creation: { ephemeral_1h_input_tokens: 491, ephemeral_5m_input_tokens: 0 },
      },
    },
    ...overrides,
  })
}

describe('parseClaudeLine', () => {
  it('extracts all four token categories from a real-shaped record', () => {
    const e = parseClaudeLine(assistantRecord())!
    expect(e).toMatchObject({
      provider: 'claude',
      model: 'claude-opus-5',
      input: 2,
      cacheWrite: 491,
      cacheRead: 384406,
      output: 608,
    })
    expect(e.ts).toBe(Date.parse('2026-08-05T03:55:21.062Z'))
  })

  it('keys the event on requestId + message.id', () => {
    const e = parseClaudeLine(assistantRecord())!
    expect(e.id).toBe('req_01SampleRequestId:msg_01ABCdef')
  })

  it('gives replayed records from resume/fork the same id', () => {
    // Same API call, different transcript file and record uuid.
    const a = parseClaudeLine(assistantRecord())!
    const b = parseClaudeLine(assistantRecord({ uuid: 'a-different-uuid' }))!
    expect(a.id).toBe(b.id)
  })

  it('counts sidechain (subagent) records — they bill against the same quota', () => {
    const e = parseClaudeLine(assistantRecord({ isSidechain: true }))
    expect(e).not.toBeNull()
    expect(e!.output).toBe(608)
  })

  it('ignores record types that carry no usage', () => {
    for (const type of ['user', 'attachment', 'system', 'queue-operation', 'last-prompt']) {
      expect(parseClaudeLine(JSON.stringify({ type, message: { content: 'hi' } }))).toBeNull()
    }
  })

  it('ignores assistant records without a usage block', () => {
    const line = JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5' } })
    expect(parseClaudeLine(line)).toBeNull()
  })

  it('ignores synthetic messages that never reached the API', () => {
    expect(parseClaudeLine(assistantRecord({ message: syntheticMessage() }))).toBeNull()
  })

  it('survives malformed input instead of throwing', () => {
    for (const junk of ['', '{', 'not json', '[]', 'null', '{"type":"assistant"}']) {
      expect(() => parseClaudeLine(junk)).not.toThrow()
      expect(parseClaudeLine(junk)).toBeNull()
    }
  })

  it('rejects a record with an unparseable timestamp', () => {
    expect(parseClaudeLine(assistantRecord({ timestamp: 'not-a-date' }))).toBeNull()
  })

  it('defaults missing token fields to zero', () => {
    const line = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-08-05T03:55:21.062Z',
      requestId: 'r1',
      message: { id: 'm1', model: 'claude-opus-5', usage: { output_tokens: 10 } },
    })
    expect(parseClaudeLine(line)).toMatchObject({ input: 0, cacheWrite: 0, cacheRead: 0, output: 10 })
  })
})

/** An assistant message body with a chosen stop_reason. */
function usageMessage(stopReason: string) {
  return {
    id: `msg_${stopReason}_${seq++}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5',
    content: [],
    stop_reason: stopReason,
    usage: {
      input_tokens: 2,
      cache_creation_input_tokens: 10,
      cache_read_input_tokens: 1000,
      output_tokens: 50,
    },
  }
}

let seq = 0

function syntheticMessage() {
  return {
    id: 'msg_synthetic',
    model: '<synthetic>',
    usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 },
  }
}

describe('ClaudeSource', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-claude-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  // A write the file watcher misses is picked up by the periodic re-check; keep
  // that well inside the tests' 5 s waits.
  const source = (offsets = {}) => new ClaudeSource({ configDir: dir, offsets, debounceMs: 10, reconcileIntervalMs: 200 })

  async function seedSession(project: string, name: string, lines: string[]): Promise<string> {
    const projectDir = join(dir, 'projects', project)
    await mkdir(projectDir, { recursive: true })
    const file = join(projectDir, name)
    await writeFile(file, lines.join('\n') + '\n', 'utf8')
    return file
  }

  it('reports not-installed when the config directory is empty', async () => {
    const d = await source().detect()
    expect(d.status).toBe('not-installed')
  })

  it('reports no-data when the CLI exists but logged nothing', async () => {
    await writeFile(join(dir, 'settings.json'), '{}', 'utf8')
    const d = await source().detect()
    expect(d.status).toBe('no-data')
  })

  it('reports ready once transcripts exist', async () => {
    await seedSession('proj-a', 's1.jsonl', [assistantRecord()])
    const d = await source().detect()
    expect(d.status).toBe('ready')
    expect(d.detail).toContain('1 session log')
  })

  it('backfills events across projects and records end offsets', async () => {
    await seedSession('proj-a', 's1.jsonl', [assistantRecord(), assistantRecord()])
    await seedSession('proj-b', 's2.jsonl', [assistantRecord()])

    const src = source()
    const events: UsageEvent[] = []
    for await (const e of src.backfill()) events.push(e)

    expect(events).toHaveLength(3)
    expect(Object.keys(src.getOffsets())).toHaveLength(2)
    expect(Object.values(src.getOffsets()).every((o) => o > 0)).toBe(true)
  })

  it('skips non-usage lines during backfill', async () => {
    await seedSession('proj-a', 's1.jsonl', [
      JSON.stringify({ type: 'user', message: { content: 'hello' } }),
      assistantRecord(),
      JSON.stringify({ type: 'attachment' }),
    ])

    const events: UsageEvent[] = []
    for await (const e of source().backfill()) events.push(e)
    expect(events).toHaveLength(1)
  })

  it('emits only newly appended events while watching', async () => {
    const file = await seedSession('proj-a', 's1.jsonl', [assistantRecord()])

    const src = source()
    for await (const _ of src.backfill()) {
      /* consume history */
    }

    const seen: UsageEvent[] = []
    const watcher = await src.watch((batch) => seen.push(...batch))
    try {
      await appendFile(file, assistantRecord({ requestId: 'req_new' }) + '\n', 'utf8')
      await waitFor(() => seen.length > 0, 4000)

      // The pre-existing record was already consumed by backfill.
      expect(seen).toHaveLength(1)
      expect(seen[0]!.id).toContain('req_new')
    } finally {
      await watcher.close()
    }
  })

  it('does not list historical conversations as running', async () => {
    // The backfill reads months of transcripts. Treating those as "running"
    // would bury the list under conversations finished long before launch.
    await seedSession('proj-a', 's1.jsonl', [
      JSON.stringify({ type: 'custom-title', customTitle: '很久以前的對話', sessionId: 'old-session' }),
      assistantRecord({ sessionId: 'old-session' }),
    ])

    const src = source()
    for await (const _ of src.backfill()) {
      /* consume history */
    }

    expect(src.listSessions()).toEqual([])
  })

  it('keeps the backfill out of the list even though watching starts first', async () => {
    // start() watches before backfilling so writes during the scan are not
    // missed — which means live mode is already on when backfill runs.
    const file = await seedSession('proj-a', 's1.jsonl', [
      JSON.stringify({ type: 'custom-title', customTitle: '舊對話', sessionId: 'old-session' }),
      assistantRecord({ sessionId: 'old-session' }),
    ])

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      for await (const _ of src.backfill()) {
        /* consume history */
      }
      expect(src.listSessions()).toEqual([])

      // Anything written after the scan does count.
      await appendFile(
        file,
        [
          JSON.stringify({ type: 'custom-title', customTitle: '新對話', sessionId: 'new-session' }),
          assistantRecord({ sessionId: 'new-session', requestId: 'req_live' }),
        ].join('\n') + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions().length > 0, 4000)

      const listed = src.listSessions()
      expect(listed).toHaveLength(1)
      expect(listed[0]).toMatchObject({ sessionId: 'new-session', title: '新對話', provider: 'claude' })

      // Elapsed time needs a start that is not in the future and not epoch zero.
      expect(listed[0]!.startedAt).toBeGreaterThan(0)
      expect(listed[0]!.startedAt).toBeLessThanOrEqual(listed[0]!.lastActivityTs)
    } finally {
      await watcher.close()
    }
  })

  it('marks a session running from the submitted prompt, before any tokens', async () => {
    // The usage record only lands once the model has finished responding —
    // measured at a median of 7s later, and up to two minutes on a heavy first
    // turn. Waiting for it would leave the pet blind for that whole stretch.
    const file = await seedSession('proj-a', 's1.jsonl', [])

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      const submitted = '2026-08-05T09:00:00.000Z'
      await appendFile(
        file,
        JSON.stringify({
          type: 'user',
          sessionId: 's',
          timestamp: submitted,
          cwd: 'D:\\GitSource\\TokenTrainer',
          message: { role: 'user', content: '幫我看一下這段程式' },
        }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions().length > 0, 5000)

      const session = src.listSessions()[0]!
      expect(session.sessionId).toBe('s')
      expect(session.lastActivityTs).toBe(Date.parse(submitted))
      expect(session.project).toBe('TokenTrainer')
    } finally {
      await watcher.close()
    }
  })

  it('never counts a prompt record as token usage', async () => {
    // Activity and usage are separate concerns; a prompt must move the running
    // indicator without touching the token maths.
    const file = await seedSession('proj-a', 's1.jsonl', [])

    const src = source()
    const events: UsageEvent[] = []
    const watcher = await src.watch((batch) => events.push(...batch))
    try {
      await appendFile(
        file,
        JSON.stringify({
          type: 'user',
          sessionId: 's',
          timestamp: '2026-08-05T09:00:00.000Z',
          message: { role: 'user', content: 'hi' },
        }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions().length > 0, 5000)

      expect(events).toEqual([])
    } finally {
      await watcher.close()
    }
  })

  it('does not list a session known only by its title', async () => {
    // Titles can arrive before any activity. Such a session has no
    // lastActivityTs, so it would render as already stopped — a red row for
    // something that has not run yet.
    const file = await seedSession('proj-a', 's1.jsonl', [])

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        file,
        JSON.stringify({ type: 'custom-title', customTitle: '尚未開始', sessionId: 's' }) + '\n',
        'utf8',
      )
      // Give the watcher time to have processed it.
      await new Promise((r) => setTimeout(r, 600))

      expect(src.listSessions()).toEqual([])
    } finally {
      await watcher.close()
    }
  })

  it('keeps a long tool call green past the idle window', async () => {
    // The reported fault in the other direction: an SSH session that was still
    // running showed as "stopped 2 min" because a long tool call writes nothing
    // while it executes. Silence proves nothing once the model has said it is
    // mid-turn.
    const file = await seedSession('proj-a', 's1.jsonl', [])

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      const longAgo = new Date(Date.now() - 20 * 60_000).toISOString()
      await appendFile(
        file,
        assistantRecord({
          sessionId: 's',
          requestId: 'r1',
          timestamp: longAgo,
          message: usageMessage('tool_use'),
        }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions().length > 0, 5000)

      const session = src.listSessions()[0]!
      expect(session.turnState).toBe('working')
      // Twenty minutes of silence, far past the 2-minute idle window.
      expect(Date.now() - session.lastActivityTs).toBeGreaterThan(SESSION_ACTIVE_WINDOW_MS)
      // Still counted as running, because the turn never ended.
      expect(isSessionRunning(session, Date.now())).toBe(true)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('does not let a subagent finishing close the whole conversation', async () => {
    // Sidechain turns end with `end_turn` of their own while the main thread
    // carries on; treating that as the session ending would grey out a
    // conversation that is still working.
    const file = await seedSession('proj-a', 's1.jsonl', [])

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        file,
        assistantRecord({ sessionId: 's', requestId: 'r1', message: usageMessage('tool_use') }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions().length > 0, 5000)
      expect(src.listSessions()[0]!.turnState).toBe('working')

      await appendFile(
        file,
        assistantRecord({
          sessionId: 's',
          requestId: 'r2',
          isSidechain: true,
          message: usageMessage('end_turn'),
        }) + '\n',
        'utf8',
      )
      await new Promise((r) => setTimeout(r, 600))

      expect(src.listSessions()[0]!.turnState).toBe('working')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('marks a turn finished the moment the model stops, not on a timeout', async () => {
    // The reported fault: a session that had clearly ended still showed as
    // running because it was inside the two-minute idle window.
    const file = await seedSession('proj-a', 's1.jsonl', [])

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      // Mid-turn: the model is calling tools, more work to come.
      await appendFile(
        file,
        assistantRecord({ sessionId: 's', requestId: 'r1', message: usageMessage('tool_use') }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions().length > 0, 5000)
      expect(src.listSessions()[0]!.turnState).toBe('working')

      // Turn over: waiting for the user.
      await appendFile(
        file,
        assistantRecord({ sessionId: 's', requestId: 'r2', message: usageMessage('end_turn') }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)

      // A fresh prompt puts it back to work.
      await appendFile(
        file,
        JSON.stringify({
          type: 'user',
          sessionId: 's',
          timestamp: '2026-08-05T10:00:00.000Z',
          message: { role: 'user', content: '繼續' },
        }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.turnState === 'working', 5000)
    } finally {
      await watcher.close()
    }
    // Three sequential waits plus file I/O do not fit vitest's 5s default.
  }, 25_000)

  /** A record the main thread writes when a tool call comes back. */
  function toolResultRecord(toolUseId: string, toolUseResult: unknown, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({
      type: 'user',
      isSidechain: false,
      sessionId: 's',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
      toolUseResult,
      ...extra,
    })
  }

  const notification = (toolUseId: string, taskId: string) =>
    `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n</task-notification>`

  it('waits on the user while the "start this in its own session?" card is open', async () => {
    // The reported case: the row stayed green for 18 minutes while the card
    // waited on "Do it here" or "New session".
    const file = await seedSession('proj-a', 's1.jsonl', [])
    const offered = new Date().toISOString()

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        file,
        assistantRecord({
          sessionId: 's',
          requestId: 'r_offer',
          timestamp: offered,
          message: {
            ...usageMessage('tool_use'),
            content: [{ type: 'tool_use', id: 'toolu_offer', name: 'mcp__ccd_session__start_session', input: { initiation: 'offer' } }],
          },
        }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.askingSince != null, 5000)
      expect(sessionStatus(src.listSessions()[0]!, Date.now())).toBe('asking')

      await appendFile(file, toolResultRecord('toolu_offer', undefined) + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince == null, 5000)
      expect(sessionStatus(src.listSessions()[0]!, Date.now())).toBe('working')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('waits on the user until the question itself is answered', async () => {
    // A question sent alongside another tool call: that call's result lands
    // first, while the question is still open on screen.
    const file = await seedSession('proj-a', 's1.jsonl', [])
    const asked = new Date().toISOString()

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        file,
        assistantRecord({
          sessionId: 's',
          requestId: 'r_ask',
          timestamp: asked,
          message: {
            ...usageMessage('tool_use'),
            content: [
              { type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: {} },
              { type: 'tool_use', id: 'toolu_read', name: 'Read', input: {} },
            ],
          },
        }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.askingSince != null, 5000)
      expect(src.listSessions()[0]!.askingSince).toBe(Date.parse(asked))

      await appendFile(file, toolResultRecord('toolu_read', { type: 'text' }) + '\n', 'utf8')
      await new Promise((r) => setTimeout(r, 600))
      expect(src.listSessions()[0]!.askingSince).toBe(Date.parse(asked))

      await appendFile(file, toolResultRecord('toolu_q', { answers: {} }) + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince == null, 5000)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('waits on background work after the turn ends, until it reports back', async () => {
    const file = await seedSession('proj-a', 's1.jsonl', [])

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        file,
        [
          toolResultRecord('toolu_bg', { stdout: '', stderr: '', backgroundTaskId: 'bg1' }),
          assistantRecord({ sessionId: 's', requestId: 'r_end', timestamp: new Date().toISOString(), message: usageMessage('end_turn') }),
        ].join('\n') + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)
      expect(src.listSessions()[0]!.backgroundSeenAt).toHaveLength(1)

      // Reported back while queued, before the model picks it up.
      await appendFile(
        file,
        JSON.stringify({
          type: 'queue-operation',
          operation: 'enqueue',
          timestamp: new Date().toISOString(),
          sessionId: 's',
          content: notification('toolu_bg', 'bg1'),
        }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.backgroundSeenAt?.length === 0, 5000)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('waits on an agent sent back to work after its first round reported back', async () => {
    // The agent's id was already reported done once; only the round started by
    // the message is still out.
    const file = await seedSession('proj-a', 's1.jsonl', [])
    const t = (offsetMs: number) => new Date(Date.now() - 60_000 + offsetMs).toISOString()

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        file,
        [
          toolResultRecord('toolu_launch', { status: 'async_launched', agentId: 'agent1' }, { timestamp: t(0) }),
          JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: t(10_000), sessionId: 's', content: notification('toolu_launch', 'agent1') }),
          toolResultRecord(
            'toolu_send',
            { success: true, message: 'Resuming agent agent1', resumedAgentId: 'agent1', pin: { id: 'agent1' } },
            { timestamp: t(20_000) },
          ),
          // The first round's report, queued earlier, handed to the model only now.
          JSON.stringify({
            type: 'attachment',
            timestamp: t(22_000),
            sessionId: 's',
            attachment: { type: 'queued_command', prompt: notification('toolu_launch', 'agent1'), commandMode: 'task-notification' },
          }),
          assistantRecord({ sessionId: 's', requestId: 'r_end', timestamp: t(25_000), message: usageMessage('end_turn') }),
        ].join('\n') + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)
      expect(src.listSessions()[0]!.backgroundSeenAt).toHaveLength(1)

      await appendFile(
        file,
        JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: t(40_000), sessionId: 's', content: notification('toolu_send', 'agent1') }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.backgroundSeenAt?.length === 0, 5000)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('keeps a long-running monitor counted while its events keep coming', async () => {
    // The reported case: a training run watched by a monitor. The run had gone
    // past the two-hour mark, but the monitor's latest event was minutes old.
    const file = await seedSession('proj-a', 's1.jsonl', [])
    const t = (offsetMs: number) => new Date(Date.now() - 3 * 60 * 60_000 + offsetMs).toISOString()
    const event = (ts: string) =>
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: ts,
        sessionId: 's',
        content: '<task-notification>\n<task-id>mon1</task-id>\n<summary>Monitor event: "END"</summary>\n<event>END run_a exit=0</event>\n</task-notification>',
      })

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      const lastEvent = new Date(Date.now() - 5 * 60_000).toISOString()
      await appendFile(
        file,
        [
          toolResultRecord('toolu_mon', { taskId: 'mon1', timeoutMs: 1800000, persistent: true }, { timestamp: t(0) }),
          event(t(60 * 60_000)),
          event(lastEvent),
          assistantRecord({ sessionId: 's', requestId: 'r_end', timestamp: new Date().toISOString(), message: usageMessage('end_turn') }),
        ].join('\n') + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)
      // Seen alive at its last event, not at its launch three hours ago.
      expect(src.listSessions()[0]!.backgroundSeenAt).toEqual([Date.parse(lastEvent)])

      await appendFile(
        file,
        JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), sessionId: 's', content: notification('toolu_mon', 'mon1') }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.backgroundSeenAt?.length === 0, 5000)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('keeps a long background command counted while its Claude Code is open, for a day at most', async () => {
    // A command writes nothing while it runs, so its launch is its only sign of
    // life — and a training run outlasts the two hours that allows. While the
    // conversation's own Claude Code is still open, the command is still out;
    // but a server left running would keep the row blue for days, so a day caps it.
    const file = await seedSession('proj-a', 's1.jsonl', [])
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
    // The Claude Code that launched both commands, started four days ago.
    let hosts = new Map([['s', [Date.now() - 4 * 24 * 60 * 60_000]]])
    const src = new ClaudeSource({
      configDir: dir,
      debounceMs: 10,
      reconcileIntervalMs: 200,
      hostCheckIntervalMs: 50,
      openSessions: async (ids) => new Map([...hosts].filter(([id]) => ids.has(id))),
    })
    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        file,
        [
          toolResultRecord('toolu_train', { stdout: '', stderr: '', backgroundTaskId: 'train' }, { timestamp: ago(3 * 60 * 60_000) }),
          toolResultRecord('toolu_server', { stdout: '', stderr: '', backgroundTaskId: 'server' }, { timestamp: ago(25 * 60 * 60_000) }),
          assistantRecord({ sessionId: 's', requestId: 'r_end', timestamp: new Date().toISOString(), message: usageMessage('end_turn') }),
        ].join('\n') + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)
      // The three-hour run is still out; the server launched 25 hours ago is not.
      await waitFor(() => pendingBackground(src.listSessions()[0]!, Date.now()) === 1, 5000)
      expect(sessionStatus(src.listSessions()[0]!, Date.now())).toBe('background')

      // Claude Code restarted and the conversation reopened in the new one: the
      // command died with the process that launched it and will never report.
      hosts = new Map([['s', [Date.now() - 60_000]]])
      await waitFor(() => pendingBackground(src.listSessions()[0]!, Date.now()) === 0, 5000)
      expect(sessionStatus(src.listSessions()[0]!, Date.now())).toBe('finished')

      // And closed altogether.
      hosts = new Map()
      await new Promise((r) => setTimeout(r, 200))
      expect(pendingBackground(src.listSessions()[0]!, Date.now())).toBe(0)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  describe('services left running', () => {
    const outputOf = (id: string) => `C:\\Temp\\claude\\tasks\\${id}.output`
    const command = (id: string, ts: number) => {
      const content = `Command running in background with ID: ${id}. Output is being written to: ${outputOf(id)}. You will be notified when it completes.`
      return (
        toolResultRecord(
          `toolu_${id}`,
          { stdout: '', stderr: '', backgroundTaskId: id },
          {
            timestamp: new Date(ts).toISOString(),
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content }] },
          },
        ) + '\n'
      )
    }
    const ending = (stop: string) =>
      assistantRecord({ sessionId: 's', requestId: `r_${seq++}`, timestamp: new Date().toISOString(), message: usageMessage(stop) }) + '\n'
    type Commands = ReadonlyMap<string, readonly string[]>
    const watched = (runningServices: (commands: Commands) => Promise<Map<string, boolean>>) =>
      new ClaudeSource({ configDir: dir, debounceMs: 10, reconcileIntervalMs: 200, serviceCheckIntervalMs: 20, runningServices })
    const status = (src: ClaudeSource) => sessionStatus(src.listSessions()[0]!, Date.now())

    it('are not waited on, only work that will report back', async () => {
      // The reported case (2026-12-30): the turn started three services for the
      // user and ended; they never report, and the row stayed blue.
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const service = Date.now() - 60_000
      const work = service + 5_000
      const asked: Commands[] = []
      const src = watched(async (commands) => {
        asked.push(new Map(commands))
        return new Map([[outputOf('web'), true], [outputOf('tests'), false]])
      })
      const watcher = await src.watch(() => {})
      try {
        // Mid-turn it reads as working whatever is out, so nothing is asked.
        await appendFile(file, command('web', service) + ending('tool_use'), 'utf8')
        await waitFor(() => src.listSessions()[0]?.turnState === 'working', 5000)
        await new Promise((r) => setTimeout(r, 200))
        expect(asked).toEqual([])

        await appendFile(file, ending('end_turn'), 'utf8')
        await waitFor(() => status(src) === 'finished', 5000)
        expect(asked[0]).toEqual(new Map([['s', [outputOf('web')]]]))

        // A test run beside it is still waited on, and only that.
        await appendFile(file, command('tests', work) + ending('end_turn'), 'utf8')
        await waitFor(() => status(src) === 'background', 5000)
        await new Promise((r) => setTimeout(r, 200))
        expect(pendingBackground(src.listSessions()[0]!, Date.now())).toBe(1)
        await appendFile(
          file,
          JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), sessionId: 's', content: notification('toolu_tests', 'tests') }) + '\n',
          'utf8',
        )
        await waitFor(() => status(src) === 'finished', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('stay services through a blip, a failed look and their Claude Code closing', async () => {
      // Turning blue again would also bring back a row the user had cleared.
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const launched = Date.now()
      const saying = (service: boolean) => new Map([[outputOf('web'), service]])
      const answers: Array<() => Map<string, boolean>> = []
      let otherwise = () => saying(true)
      let looks = 0
      const src = watched(async () => {
        looks++
        return (answers.shift() ?? otherwise)()
      })
      const watcher = await src.watch(() => {})
      const seen = new Set<string>()
      const sampler = setInterval(() => {
        if (seen.size > 0 || (src.listSessions()[0] && status(src) === 'finished')) seen.add(status(src))
      }, 5)
      try {
        await appendFile(file, command('web', launched) + ending('end_turn'), 'utf8')
        await waitFor(() => seen.has('finished'), 5000)

        answers.push(
          () => saying(false),
          () => saying(true),
          () => {
            throw new Error('no answer')
          },
          () => new Map(),
          () => saying(false),
        )
        await waitFor(() => answers.length === 0, 8000)
        await new Promise((r) => setTimeout(r, 200))
        expect([...seen]).toEqual(['finished'])

        // Nor does one doubt stand once nothing can be seen any more: it would
        // be asked about in a hurry for the rest of the day.
        answers.push(() => saying(false))
        otherwise = () => new Map()
        await waitFor(() => answers.length === 0, 8000)
        await new Promise((r) => setTimeout(r, 200))
        otherwise = () => saying(false)
        answers.push(() => saying(false), () => saying(true))
        await waitFor(() => answers.length === 0, 8000)
        expect([...seen]).toEqual(['finished'])

        // Twice running is no blip.
        otherwise = () => saying(false)
        await waitFor(() => status(src) === 'background', 8000)

        // And failing costs no more than answering.
        otherwise = () => {
          throw new Error('no answer')
        }
        looks = 0
        await new Promise((r) => setTimeout(r, 1_000))
        expect(looks).toBeLessThan(15)
      } finally {
        clearInterval(sampler)
        await watcher.close()
      }
    }, 30_000)
  })

  describe('a turn that ended by asking in plain words', () => {
    // No box and no question tool; only the desktop app's own summary of the
    // message says the user has something to do.
    const closing = (uuid: string) =>
      assistantRecord({ sessionId: 's', uuid, requestId: `r_${seq++}`, timestamp: new Date().toISOString(), message: usageMessage('end_turn') }) + '\n'
    const atWork = () =>
      assistantRecord({ sessionId: 's', requestId: `r_${seq++}`, timestamp: new Date().toISOString(), message: usageMessage('tool_use') }) + '\n'
    const prompt = (kind: string) =>
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        sessionId: 's',
        timestamp: new Date().toISOString(),
        origin: { kind },
        message: { role: 'user', content: 'go on' },
      }) + '\n'
    const box = (id: string, ask?: string) =>
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        sessionId: 's',
        uuid: `u_${id}`,
        timestamp: new Date().toISOString(),
        message: { ...usageMessage('tool_use'), content: [{ type: 'tool_use', id, name: 'mcp__ccd_turn__wrap_up', input: { recap: 'r', ...(ask ? { ask } : {}) } }] },
      }) +
      '\n' +
      toolResultRecord(id, 'Shown in the next-step box.') +
      '\n'
    const background = () => toolResultRecord('toolu_bg', { stdout: '', stderr: '', backgroundTaskId: 'bg1' }) + '\n'
    const stateOf = (src: ClaudeSource) => {
      const row = src.listSessions().find((s) => s.sessionId === 's')
      return row ? sessionStatus(row, Date.now()) : undefined
    }

    function watched(needsUser: Map<string, string>, over: Record<string, unknown> = {}) {
      return new ClaudeSource({
        configDir: dir,
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessionCheckIntervalMs: 20,
        sideSessions: async () => new Map(),
        deletedSessions: async () => new Set(),
        knownSessions: async () => new Set(['s']),
        needsUser: async () => needsUser,
        dismissalCheckIntervalMs: 20,
        dismissedQuestions: async () => new Set(),
        ...over,
      })
    }

    it('waits on the user, background work out or not, until they reply', async () => {
      // The reported case (solagnetTest): asked in its closing text with a command
      // still out, and the row stayed blue.
      const file = await seedSession('proj-a', 's.jsonl', [])
      const needsUser = new Map<string, string>()
      const src = watched(needsUser)
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, prompt('human') + background() + closing('msg-1'), 'utf8')
        await waitFor(() => stateOf(src) === 'background', 5000)

        needsUser.set('s', 'msg-1')
        await waitFor(() => stateOf(src) === 'asking', 5000)

        await appendFile(file, prompt('human') + atWork(), 'utf8')
        await waitFor(() => stateOf(src) === 'working', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('takes no notice of a summary of an earlier message', async () => {
      const file = await seedSession('proj-a', 's.jsonl', [])
      const src = watched(new Map([['s', 'msg-1']]))
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, prompt('human') + closing('msg-1') + prompt('task-notification') + closing('msg-2'), 'utf8')
        await waitFor(() => stateOf(src) === 'finished', 5000)
        await new Promise((r) => setTimeout(r, 300))
        expect(stateOf(src)).toBe('finished')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('goes by the box where the turn had one', async () => {
      const file = await seedSession('proj-a', 's.jsonl', [])
      const src = watched(new Map([['s', 'msg-1']]))
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, prompt('human') + box('toolu_box') + closing('msg-1'), 'utf8')
        await waitFor(() => stateOf(src) === 'finished', 5000)
        await new Promise((r) => setTimeout(r, 300))
        expect(stateOf(src)).toBe('finished')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not bring back a question the user closed, when background work wakes the model after', async () => {
      const file = await seedSession('proj-a', 's.jsonl', [])
      const dismissed = new Set<string>()
      const src = watched(new Map([['s', 'msg-2']]), { dismissedQuestions: async () => dismissed })
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, prompt('human') + box('toolu_box', 'Which one?') + closing('msg-1'), 'utf8')
        await waitFor(() => stateOf(src) === 'asking', 5000)
        dismissed.add('toolu_box')
        await waitFor(() => stateOf(src) === 'finished', 5000)

        await appendFile(file, prompt('task-notification') + closing('msg-2'), 'utf8')
        await new Promise((r) => setTimeout(r, 500))
        expect(stateOf(src)).toBe('finished')

        // The user's next message starts over.
        await appendFile(file, prompt('human') + closing('msg-2'), 'utf8')
        await waitFor(() => stateOf(src) === 'asking', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('is recovered from the transcript after a restart, and a box in that turn with it', async () => {
      for (const [seeded, expected] of [
        [prompt('human') + closing('msg-1'), 'asking'],
        [prompt('human') + box('toolu_box') + closing('msg-1'), 'finished'],
      ] as const) {
        const file = await seedSession('proj-a', 's.jsonl', seeded.trimEnd().split('\n'))
        const src = watched(new Map([['s', 'msg-1']]), { offsets: { [file]: (await stat(file)).size } })
        const watcher = await src.watch(() => {})
        try {
          const agent = assistantRecord({ sessionId: 's', isSidechain: true, requestId: `r_${seq++}`, timestamp: new Date().toISOString(), message: usageMessage('end_turn') })
          await appendFile(file, agent + '\n', 'utf8')
          await waitFor(() => stateOf(src) === expected, 5000)
          await new Promise((r) => setTimeout(r, 200))
          expect(stateOf(src)).toBe(expected)
        } finally {
          await watcher.close()
        }
      }
    }, 20_000)
  })

  describe('a run a program started', () => {
    // Started by a program, as Claude Code records it on the first prompt.
    const firstPrompt = (sessionId: string, turnOrigin: string) =>
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        sessionId,
        timestamp: new Date().toISOString(),
        promptSource: 'sdk',
        turnOrigin,
        message: { role: 'user', content: 'Run the check and report.' },
      }) + '\n'
    const ended = (sessionId: string) =>
      assistantRecord({ sessionId, requestId: `r_${seq++}`, timestamp: new Date().toISOString(), message: usageMessage('end_turn') }) + '\n'
    const listed = (src: ClaudeSource, id: string) => src.listSessions().some((s) => s.sessionId === id)

    function watched(known: () => ReadonlySet<string>) {
      return new ClaudeSource({
        configDir: dir,
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessionCheckIntervalMs: 50,
        sideSessions: async () => new Map(),
        deletedSessions: async () => new Set(),
        knownSessions: async () => known(),
      })
    }

    it('leaves out a run a program started that the desktop app does not know', async () => {
      const file = await seedSession('proj-a', 'auto.jsonl', [])
      const human = await seedSession('proj-a', 'typed.jsonl', [])
      const src = watched(() => new Set())
      const watcher = await src.watch(() => {})
      try {
        await appendFile(human, firstPrompt('typed', 'human') + ended('typed'), 'utf8')
        await appendFile(file, firstPrompt('auto', 'sdk') + ended('auto'), 'utf8')
        await waitFor(() => listed(src, 'typed'), 5000)
        await new Promise((r) => setTimeout(r, 400))
        expect(listed(src, 'auto')).toBe(false)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('lists one the desktop app knows, like a session Claude started', async () => {
      const file = await seedSession('proj-a', 'child.jsonl', [])
      const src = watched(() => new Set(['child']))
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, firstPrompt('child', 'sdk') + ended('child'), 'utf8')
        await waitFor(() => listed(src, 'child'), 5000)
        await new Promise((r) => setTimeout(r, 400))
        expect(listed(src, 'child')).toBe(true)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('leaves nothing out before it has read which conversations the app has', async () => {
      const file = await seedSession('proj-a', 'auto.jsonl', [])
      const src = new ClaudeSource({
        configDir: dir,
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessionCheckIntervalMs: 50,
        sideSessions: async () => new Map(),
        deletedSessions: async () => new Set(),
        knownSessions: () => new Promise(() => {}),
      })
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, firstPrompt('auto', 'sdk') + ended('auto'), 'utf8')
        await waitFor(() => listed(src, 'auto'), 5000)
        await new Promise((r) => setTimeout(r, 400))
        expect(listed(src, 'auto')).toBe(true)
      } finally {
        await watcher.close()
      }
    }, 20_000)
  })

  describe('waiting on the user to allow something', () => {
    const atWork = (sessionId = 's') =>
      assistantRecord({ sessionId, requestId: `r_${seq++}`, timestamp: new Date().toISOString(), message: usageMessage('tool_use') }) + '\n'
    const host = (over: Partial<{ sessionId: string; pid: number; procStart: string; since: number; waitingFor: string }> = {}) => ({
      sessionId: 's',
      pid: 7,
      procStart: '134377277784189921',
      since: Date.now(),
      waitingFor: 'permission prompt',
      ...over,
    })

    function watched(hosts: () => ReturnType<typeof host>[], alive: () => Map<number, string>) {
      return new ClaudeSource({
        configDir: dir,
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessions: async () => new Map(),
        deletedSessions: async () => new Set(),
        waitingCheckIntervalMs: 20,
        waitingHosts: async () => hosts(),
        processStartTimes: async () => alive(),
      })
    }

    it('turns yellow while Claude Code says it waits for a permission, and back once it does not', async () => {
      const file = await seedSession('proj-a', 's.jsonl', [])
      let hosts: ReturnType<typeof host>[] = []
      const src = watched(() => hosts, () => new Map([[7, '134377277784189921']]))
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, atWork(), 'utf8')
        await waitFor(() => src.listSessions()[0] !== undefined && sessionStatus(src.listSessions()[0]!, Date.now()) === 'working', 5000)

        const since = Date.now()
        hosts = [host({ since })]
        await waitFor(() => sessionStatus(src.listSessions()[0]!, Date.now()) === 'asking', 5000)
        expect(src.listSessions()[0]).toMatchObject({ askingSince: since, waitingForPermission: true })

        hosts = []
        await waitFor(() => sessionStatus(src.listSessions()[0]!, Date.now()) === 'working', 5000)
        expect(src.listSessions()[0]!.waitingForPermission).toBe(false)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('lists a conversation that was already waiting when the app started', async () => {
      // It writes nothing while it waits, so nothing else would put it on the list.
      const file = await seedSession('proj-a', 's.jsonl', [
        JSON.stringify({ type: 'custom-title', sessionId: 's', customTitle: 'Waiting' }),
        assistantRecord({ sessionId: 's', requestId: 'r_w', timestamp: new Date(Date.now() - 60_000).toISOString(), message: usageMessage('tool_use') }),
      ])
      const src = new ClaudeSource({
        configDir: dir,
        offsets: { [file]: (await stat(file)).size },
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessions: async () => new Map(),
        deletedSessions: async () => new Set(),
        waitingCheckIntervalMs: 20,
        waitingHosts: async () => [host()],
        processStartTimes: async () => new Map([[7, '134377277784189921']]),
      })
      const watcher = await src.watch(() => {})
      try {
        await waitFor(() => src.listSessions()[0]?.title === 'Waiting', 5000)
        expect(sessionStatus(src.listSessions()[0]!, Date.now())).toBe('asking')
        expect(src.listSessions()[0]!.waitingForPermission).toBe(true)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not take a waiting left behind by a process that has gone for the user being asked', async () => {
      // Killed mid-prompt, its file can stay behind saying so.
      const file = await seedSession('proj-a', 's.jsonl', [])
      const src = watched(() => [host()], () => new Map())
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, atWork(), 'utf8')
        await waitFor(() => src.listSessions()[0] !== undefined, 5000)
        await new Promise((r) => setTimeout(r, 300))
        expect(sessionStatus(src.listSessions()[0]!, Date.now())).toBe('working')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not take a pid now in use by something else for the conversation waiting', async () => {
      const file = await seedSession('proj-a', 's.jsonl', [])
      const src = watched(() => [host()], () => new Map([[7, '134399999999999999']]))
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, atWork(), 'utf8')
        await waitFor(() => src.listSessions()[0] !== undefined, 5000)
        await new Promise((r) => setTimeout(r, 300))
        expect(sessionStatus(src.listSessions()[0]!, Date.now())).toBe('working')
      } finally {
        await watcher.close()
      }
    }, 20_000)
  })

  describe('a conversation deleted', () => {
    const question = () =>
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        sessionId: 's',
        timestamp: new Date().toISOString(),
        message: { ...usageMessage('tool_use'), content: [{ type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: {} }] },
      }) + '\n'
    const atWork = () =>
      assistantRecord({ sessionId: 's', requestId: `r_${seq++}`, timestamp: new Date().toISOString(), message: usageMessage('tool_use') }) + '\n'
    const row = (src: ClaudeSource) => src.listSessions().find((s) => s.sessionId === 's')

    it('leaves the list once the app has deleted it, question and all', async () => {
      const file = await seedSession('proj-a', 's.jsonl', [])
      let deleted = new Set<string>()
      const src = new ClaudeSource({
        configDir: dir,
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessionCheckIntervalMs: 50,
        sideSessions: async () => new Map(),
        deletedSessions: async () => deleted,
      })
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, question(), 'utf8')
        await waitFor(() => row(src) !== undefined && sessionStatus(row(src)!, Date.now()) === 'asking', 5000)

        deleted = new Set(['s'])
        await waitFor(() => row(src) === undefined, 5000)

        // A last record written while it was being stopped does not bring it back.
        await appendFile(file, atWork(), 'utf8')
        await new Promise((r) => setTimeout(r, 300))
        expect(row(src)).toBeUndefined()
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('leaves the list once its transcript is removed', async () => {
      const file = await seedSession('proj-a', 's.jsonl', [])
      const src = new ClaudeSource({ configDir: dir, debounceMs: 10, reconcileIntervalMs: 200, sideSessions: async () => new Map(), deletedSessions: async () => new Set() })
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, question(), 'utf8')
        await waitFor(() => row(src) !== undefined && sessionStatus(row(src)!, Date.now()) === 'asking', 5000)
        await rm(file)
        await waitFor(() => row(src) === undefined, 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('stays listed when only a background agent\'s transcript is removed', async () => {
      const file = await seedSession('proj-a', 's.jsonl', [])
      const agentDir = join(dir, 'projects', 'proj-a', 's', 'subagents')
      await mkdir(agentDir, { recursive: true })
      const agentFile = join(agentDir, 'agent-a1.jsonl')
      await writeFile(agentFile, '', 'utf8')
      const src = new ClaudeSource({ configDir: dir, debounceMs: 10, reconcileIntervalMs: 200, sideSessions: async () => new Map(), deletedSessions: async () => new Set() })
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, question(), 'utf8')
        await waitFor(() => row(src) !== undefined, 5000)
        await rm(agentFile)
        await new Promise((r) => setTimeout(r, 400))
        expect(row(src)).toBeDefined()
      } finally {
        await watcher.close()
      }
    }, 20_000)
  })

  describe('a question closed without an answer', () => {
    const toolCall = (id: string, name: string, input: unknown) =>
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        sessionId: 's',
        timestamp: new Date().toISOString(),
        message: { ...usageMessage('tool_use'), content: [{ type: 'tool_use', id, name, input }] },
      })
    const box = (id: string, ask?: string) =>
      [
        toolCall(id, 'mcp__ccd_turn__wrap_up', { recap: 'r', ...(ask ? { ask, actions: [{}, {}] } : {}) }),
        toolResultRecord(id, 'Shown in the next-step box.'),
      ].join('\n') + '\n'
    const atWork = () =>
      assistantRecord({ sessionId: 's', requestId: `r_${seq++}`, timestamp: new Date().toISOString(), message: usageMessage('tool_use') }) + '\n'
    const ended = () =>
      assistantRecord({ sessionId: 's', requestId: `r_${seq++}`, timestamp: new Date().toISOString(), message: usageMessage('end_turn') }) + '\n'
    const stateOf = (src: ClaudeSource) => sessionStatus(src.listSessions()[0]!, Date.now())

    function watched(dismissed: Set<string>, offsets = {}) {
      return new ClaudeSource({
        configDir: dir,
        offsets,
        debounceMs: 10,
        reconcileIntervalMs: 200,
        dismissalCheckIntervalMs: 20,
        dismissedQuestions: async () => dismissed,
      })
    }

    it('turns a box question finished once its X has been pressed', async () => {
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const dismissed = new Set<string>()
      const src = watched(dismissed)
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, box('toolu_box', 'Which one?'), 'utf8')
        await waitFor(() => src.listSessions().length > 0 && stateOf(src) === 'asking', 5000)

        expect(src.listSessions()[0]!.closedByUser).toBe(false)

        dismissed.add('toolu_box')
        await waitFor(() => stateOf(src) === 'finished', 5000)
        expect(src.listSessions()[0]!.closedByUser).toBe(true)

        // Anything happening since, and it is no longer the user's doing.
        await appendFile(file, atWork(), 'utf8')
        await waitFor(() => stateOf(src) === 'working', 5000)
        expect(src.listSessions()[0]!.closedByUser).toBe(false)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('never shows as asking a question it already knows was closed when it reads it', async () => {
      // Catching up after a restart: the box comes in behind the record of its X.
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const src = new ClaudeSource({
        configDir: dir,
        debounceMs: 10,
        reconcileIntervalMs: 200,
        dismissalCheckIntervalMs: 60_000,
        dismissedQuestions: async () => new Set(['toolu_box']),
      })
      const watcher = await src.watch(() => {})
      try {
        await new Promise((r) => setTimeout(r, 100))
        await appendFile(file, box('toolu_box', 'Which one?'), 'utf8')
        await waitFor(() => src.listSessions().length > 0 && stateOf(src) === 'finished', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('leaves a box question standing when another box has been closed', async () => {
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const src = watched(new Set(['toolu_other']))
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, box('toolu_box', 'Which one?'), 'utf8')
        await waitFor(() => src.listSessions().length > 0 && stateOf(src) === 'asking', 5000)
        await new Promise((r) => setTimeout(r, 150))
        expect(stateOf(src)).toBe('asking')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('shows the next question asked after one was closed', async () => {
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const dismissed = new Set<string>()
      const src = watched(dismissed)
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, box('toolu_first', 'Which one?'), 'utf8')
        await waitFor(() => src.listSessions().length > 0 && stateOf(src) === 'asking', 5000)
        dismissed.add('toolu_first')
        await waitFor(() => stateOf(src) === 'finished', 5000)

        await appendFile(file, box('toolu_second', 'And this?'), 'utf8')
        await waitFor(() => stateOf(src) === 'asking', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('stays closed when background work wakes the model and it stops again', async () => {
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const dismissed = new Set<string>()
      const src = watched(dismissed)
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, box('toolu_box', 'Which one?'), 'utf8')
        await waitFor(() => src.listSessions().length > 0 && stateOf(src) === 'asking', 5000)
        dismissed.add('toolu_box')
        await waitFor(() => stateOf(src) === 'finished', 5000)

        await appendFile(file, atWork(), 'utf8')
        await waitFor(() => stateOf(src) === 'working', 5000)
        await appendFile(file, ended(), 'utf8')
        await waitFor(() => stateOf(src) === 'finished', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('still waits on background work out when the question is closed', async () => {
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const dismissed = new Set<string>()
      const src = watched(dismissed)
      const watcher = await src.watch(() => {})
      try {
        await appendFile(
          file,
          toolResultRecord('toolu_bg', { stdout: '', stderr: '', backgroundTaskId: 'bg1' }) + '\n' + box('toolu_box', 'Which one?'),
          'utf8',
        )
        await waitFor(() => src.listSessions().length > 0 && stateOf(src) === 'asking', 5000)
        dismissed.add('toolu_box')
        await waitFor(() => stateOf(src) === 'background', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not bring back on a restart a question closed before it', async () => {
      const seeded = (box('toolu_box', 'Which one?') + ended()).trimEnd().split('\n')
      const file = await seedSession('proj-a', 's1.jsonl', seeded)
      const src = watched(new Set(['toolu_box']), { [file]: (await stat(file)).size })
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, atWork(), 'utf8')
        await waitFor(() => src.listSessions()[0]?.title !== undefined, 5000)
        await new Promise((r) => setTimeout(r, 200))
        await appendFile(file, ended(), 'utf8')
        await waitFor(() => stateOf(src) === 'finished', 5000)
        await new Promise((r) => setTimeout(r, 150))
        expect(stateOf(src)).toBe('finished')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('leaves the question standing when the record of closes cannot be read', async () => {
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const src = new ClaudeSource({
        configDir: dir,
        debounceMs: 10,
        reconcileIntervalMs: 200,
        dismissalCheckIntervalMs: 20,
        dismissedQuestions: async () => {
          throw new Error('unreadable')
        },
      })
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, box('toolu_box', 'Which one?'), 'utf8')
        await waitFor(() => src.listSessions().length > 0 && stateOf(src) === 'asking', 5000)
        await new Promise((r) => setTimeout(r, 150))
        expect(stateOf(src)).toBe('asking')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    const interruption = (text: string) =>
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        sessionId: 's',
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: [{ type: 'text', text }] },
      }) + '\n'

    it('ends the turn when a question tool is closed', async () => {
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const src = watched(new Set())
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, toolCall('toolu_q', 'AskUserQuestion', {}) + '\n', 'utf8')
        await waitFor(() => src.listSessions().length > 0 && stateOf(src) === 'asking', 5000)

        const rejected = toolResultRecord('toolu_q', { toolDenialKind: 'user-rejected' })
        await appendFile(file, rejected + '\n' + interruption('[Request interrupted by user for tool use]'), 'utf8')
        await waitFor(() => stateOf(src) === 'finished', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('ends the turn when the user stops it', async () => {
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const src = watched(new Set())
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, atWork(), 'utf8')
        await waitFor(() => src.listSessions().length > 0 && stateOf(src) === 'working', 5000)
        await appendFile(file, interruption('[Request interrupted by user]'), 'utf8')
        await waitFor(() => stateOf(src) === 'finished', 5000)
        expect(src.listSessions()[0]!.closedByUser).toBe(true)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not take a turn ending by itself for the user closing it', async () => {
      const file = await seedSession('proj-a', 's1.jsonl', [])
      const src = watched(new Set())
      const watcher = await src.watch(() => {})
      try {
        await appendFile(file, atWork() + ended(), 'utf8')
        await waitFor(() => src.listSessions().length > 0 && stateOf(src) === 'finished', 5000)
        expect(src.listSessions()[0]!.closedByUser).toBe(false)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('finds a turn stopped by the user when scanning a transcript after a restart', async () => {
      // Heard from through a title-less record, so the scan decides where the turn stands.
      const file = await seedSession('proj-a', 's1.jsonl', [
        assistantRecord({ sessionId: 's', requestId: 'r_a', timestamp: new Date().toISOString(), message: usageMessage('tool_use') }),
        interruption('[Request interrupted by user]').trimEnd(),
      ])
      const src = watched(new Set(), { [file]: (await stat(file)).size })
      const watcher = await src.watch(() => {})
      try {
        const agent = assistantRecord({ sessionId: 's', isSidechain: true, requestId: 'r_b', timestamp: new Date().toISOString(), message: usageMessage('end_turn') })
        await appendFile(file, agent + '\n', 'utf8')
        await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)
  })

  describe('side sessions', () => {
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
    const ended = (sessionId: string, timestamp = new Date().toISOString()) =>
      assistantRecord({ sessionId, requestId: `r_${seq++}`, timestamp, message: usageMessage('end_turn') })
    const atWork = (sessionId: string, timestamp = new Date().toISOString()) =>
      assistantRecord({ sessionId, requestId: `r_${seq++}`, timestamp, message: usageMessage('tool_use') })
    const row = (src: ClaudeSource, sessionId: string) => src.listSessions().find((s) => s.sessionId === sessionId)
    const status = (src: ClaudeSource, sessionId: string) => {
      const session = row(src, sessionId)
      return session ? sessionStatus(session, Date.now()) : undefined
    }

    async function watchPair(links = new Map([['parent', ['child']]])) {
      const parent = await seedSession('proj-a', 'parent.jsonl', [])
      const child = await seedSession('proj-a', 'child.jsonl', [])
      const src = new ClaudeSource({
        configDir: dir,
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessionCheckIntervalMs: 50,
        sideSessions: async () => links,
      })
      return { parent, child, src, watcher: await src.watch(() => {}) }
    }

    it('waits on a session it started until that session ends its turn', async () => {
      const { parent, child, src, watcher } = await watchPair()
      try {
        await appendFile(parent, ended('parent') + '\n', 'utf8')
        await appendFile(child, atWork('child') + '\n', 'utf8')
        await waitFor(() => status(src, 'parent') === 'background', 5000)
        expect(status(src, 'child')).toBe('working')
        expect(pendingBackground(row(src, 'parent')!, Date.now())).toBe(1)

        await appendFile(child, ended('child') + '\n', 'utf8')
        await waitFor(() => status(src, 'parent') === 'finished', 5000)
        expect(status(src, 'child')).toBe('finished')

        // Sent back to work by the user: not back yet, again.
        await appendFile(child, atWork('child') + '\n', 'utf8')
        await waitFor(() => status(src, 'parent') === 'background', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('stays at work itself while its own turn runs', async () => {
      const { parent, child, src, watcher } = await watchPair()
      try {
        await appendFile(parent, atWork('parent') + '\n', 'utf8')
        await appendFile(child, atWork('child') + '\n', 'utf8')
        await waitFor(() => status(src, 'child') === 'working', 5000)
        await waitFor(() => (row(src, 'parent')?.backgroundSeenAt?.length ?? 0) === 1, 5000)
        expect(status(src, 'parent')).toBe('working')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('still waits while the session it started has background work of its own out', async () => {
      const { parent, child, src, watcher } = await watchPair()
      try {
        await appendFile(parent, ended('parent') + '\n', 'utf8')
        await appendFile(
          child,
          [
            toolResultRecord('toolu_bg', { stdout: '', stderr: '', backgroundTaskId: 'bg1' }, { sessionId: 'child' }),
            ended('child'),
          ].join('\n') + '\n',
          'utf8',
        )
        await waitFor(() => status(src, 'child') === 'background', 5000)
        await waitFor(() => status(src, 'parent') === 'background', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('stops waiting on a session gone quiet mid-turn', async () => {
      // Closed or crashed: its row reads stopped, and nothing will come back.
      const { parent, child, src, watcher } = await watchPair()
      try {
        await appendFile(parent, ended('parent') + '\n', 'utf8')
        await appendFile(child, atWork('child', ago(45 * 60_000)) + '\n', 'utf8')
        await waitFor(() => status(src, 'child') === 'stopped', 5000)
        await new Promise((r) => setTimeout(r, 200))
        expect(status(src, 'parent')).toBe('finished')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not wait on a session whose question to the user has ended its turn', async () => {
      // That session's own row says so, in yellow; it has reported back here.
      const { parent, child, src, watcher } = await watchPair()
      try {
        await appendFile(parent, ended('parent') + '\n', 'utf8')
        await appendFile(
          child,
          JSON.stringify({
            type: 'assistant',
            isSidechain: false,
            sessionId: 'child',
            timestamp: new Date().toISOString(),
            message: {
              ...usageMessage('tool_use'),
              content: [{ type: 'tool_use', id: 'toolu_box', name: 'mcp__ccd_turn__wrap_up', input: { recap: 'r', ask: 'Which one?' } }],
            },
          }) +
            '\n' +
            toolResultRecord('toolu_box', 'Shown in the next-step box.', { sessionId: 'child' }) +
            '\n',
          'utf8',
        )
        await waitFor(() => status(src, 'child') === 'asking', 5000)
        await new Promise((r) => setTimeout(r, 200))
        expect(status(src, 'parent')).toBe('finished')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    const toolCall = (sessionId: string, id: string, name: string, input: unknown) =>
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        sessionId,
        timestamp: new Date().toISOString(),
        message: { ...usageMessage('tool_use'), content: [{ type: 'tool_use', id, name, input }] },
      })

    it('does not wait on a session asking the user through a question tool', async () => {
      // That question holds the session's turn open, unlike the box's.
      const { parent, child, src, watcher } = await watchPair()
      try {
        await appendFile(parent, ended('parent') + '\n', 'utf8')
        await appendFile(child, toolCall('child', 'toolu_q', 'AskUserQuestion', { questions: [] }) + '\n', 'utf8')
        await waitFor(() => status(src, 'child') === 'asking', 5000)
        await new Promise((r) => setTimeout(r, 200))
        expect(status(src, 'parent')).toBe('finished')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not wait on a session asking the user, whatever else it has out', async () => {
      const { parent, child, src, watcher } = await watchPair()
      try {
        await appendFile(parent, ended('parent') + '\n', 'utf8')
        await appendFile(
          child,
          [
            toolResultRecord('toolu_bg', { stdout: '', stderr: '', backgroundTaskId: 'bg1' }, { sessionId: 'child' }),
            toolCall('child', 'toolu_box', 'mcp__ccd_turn__wrap_up', { recap: 'r', ask: 'Which one?' }),
            toolResultRecord('toolu_box', 'Shown in the next-step box.', { sessionId: 'child' }),
          ].join('\n') + '\n',
          'utf8',
        )
        await waitFor(() => status(src, 'child') === 'asking', 5000)
        await new Promise((r) => setTimeout(r, 200))
        expect(status(src, 'parent')).toBe('finished')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('waits through a session that is itself waiting on one it started', async () => {
      const links = new Map([['parent', ['child']], ['child', ['grandchild']]])
      const { parent, child, src, watcher } = await watchPair(links)
      const grandchild = await seedSession('proj-a', 'grandchild.jsonl', [])
      try {
        await appendFile(parent, ended('parent') + '\n', 'utf8')
        await appendFile(child, ended('child') + '\n', 'utf8')
        await appendFile(grandchild, atWork('grandchild') + '\n', 'utf8')
        await waitFor(() => status(src, 'child') === 'background', 5000)
        await waitFor(() => status(src, 'parent') === 'background', 5000)

        await appendFile(grandchild, ended('grandchild') + '\n', 'utf8')
        await waitFor(() => status(src, 'parent') === 'finished', 5000)
        expect(status(src, 'child')).toBe('finished')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not chase links that lead back on themselves', async () => {
      const links = new Map([['parent', ['child']], ['child', ['parent']]])
      const { parent, child, src, watcher } = await watchPair(links)
      try {
        await appendFile(parent, ended('parent') + '\n', 'utf8')
        await appendFile(child, ended('child') + '\n', 'utf8')
        await waitFor(() => status(src, 'parent') === 'finished' && status(src, 'child') === 'finished', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    describe('a question from before the app started, on a conversation listed since', () => {
      async function watchSeeded(seeded: string[]) {
        const parent = await seedSession('proj-a', 'parent.jsonl', seeded)
        const child = await seedSession('proj-b', 'child.jsonl', [])
        const src = new ClaudeSource({
          configDir: dir,
          offsets: { [parent]: (await stat(parent)).size },
          debounceMs: 10,
          reconcileIntervalMs: 200,
          sideSessionCheckIntervalMs: 50,
          sideSessions: async () => new Map([['parent', ['child']]]),
        })
        return { child, src, watcher: await src.watch(() => {}) }
      }
      const question = (name: string) => toolCall('parent', 'toolu_q', name, {})

      for (const name of ['AskUserQuestion', 'ExitPlanMode']) {
        it(`shows ${name} still waiting on the user`, async () => {
          const { child, src, watcher } = await watchSeeded([question(name)])
          try {
            await appendFile(child, atWork('child') + '\n', 'utf8')
            await waitFor(() => status(src, 'parent') === 'asking', 5000)
          } finally {
            await watcher.close()
          }
        }, 20_000)
      }

      it('leaves out one the file shows answered', async () => {
        const { child, src, watcher } = await watchSeeded([
          question('AskUserQuestion'),
          toolResultRecord('toolu_q', 'answered', { sessionId: 'parent' }),
          ended('parent'),
        ])
        try {
          await appendFile(child, atWork('child') + '\n', 'utf8')
          await waitFor(() => status(src, 'parent') === 'background', 5000)
        } finally {
          await watcher.close()
        }
      }, 20_000)

    })

    it('lists a conversation known only from a title while a session it started works', async () => {
      // Renamed since the app started: a row exists, but with no activity it is not listed.
      const parent = await seedSession('proj-a', 'parent.jsonl', [
        assistantRecord({ sessionId: 'parent', requestId: 'r_p', timestamp: ago(60 * 60_000), message: usageMessage('end_turn') }),
      ])
      const child = await seedSession('proj-b', 'child.jsonl', [])
      const src = new ClaudeSource({
        configDir: dir,
        offsets: { [parent]: (await stat(parent)).size },
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessionCheckIntervalMs: 50,
        sideSessions: async () => new Map([['parent', ['child']]]),
      })
      const watcher = await src.watch(() => {})
      try {
        await appendFile(parent, JSON.stringify({ type: 'custom-title', sessionId: 'parent', customTitle: 'Renamed' }) + '\n', 'utf8')
        await new Promise((r) => setTimeout(r, 300))
        expect(row(src, 'parent')).toBeUndefined()

        await appendFile(child, atWork('child') + '\n', 'utf8')
        await waitFor(() => status(src, 'parent') === 'background', 5000)
        expect(row(src, 'parent')).toMatchObject({ title: 'Renamed', turnState: 'finished' })
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('ignores a link to a session it has not heard from, and one looping back', async () => {
      const links = new Map([['parent', ['never-seen', 'parent']]])
      const { parent, src, watcher } = await watchPair(links)
      try {
        await appendFile(parent, ended('parent') + '\n', 'utf8')
        await waitFor(() => status(src, 'parent') === 'finished', 5000)
        await new Promise((r) => setTimeout(r, 200))
        expect(status(src, 'parent')).toBe('finished')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('lists a conversation idle since before the app started while a session it started works', async () => {
      // Restarted while the side session runs: its records name only itself.
      const parent = await seedSession('proj-a', 'parent.jsonl', [
        JSON.stringify({ type: 'custom-title', sessionId: 'parent', customTitle: 'The parent' }),
        assistantRecord({ sessionId: 'parent', requestId: 'r_p', cwd: 'D:\\work\\proj-a', timestamp: ago(60 * 60_000), message: usageMessage('end_turn') }),
      ])
      const child = await seedSession('proj-b', 'child.jsonl', [])
      const src = new ClaudeSource({
        configDir: dir,
        offsets: { [parent]: (await stat(parent)).size },
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessionCheckIntervalMs: 50,
        sideSessions: async () => new Map([['parent', ['child']]]),
      })
      const watcher = await src.watch(() => {})
      try {
        await new Promise((r) => setTimeout(r, 300))
        // Nothing at work: it stays off the list, as any idle conversation does.
        expect(row(src, 'parent')).toBeUndefined()

        await appendFile(child, atWork('child') + '\n', 'utf8')
        await waitFor(() => status(src, 'parent') === 'background', 5000)
        expect(row(src, 'parent')).toMatchObject({ title: 'The parent', project: 'proj-a', turnState: 'finished' })

        await appendFile(child, ended('child') + '\n', 'utf8')
        await waitFor(() => status(src, 'parent') === 'finished', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('dates a conversation it lists by its last activity, not by a later write to its file', async () => {
      // Left mid-turn long ago and renamed since: a recent file time, nothing at work.
      const lastActivity = ago(45 * 60_000)
      const parent = await seedSession('proj-a', 'parent.jsonl', [
        atWork('parent', lastActivity),
        JSON.stringify({ type: 'custom-title', sessionId: 'parent', customTitle: 'Renamed' }),
      ])
      const child = await seedSession('proj-b', 'child.jsonl', [])
      const src = new ClaudeSource({
        configDir: dir,
        offsets: { [parent]: (await stat(parent)).size },
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessionCheckIntervalMs: 50,
        sideSessions: async () => new Map([['parent', ['child']]]),
      })
      const watcher = await src.watch(() => {})
      try {
        await appendFile(child, atWork('child') + '\n', 'utf8')
        await waitFor(() => row(src, 'parent')?.title === 'Renamed', 5000)
        expect(row(src, 'parent')!.lastActivityTs).toBe(Date.parse(lastActivity))
        expect(status(src, 'parent')).toBe('stopped')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not list a conversation whose transcript it cannot find', async () => {
      const child = await seedSession('proj-b', 'child.jsonl', [])
      const src = new ClaudeSource({
        configDir: dir,
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessionCheckIntervalMs: 50,
        sideSessions: async () => new Map([['deleted', ['child']]]),
      })
      const watcher = await src.watch(() => {})
      try {
        await appendFile(child, atWork('child') + '\n', 'utf8')
        await waitFor(() => status(src, 'child') === 'working', 5000)
        await new Promise((r) => setTimeout(r, 200))
        expect(row(src, 'deleted')).toBeUndefined()
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('keeps the last links when they cannot be read', async () => {
      const parent = await seedSession('proj-a', 'parent.jsonl', [])
      const child = await seedSession('proj-a', 'child.jsonl', [])
      let fail = false
      const src = new ClaudeSource({
        configDir: dir,
        debounceMs: 10,
        reconcileIntervalMs: 200,
        sideSessionCheckIntervalMs: 50,
        sideSessions: async () => {
          if (fail) throw new Error('unreadable')
          return new Map([['parent', ['child']]])
        },
      })
      const watcher = await src.watch(() => {})
      try {
        await appendFile(parent, ended('parent') + '\n', 'utf8')
        await appendFile(child, atWork('child') + '\n', 'utf8')
        await waitFor(() => status(src, 'parent') === 'background', 5000)
        fail = true
        await new Promise((r) => setTimeout(r, 200))
        expect(status(src, 'parent')).toBe('background')
      } finally {
        await watcher.close()
      }
    }, 20_000)
  })

  it('recovers background work started before the app began watching', async () => {
    // After a restart the launch sits behind the saved offset; without the
    // transcript scan the turn ending would read as plainly finished.
    const file = await seedSession('proj-a', 's1.jsonl', [
      toolResultRecord('toolu_old', { status: 'async_launched', agentId: 'agent1' }),
    ])

    const src = source()
    for await (const _ of src.backfill()) {
      /* offsets now sit past the launch */
    }

    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        file,
        assistantRecord({ sessionId: 's', requestId: 'r_end', timestamp: new Date().toISOString(), message: usageMessage('end_turn') }) + '\n',
        'utf8',
      )
      await waitFor(() => (src.listSessions()[0]?.backgroundSeenAt?.length ?? 0) > 0, 5000)
      expect(src.listSessions()[0]!.turnState).toBe('finished')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  describe('work a background agent left running', () => {
    // The reported case: an agent started its tests in the background, ended its
    // round and reported back; the tests woke it up again minutes later, and the
    // desktop app showed "1 subagent working" all along. The conversation read as
    // finished in between.
    const statusOf = (src: ClaudeSource) => {
      const found = src.listSessions().find((s) => s.sessionId === 's')
      return found ? sessionStatus(found, Date.now()) : undefined
    }
    const t = (offsetMs: number) => new Date(Date.now() - 60_000 + offsetMs).toISOString()
    const fromAgent = (content: unknown, timestamp: string) =>
      JSON.stringify({ type: 'user', isSidechain: true, agentId: 'agentA', sessionId: 's', timestamp, message: { role: 'user', content } })
    const testsStarted = (timestamp: string) =>
      fromAgent(
        [{ type: 'tool_result', tool_use_id: 'toolu_tests', content: 'Command running in background with ID: btests01. Output is being written to: x. You will be notified when it completes.' }],
        timestamp,
      )
    const agentEnds = (timestamp: string) =>
      assistantRecord({ sessionId: 's', isSidechain: true, requestId: `r_sub_${seq++}`, timestamp, message: usageMessage('end_turn') })
    const mainEnds = (timestamp: string) =>
      assistantRecord({ sessionId: 's', requestId: `r_main_${seq++}`, timestamp, message: usageMessage('end_turn') })
    // Each round's report carries what that round did, so no two read the same.
    const agentReport = (round: string) => notification('toolu_agent', 'agentA').replace('</task-notification>', `<result>${round}</result>\n</task-notification>`)
    const agentReported = (timestamp: string, round = 'the first round') =>
      JSON.stringify({ type: 'user', isSidechain: false, sessionId: 's', timestamp, origin: { kind: 'task-notification' }, message: { role: 'user', content: agentReport(round) } })

    async function agentFile(): Promise<string> {
      const subDir = join(dir, 'projects', 'proj-a', 's', 'subagents')
      await mkdir(subDir, { recursive: true })
      const file = join(subDir, 'agent-agentA.jsonl')
      await writeFile(file, '', 'utf8')
      return file
    }

    it('waits on it after the agent has reported back, until it reports back itself', async () => {
      const main = await seedSession('proj-a', 's.jsonl', [])
      const sub = await agentFile()
      const src = source()
      const watcher = await src.watch(() => {})
      try {
        await appendFile(main, [toolResultRecord('toolu_agent', { status: 'async_launched', agentId: 'agentA' }, { timestamp: t(0) }), mainEnds(t(1000))].join('\n') + '\n', 'utf8')
        await appendFile(sub, [testsStarted(t(2000)), agentEnds(t(3000))].join('\n') + '\n', 'utf8')
        await waitFor(() => src.listSessions()[0]?.backgroundSeenAt?.length === 2, 5000)
        await appendFile(main, [agentReported(t(4000)), mainEnds(t(5000))].join('\n') + '\n', 'utf8')
        // The agent's report read: only the work it left running is still out.
        await waitFor(() => src.listSessions()[0]?.backgroundSeenAt?.length === 1, 5000)
        expect(statusOf(src)).toBe('background')

        // The tests report back to the agent, which wakes up and works on: on the
        // real case, two minutes that read as finished.
        await appendFile(sub, [fromAgent(notification('toolu_tests', 'btests01'), t(6000)), agentEnds(t(7000))].join('\n') + '\n', 'utf8')
        await waitFor(() => src.listSessions()[0]?.lastActivityTs !== undefined, 5000)
        await new Promise((r) => setTimeout(r, 500))
        expect(statusOf(src)).toBe('background')

        // Until it reports back again, and the conversation's turn ends.
        await appendFile(main, [agentReported(t(8000), 'the round it was woken for'), mainEnds(t(9000))].join('\n') + '\n', 'utf8')
        await waitFor(() => statusOf(src) === 'finished', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('drops what an agent left running once the agent is stopped by hand', async () => {
      // Stopped, it is woken by nothing; as on 12/09, TaskStop then a killed report.
      const main = await seedSession('proj-a', 's.jsonl', [])
      const sub = await agentFile()
      const src = source()
      const watcher = await src.watch(() => {})
      try {
        await appendFile(main, [toolResultRecord('toolu_agent', { status: 'async_launched', agentId: 'agentA' }, { timestamp: t(0) }), agentReported(t(4000)), mainEnds(t(4500))].join('\n') + '\n', 'utf8')
        await appendFile(sub, [testsStarted(t(2000)), agentEnds(t(3000))].join('\n') + '\n', 'utf8')
        await waitFor(() => statusOf(src) === 'background', 5000)

        const stop = { message: 'Successfully stopped task: agentA (look into it)', task_id: 'agentA', task_type: 'local_agent', command: 'look into it' }
        await appendFile(main, [toolResultRecord('toolu_stop', stop, { timestamp: t(5000) }), mainEnds(t(6000))].join('\n') + '\n', 'utf8')
        await waitFor(() => statusOf(src) === 'finished', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    // A notice is queued first, then handed over; the queue's line is the event.
    const queuedNotice = (timestamp: string, content: string) =>
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp, sessionId: 's', content })

    it('takes two rounds reporting the same words as two reports', async () => {
      const main = await seedSession('proj-a', 's.jsonl', [])
      const sub = await agentFile()
      const src = source()
      const watcher = await src.watch(() => {})
      try {
        const same = agentReport('done')
        const at = { r1: t(1000), r1Handed: t(1100), r1Ends: t(1200), r2: t(3000), r2Handed: t(3100), r2Ends: t(3200) }
        await appendFile(main, [toolResultRecord('toolu_agent', { status: 'async_launched', agentId: 'agentA' }, { timestamp: t(0) }), queuedNotice(at.r1, same), agentReported(at.r1Handed, 'done'), mainEnds(at.r1Ends)].join('\n') + '\n', 'utf8')
        await appendFile(sub, [testsStarted(t(500)), agentEnds(t(800)), fromAgent(notification('toolu_tests', 'btests01'), t(2000))].join('\n') + '\n', 'utf8')
        await waitFor(() => statusOf(src) === 'background', 5000)

        // Woken, it works and reports back in the very same words.
        await appendFile(main, [queuedNotice(at.r2, same), agentReported(at.r2Handed, 'done'), mainEnds(at.r2Ends)].join('\n') + '\n', 'utf8')
        await waitFor(() => statusOf(src) === 'finished', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('takes two rounds reporting the same words as two reports, never queued', async () => {
      // A notice never queued has no copies (163 of 163 in 30 days), so each is one.
      const main = await seedSession('proj-a', 's.jsonl', [])
      const sub = await agentFile()
      const src = source()
      const watcher = await src.watch(() => {})
      try {
        await appendFile(main, [toolResultRecord('toolu_agent', { status: 'async_launched', agentId: 'agentA' }, { timestamp: t(0) }), agentReported(t(1100), 'done'), mainEnds(t(1200))].join('\n') + '\n', 'utf8')
        await appendFile(sub, [testsStarted(t(500)), agentEnds(t(800)), fromAgent(notification('toolu_tests', 'btests01'), t(2000))].join('\n') + '\n', 'utf8')
        await waitFor(() => statusOf(src) === 'background', 5000)

        await appendFile(main, [agentReported(t(3100), 'done'), mainEnds(t(3200))].join('\n') + '\n', 'utf8')
        await waitFor(() => statusOf(src) === 'finished', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not take a late copy of an old stop for a new one', async () => {
      // Stopped, then sent back to work: the work it starts then is the new round's,
      // and the stop's notice handed over after it does not stop that.
      const main = await seedSession('proj-a', 's.jsonl', [])
      const sub = await agentFile()
      const src = source()
      const watcher = await src.watch(() => {})
      try {
        const killed = '<task-notification>\n<task-id>agentA</task-id>\n<tool-use-id>toolu_agent</tool-use-id>\n<status>killed</status>\n<summary>Agent was stopped</summary>\n</task-notification>'
        const stop = { message: 'Successfully stopped task: agentA (look into it)', task_id: 'agentA', task_type: 'local_agent', command: 'look into it' }
        await appendFile(
          main,
          [
            toolResultRecord('toolu_agent', { status: 'async_launched', agentId: 'agentA' }, { timestamp: t(0) }),
            toolResultRecord('toolu_stop', stop, { timestamp: t(1000) }),
            queuedNotice(t(1100), killed),
            toolResultRecord('toolu_send', { success: true, resumedAgentId: 'agentA' }, { timestamp: t(2000) }),
          ].join('\n') + '\n',
          'utf8',
        )
        await appendFile(sub, [testsStarted(t(3000)), agentEnds(t(3500))].join('\n') + '\n', 'utf8')
        const ends = t(5500)
        await appendFile(
          main,
          [
            queuedNotice(t(4000), notification('toolu_send', 'agentA')),
            JSON.stringify({ type: 'user', isSidechain: false, sessionId: 's', timestamp: t(4100), origin: { kind: 'task-notification' }, message: { role: 'user', content: notification('toolu_send', 'agentA') } }),
            // The old stop's notice, handed over only now.
            JSON.stringify({ type: 'user', isSidechain: false, sessionId: 's', timestamp: t(5000), origin: { kind: 'task-notification' }, message: { role: 'user', content: killed } }),
            mainEnds(ends),
          ].join('\n') + '\n',
          'utf8',
        )
        await waitFor(() => src.listSessions()[0]?.lastActivityTs === Date.parse(ends), 5000)
        await new Promise((r) => setTimeout(r, 300))
        expect(statusOf(src)).toBe('background')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not take a late copy of the earlier report for a new one', async () => {
      // A report is queued, and handed over later; the agent can be woken in
      // between. On real transcripts once in 44 wakes, 0.7 s after it.
      const main = await seedSession('proj-a', 's.jsonl', [])
      const sub = await agentFile()
      const src = source()
      const watcher = await src.watch(() => {})
      try {
        const queued = (timestamp: string) =>
          JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp, sessionId: 's', content: agentReport('the first round') })
        await appendFile(main, [toolResultRecord('toolu_agent', { status: 'async_launched', agentId: 'agentA' }, { timestamp: t(0) }), queued(t(4000)), mainEnds(t(4500))].join('\n') + '\n', 'utf8')
        await appendFile(sub, [testsStarted(t(2000)), agentEnds(t(3000)), fromAgent(notification('toolu_tests', 'btests01'), t(5000))].join('\n') + '\n', 'utf8')
        await waitFor(() => statusOf(src) === 'background', 5000)
        // The queued report handed over after the wake: the same report, late.
        // (t() reads the clock, so each time is fixed once.)
        const lateAt = t(5700)
        const endsAt = t(6000)
        await appendFile(main, [agentReported(lateAt), mainEnds(endsAt)].join('\n') + '\n', 'utf8')
        await waitFor(() => src.listSessions()[0]?.lastActivityTs === Date.parse(endsAt), 5000)
        await new Promise((r) => setTimeout(r, 300))
        expect(statusOf(src)).toBe('background')
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('counts only the round the agent was woken in', async () => {
      // Sent back to work with SendMessage, the agent reports under that call;
      // a wake after it counts once, not once per round.
      const main = await seedSession('proj-a', 's.jsonl', [])
      const sub = await agentFile()
      const src = source()
      const watcher = await src.watch(() => {})
      try {
        await appendFile(
          main,
          [
            toolResultRecord('toolu_agent', { status: 'async_launched', agentId: 'agentA' }, { timestamp: t(0) }),
            agentReported(t(1000)),
            toolResultRecord('toolu_send', { success: true, resumedAgentId: 'agentA' }, { timestamp: t(2000) }),
            JSON.stringify({ type: 'user', isSidechain: false, sessionId: 's', timestamp: t(4000), origin: { kind: 'task-notification' }, message: { role: 'user', content: notification('toolu_send', 'agentA') } }),
            mainEnds(t(5000)),
          ].join('\n') + '\n',
          'utf8',
        )
        await appendFile(sub, [testsStarted(t(3000)), fromAgent(notification('toolu_tests', 'btests01'), t(6000))].join('\n') + '\n', 'utf8')
        await waitFor(() => statusOf(src) === 'background', 5000)
        await new Promise((r) => setTimeout(r, 300))
        expect(src.listSessions()[0]!.backgroundSeenAt).toHaveLength(1)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('recovers an agent woken again after a restart', async () => {
      await seedSession('proj-a', 's.jsonl', [
        toolResultRecord('toolu_agent', { status: 'async_launched', agentId: 'agentA' }, { timestamp: t(0) }),
        agentReported(t(4000)),
      ])
      const sub = await agentFile()
      await writeFile(sub, [testsStarted(t(2000)), agentEnds(t(3000)), fromAgent(notification('toolu_tests', 'btests01'), t(6000))].join('\n') + '\n', 'utf8')

      const src = source()
      for await (const _ of src.backfill()) {
        /* offsets now sit past every line */
      }
      const watcher = await src.watch(() => {})
      try {
        await appendFile(join(dir, 'projects', 'proj-a', 's.jsonl'), mainEnds(t(5000)) + '\n', 'utf8')
        await waitFor(() => statusOf(src) === 'background', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('recovers it after a restart', async () => {
      // Behind the saved offsets, in the agent's own file: only the scan finds it.
      await seedSession('proj-a', 's.jsonl', [
        toolResultRecord('toolu_agent', { status: 'async_launched', agentId: 'agentA' }, { timestamp: t(0) }),
        agentReported(t(4000)),
      ])
      const sub = await agentFile()
      await writeFile(sub, [testsStarted(t(2000)), agentEnds(t(3000))].join('\n') + '\n', 'utf8')

      const src = source()
      for await (const _ of src.backfill()) {
        /* offsets now sit past every line */
      }
      const watcher = await src.watch(() => {})
      try {
        await appendFile(join(dir, 'projects', 'proj-a', 's.jsonl'), mainEnds(t(5000)) + '\n', 'utf8')
        await waitFor(() => statusOf(src) === 'background', 5000)
      } finally {
        await watcher.close()
      }
    }, 20_000)

    it('does not recover it from an agent that last wrote more than a day ago', async () => {
      // A command that long out, with nothing heard since, is not still going.
      const longAgo = (offsetMs: number) => new Date(Date.now() - 25 * 3_600_000 + offsetMs).toISOString()
      await seedSession('proj-a', 's.jsonl', [
        toolResultRecord('toolu_agent', { status: 'async_launched', agentId: 'agentA' }, { timestamp: longAgo(0) }),
        agentReported(longAgo(4000)),
      ])
      const sub = await agentFile()
      await writeFile(sub, [testsStarted(longAgo(2000)), agentEnds(longAgo(3000))].join('\n') + '\n', 'utf8')
      const old = new Date(Date.now() - 25 * 3_600_000)
      await utimes(sub, old, old)

      const src = source()
      for await (const _ of src.backfill()) {
        /* offsets now sit past every line */
      }
      const watcher = await src.watch(() => {})
      try {
        await appendFile(join(dir, 'projects', 'proj-a', 's.jsonl'), mainEnds(t(5000)) + '\n', 'utf8')
        await waitFor(() => statusOf(src) !== undefined, 5000)
        await new Promise((r) => setTimeout(r, 500))
        expect(statusOf(src)).toBe('finished')
      } finally {
        await watcher.close()
      }
    }, 20_000)
  })

  it('recovers earlier background work even when a subagent is heard from first', async () => {
    // After a restart the first line read can come from a background agent's
    // own transcript. The recovery must still read the main transcript, where
    // the launches are — and it only ever runs once per session.
    const main = await seedSession('proj-a', 's.jsonl', [
      toolResultRecord('toolu_a', { status: 'async_launched', agentId: 'agentA' }),
      toolResultRecord('toolu_b', { status: 'async_launched', agentId: 'agentB' }),
    ])
    const subDir = join(dir, 'projects', 'proj-a', 's', 'subagents')
    await mkdir(subDir, { recursive: true })
    const sub = join(subDir, 'agent-agentA.jsonl')
    await writeFile(sub, '', 'utf8')

    const src = source()
    for await (const _ of src.backfill()) {
      /* offsets now sit past both launches */
    }

    const watcher = await src.watch(() => {})
    try {
      await appendFile(sub, toolResultRecord('toolu_inner', { type: 'text' }, { isSidechain: true }) + '\n', 'utf8')
      await waitFor(() => src.listSessions().length > 0, 5000)

      // Agent A reports back, the main thread works and ends its turn; B is
      // still out.
      await appendFile(
        main,
        [
          JSON.stringify({ type: 'user', isSidechain: false, sessionId: 's', timestamp: new Date().toISOString(), message: { role: 'user', content: notification('toolu_a', 'agentA') } }),
          assistantRecord({ sessionId: 's', requestId: 'r_end', timestamp: new Date().toISOString(), message: usageMessage('end_turn') }),
        ].join('\n') + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)
      await waitFor(() => src.listSessions()[0]?.backgroundSeenAt?.length === 1, 5000)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('keeps a long-running workflow counted while its agents are still writing', async () => {
    // The reported case: a workflow launched the night before, still working
    // the next morning. Its launch is hours old; its agents are not.
    const longAgo = new Date(Date.now() - 11 * 3_600_000).toISOString()
    const main = await seedSession('proj-a', 's.jsonl', [
      toolResultRecord('toolu_wf', { status: 'async_launched', taskId: 'wyru8bbl9', runId: 'wf_1' }, { timestamp: longAgo }),
      assistantRecord({ sessionId: 's', requestId: 'r_end', timestamp: longAgo, message: usageMessage('end_turn') }),
    ])
    const wfDir = join(dir, 'projects', 'proj-a', 's', 'subagents', 'workflows', 'wf_1')
    await mkdir(wfDir, { recursive: true })
    const agentFile = join(wfDir, 'agent-w1.jsonl')
    await writeFile(agentFile, '', 'utf8')
    void main

    const src = source()
    for await (const _ of src.backfill()) {
      /* the launch and the turn's end now sit behind the saved offset */
    }

    const watcher = await src.watch(() => {})
    try {
      const now = new Date().toISOString()
      await appendFile(
        agentFile,
        assistantRecord({ sessionId: 's', requestId: 'r_agent', isSidechain: true, timestamp: now, message: usageMessage('tool_use') }) + '\n',
        'utf8',
      )
      // Heard from only through the workflow's agent, the session must still
      // learn from its main transcript that the turn already ended.
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)
      await waitFor(() => (src.listSessions()[0]?.backgroundSeenAt?.[0] ?? 0) >= Date.parse(now), 5000)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('reads a background task’s last sign of life from its files after a restart', async () => {
    // Right after a restart nothing has been written yet; the workflow's own
    // files still show it was busy moments ago.
    const longAgo = new Date(Date.now() - 11 * 3_600_000).toISOString()
    await seedSession('proj-a', 's.jsonl', [
      toolResultRecord('toolu_wf', { status: 'async_launched', taskId: 'wyru8bbl9', runId: 'wf_1' }, { timestamp: longAgo }),
      assistantRecord({ sessionId: 's', requestId: 'r_end', timestamp: longAgo, message: usageMessage('end_turn') }),
    ])
    const subagents = join(dir, 'projects', 'proj-a', 's', 'subagents')
    await mkdir(join(subagents, 'workflows', 'wf_1'), { recursive: true })
    await writeFile(join(subagents, 'workflows', 'wf_1', 'agent-w1.jsonl'), 'earlier work\n', 'utf8')
    const other = join(subagents, 'agent-unrelated.jsonl')
    await writeFile(other, '', 'utf8')

    const src = source()
    for await (const _ of src.backfill()) {
      /* consume */
    }

    const watcher = await src.watch(() => {})
    try {
      const before = Date.now() - 60_000
      // Some other agent of the session is what makes it appear at all.
      await appendFile(
        other,
        assistantRecord({ sessionId: 's', requestId: 'r_other', isSidechain: true, timestamp: new Date().toISOString(), message: usageMessage('end_turn') }) + '\n',
        'utf8',
      )
      await waitFor(() => (src.listSessions()[0]?.backgroundSeenAt?.[0] ?? 0) > before, 5000)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  /** The desktop app's end-of-turn box, as the assistant records it. */
  function wrapUpRecord(id: string, input: Record<string, unknown>, requestId: string): string {
    return assistantRecord({
      sessionId: 's',
      requestId,
      timestamp: new Date().toISOString(),
      message: { ...usageMessage('tool_use'), content: [{ type: 'tool_use', id, name: 'mcp__ccd_turn__wrap_up', input }] },
    })
  }
  const wrapUpResult = (id: string) =>
    toolResultRecord(id, [{ type: 'text', text: 'Shown in the next-step box. The box ends your turn.' }])
  const humanPrompt = (text: string) =>
    JSON.stringify({ type: 'user', isSidechain: false, sessionId: 's', timestamp: new Date().toISOString(), origin: { kind: 'human' }, message: { role: 'user', content: text } })

  it('waits on the user after an end-of-turn box that asks something, until they reply', async () => {
    // The reported case: the desktop app now asks through this box, whose own
    // result comes back at once — read as "work resumed", the row went green.
    const file = await seedSession('proj-a', 's1.jsonl', [])
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, [wrapUpRecord('toolu_w', { recap: 'r', ask: 'Ship it?' }, 'r1'), wrapUpResult('toolu_w')].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince != null, 5000)
      // The box ends the turn.
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)

      await appendFile(file, humanPrompt('Wait for GUI test') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince == null, 5000)
      expect(src.listSessions()[0]!.turnState).toBe('working')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('takes a reply sent while the model was still finishing up as the user replying', async () => {
    // The reported case: the user wrote a moment after the box was put up, while
    // the turn was still closing. Such a message is handed over mid-turn as a
    // queued command and never written as a user record of its own.
    const file = await seedSession('proj-a', 's1.jsonl', [])
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, [wrapUpRecord('toolu_w', { recap: 'r', ask: 'pip install 能用嗎？' }, 'r1'), wrapUpResult('toolu_w')].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince != null, 5000)

      const queued = (prompt: string, origin: string) =>
        JSON.stringify({
          type: 'attachment',
          isSidechain: false,
          sessionId: 's',
          timestamp: new Date().toISOString(),
          attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind: origin }, humanTurn: true },
        })
      // Another session's message is not the user answering.
      await appendFile(file, queued('<agent-message from="x">done</agent-message>', 'peer') + '\n', 'utf8')
      await new Promise((r) => setTimeout(r, 300))
      expect(src.listSessions()[0]!.askingSince).not.toBeNull()

      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)
      await appendFile(file, queued('PS C:\\> Get-ChildItem C:\\PYTHON312', 'human') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince == null, 5000)
      // The model takes the reply up at once: the conversation is running again,
      // not finished and ready to be cleared away.
      expect(src.listSessions()[0]!.turnState).toBe('working')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('shows the model at work when background work wakes it, and the question again once it stops', async () => {
    // The box can ask while background work is still out; when that reports
    // back the model resumes on its own. While it works the row is green — the
    // reported case. The user has still not answered, though: on real threads a
    // question left standing through such a round was answered right after it.
    const file = await seedSession('proj-a', 's1.jsonl', [])
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        file,
        [
          toolResultRecord('toolu_bg', { stdout: '', stderr: '', backgroundTaskId: 'bg1' }),
          wrapUpRecord('toolu_w', { recap: 'r', ask: 'Ship it?' }, 'r1'),
          wrapUpResult('toolu_w'),
        ].join('\n') + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.askingSince != null, 5000)
      const askedAt = src.listSessions()[0]!.askingSince

      await appendFile(
        file,
        [
          JSON.stringify({ type: 'user', isSidechain: false, sessionId: 's', timestamp: new Date().toISOString(), origin: { kind: 'task-notification' }, message: { role: 'user', content: notification('toolu_bg', 'bg1') } }),
          assistantRecord({ sessionId: 's', requestId: 'r2', timestamp: new Date().toISOString(), message: usageMessage('tool_use') }),
        ].join('\n') + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.backgroundSeenAt?.length === 0, 5000)
      expect(src.listSessions()[0]!.turnState).toBe('working')
      expect(src.listSessions()[0]!.askingSince).toBeNull()

      // The woken round ends without a new box: the question stands again.
      await appendFile(file, assistantRecord({ sessionId: 's', requestId: 'r2b', timestamp: new Date().toISOString(), message: usageMessage('end_turn') }) + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)
      expect(src.listSessions()[0]!.askingSince).toBe(askedAt)

      // A later box without a question replaces the one that asked.
      await appendFile(file, [wrapUpRecord('toolu_w2', { recap: 'all done' }, 'r3'), wrapUpResult('toolu_w2')].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince == null, 5000)
      expect(src.listSessions()[0]!.turnState).toBe('finished')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('recovers an unanswered end-of-turn question after a restart', async () => {
    const longAgo = new Date(Date.now() - 600_000).toISOString()
    await seedSession('proj-a', 's.jsonl', [
      toolResultRecord('toolu_wf', { status: 'async_launched', taskId: 'w1', runId: 'wf_1' }, { timestamp: longAgo }),
      wrapUpRecord('toolu_w', { recap: 'r', ask: 'Ship it?' }, 'r1'),
      wrapUpResult('toolu_w'),
    ])
    const sub = join(dir, 'projects', 'proj-a', 's', 'subagents', 'workflows', 'wf_1')
    await mkdir(sub, { recursive: true })
    const agentFile = join(sub, 'agent-a.jsonl')
    await writeFile(agentFile, '', 'utf8')

    const src = source()
    for await (const _ of src.backfill()) {
      /* the question now sits behind the saved offset */
    }
    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        agentFile,
        assistantRecord({ sessionId: 's', requestId: 'r_agent', isSidechain: true, timestamp: new Date().toISOString(), message: usageMessage('tool_use') }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.askingSince != null, 5000)
      expect(src.listSessions()[0]!.turnState).toBe('finished')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('counts a turn that stopped on a stop sequence as over', async () => {
    const file = await seedSession('proj-a', 's1.jsonl', [])
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, assistantRecord({ sessionId: 's', requestId: 'r1', message: usageMessage('stop_sequence') }) + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('does not let a background agent at work reopen a finished turn', async () => {
    // The main thread has ended its turn and is waiting; the agent's own tool
    // calls are its business, not the conversation resuming.
    const file = await seedSession('proj-a', 's1.jsonl', [])

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        file,
        assistantRecord({ sessionId: 's', requestId: 'r_end', message: usageMessage('end_turn') }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished', 5000)

      const before = src.listSessions()[0]!.lastActivityTs
      const agentAt = new Date(Date.now() + 1_000).toISOString()
      await appendFile(
        file,
        toolResultRecord('toolu_sub', { type: 'text' }, { isSidechain: true, timestamp: agentAt }) + '\n',
        'utf8',
      )
      // Proves the record was read, so the assertion below is not passing on a
      // line that simply had not arrived yet.
      await waitFor(() => src.listSessions()[0]!.lastActivityTs > before, 5000)

      expect(src.listSessions()[0]!.turnState).toBe('finished')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('recovers a title written before the app started watching', async () => {
    // Titles have their own record type, so after a restart they sit behind the
    // saved offset and are never re-read. Without a lookup every running
    // conversation would show as unnamed.
    const file = await seedSession('proj-a', 's1.jsonl', [
      JSON.stringify({ type: 'custom-title', customTitle: '初版標題', sessionId: 's' }),
      JSON.stringify({ type: 'custom-title', customTitle: '最終標題', sessionId: 's' }),
      assistantRecord({ sessionId: 's', requestId: 'r_old' }),
    ])

    const src = source()
    for await (const _ of src.backfill()) {
      /* consume history; offsets now sit past the titles */
    }
    expect(src.listSessions()).toEqual([])

    const watcher = await src.watch(() => {})
    try {
      // A new turn with no title record of its own.
      await appendFile(file, assistantRecord({ sessionId: 's', requestId: 'r_new' }) + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.title != null, 5000)

      // The last title in the file wins — Claude rewrites it as the subject
      // becomes clearer.
      expect(src.listSessions()[0]!.title).toBe('最終標題')
    } finally {
      await watcher.close()
    }
  })

  it('recovers the true run start for a conversation already underway', async () => {
    // Without this, restarting the app would reset every timer: a run going for
    // an hour would report a few seconds.
    const started = '2026-08-05T09:00:00.000Z'
    const middle = '2026-08-05T09:01:00.000Z'
    const file = await seedSession('proj-a', 's1.jsonl', [
      assistantRecord({ sessionId: 's', requestId: 'r_a', timestamp: '2026-07-01T09:00:00.000Z' }),
      assistantRecord({ sessionId: 's', requestId: 'r_b', timestamp: started }),
      assistantRecord({ sessionId: 's', requestId: 'r_c', timestamp: middle }),
    ])

    const src = source()
    for await (const _ of src.backfill()) {
      /* offsets now sit at the end */
    }

    const watcher = await src.watch(() => {})
    try {
      const now = '2026-08-05T09:02:00.000Z'
      await appendFile(file, assistantRecord({ sessionId: 's', requestId: 'r_d', timestamp: now }) + '\n', 'utf8')
      // Must wait for the session to exist AND for the background scan to pull
      // its start back — an empty list would otherwise satisfy a naive check.
      await waitFor(() => {
        const session = src.listSessions()[0]
        return session !== undefined && session.startedAt < Date.parse(now)
      }, 5000)

      // The run began at the resume after the July gap, not at the append.
      expect(src.listSessions()[0]!.startedAt).toBe(Date.parse(started))
    } finally {
      await watcher.close()
    }
  })

  it('measures the current run, not the age of the conversation', async () => {
    // A conversation resumed after two weeks has been running for minutes, not
    // a fortnight. The elapsed readout must reset on the gap.
    const file = await seedSession('proj-a', 's1.jsonl', [])

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      const long_ago = '2026-07-22T09:00:00.000Z'
      const resumed = '2026-08-05T09:00:00.000Z'
      // Inside the idle threshold, so it continues the same run.
      const later = '2026-08-05T09:01:00.000Z'

      await appendFile(
        file,
        [
          assistantRecord({ sessionId: 's', requestId: 'r1', timestamp: long_ago }),
          assistantRecord({ sessionId: 's', requestId: 'r2', timestamp: resumed }),
          assistantRecord({ sessionId: 's', requestId: 'r3', timestamp: later }),
        ].join('\n') + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions().length > 0, 4000)

      const session = src.listSessions()[0]!
      // The run starts at the resume, not two weeks earlier.
      expect(session.startedAt).toBe(Date.parse(resumed))
      expect(session.lastActivityTs).toBe(Date.parse(later))
      expect(session.lastActivityTs - session.startedAt).toBe(60_000)
    } finally {
      await watcher.close()
    }
  })

  it('resumes from persisted offsets instead of re-reading history', async () => {
    const file = await seedSession('proj-a', 's1.jsonl', [assistantRecord(), assistantRecord()])

    const first = source()
    for await (const _ of first.backfill()) {
      /* consume */
    }
    const offsets = first.getOffsets()

    // A fresh source told where the previous run stopped.
    const second = source(offsets)
    const seen: UsageEvent[] = []
    const watcher = await second.watch((batch) => seen.push(...batch))
    try {
      await appendFile(file, assistantRecord({ requestId: 'req_after_restart' }) + '\n', 'utf8')
      await waitFor(() => seen.length > 0, 4000)
      expect(seen).toHaveLength(1)
      expect(seen[0]!.id).toContain('req_after_restart')
    } finally {
      await watcher.close()
    }
  })
})

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('timed out waiting for condition')
}

import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodexSource, codexThreadIdFromFile } from '../src/sources/codex.js'
import type { SessionMeta } from '../src/shared/ipc.js'

// Lets a test hold a whole-transcript read between reading the file and using it.
const readHold = vi.hoisted(() => ({ until: null as Promise<void> | null }))
vi.mock('../src/sources/tailer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/sources/tailer.js')>()
  return {
    ...real,
    async *readAllLines(...args: Parameters<typeof real.readAllLines>) {
      for await (const batch of real.readAllLines(...args)) {
        if (readHold.until) await readHold.until
        yield batch
      }
    },
  }
})

/**
 * Shapes captured from Codex Desktop rollouts (cli 0.162.0): the first record
 * is `session_meta`; a turn is bracketed by `event_msg` `task_started` and
 * `task_complete` (or `turn_aborted`); titles live in `session_index.jsonl`.
 * Internal sub-threads — the "guardian" that vets each step — carry
 * `source.subagent` and a parent thread id.
 */
const THREAD = '01900000-0000-7000-8000-000000000001'
const GUARDIAN = '01900000-0000-7000-8000-000000000002'

const at = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString()

function sessionMeta(id: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    timestamp: at(-60_000),
    type: 'session_meta',
    payload: { id, session_id: id, cwd: 'D:\\work\\sample-app', originator: 'Codex Desktop', source: 'vscode', ...extra },
  })
}
const event = (type: string, ts = at()) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type } })
const item = (ts = at()) => JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'reasoning' } })

describe('codexThreadIdFromFile', () => {
  it('reads the thread id out of a rollout file name', () => {
    expect(codexThreadIdFromFile(join('x', `rollout-2026-10-19T09-41-34-${THREAD}.jsonl`))).toBe(THREAD)
  })

  it('names nothing for a file that is not a rollout', () => {
    expect(codexThreadIdFromFile(join('x', 'history.jsonl'))).toBeNull()
  })
})

describe('CodexSource running conversations', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tt-codex-sessions-'))
    await mkdir(join(dir, 'sessions', '2026', '10', '19'), { recursive: true })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const source = () => new CodexSource({ home: dir, debounceMs: 10, reconcileIntervalMs: 200 })
  const rollout = (id: string) => join(dir, 'sessions', '2026', '10', '19', `rollout-2026-10-19T09-41-34-${id}.jsonl`)

  async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('timed out waiting for condition')
  }

  it('lists a running Codex conversation with its title and project, and follows its turn', async () => {
    await writeFile(
      join(dir, 'session_index.jsonl'),
      JSON.stringify({ id: THREAD, thread_name: '新增匯出功能', updated_at: at() }) + '\n',
      'utf8',
    )
    const file = rollout(THREAD)
    await writeFile(file, '', 'utf8')

    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, [sessionMeta(THREAD), event('task_started'), item()].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.title != null)

      expect(src.listSessions()[0]).toMatchObject({
        sessionId: THREAD,
        provider: 'codex',
        title: '新增匯出功能',
        project: 'sample-app',
        turnState: 'working',
      })

      await appendFile(file, event('task_complete') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('picks up a title Codex writes a few seconds into the first turn', async () => {
    // Measured on real threads: the name lands in the index 2–6 s after the
    // first task_started, and the next turn boundary can be many minutes off.
    // Until then the row read "(未命名對話)" for the whole first turn.
    const file = rollout(THREAD)
    await writeFile(file, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, [sessionMeta(THREAD), event('task_started')].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions().length > 0)
      expect(src.listSessions()[0]!.title).toBeNull()

      await writeFile(
        join(dir, 'session_index.jsonl'),
        JSON.stringify({ id: THREAD, thread_name: 'Evaluate caching options', updated_at: at() }) + '\n',
        'utf8',
      )
      // The turn goes on writing records; none of them is a turn boundary.
      const deadline = Date.now() + 8_000
      while (src.listSessions()[0]?.title == null && Date.now() < deadline) {
        await appendFile(file, item() + '\n', 'utf8')
        await new Promise((r) => setTimeout(r, 300))
      }
      expect(src.listSessions()[0]!.title).toBe('Evaluate caching options')
      expect(src.listSessions()[0]!.turnState).toBe('working')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('follows a thread renamed later', async () => {
    const file = rollout(THREAD)
    const index = join(dir, 'session_index.jsonl')
    await writeFile(index, JSON.stringify({ id: THREAD, thread_name: '初版' }) + '\n', 'utf8')
    await writeFile(file, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, [sessionMeta(THREAD), event('task_started')].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.title === '初版')

      await appendFile(index, JSON.stringify({ id: THREAD, thread_name: '改過的名字' }) + '\n', 'utf8')
      await appendFile(file, event('task_complete') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.title === '改過的名字')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('does not list an old conversation that was only opened to look at', async () => {
    // Opening a thread in Codex Desktop appends exactly one record — applying
    // its settings — and nothing else. Measured on three threads opened and
    // not typed into. That is not the conversation running.
    const longAgo = (ms: number) => new Date(Date.now() - 24 * 3_600_000 + ms).toISOString()
    const file = rollout(THREAD)
    await writeFile(
      file,
      [sessionMeta(THREAD), event('task_started', longAgo(0)), item(longAgo(1_000)), event('task_complete', longAgo(2_000))].join('\n') + '\n',
      'utf8',
    )
    const src = source()
    for await (const _ of src.backfill()) {
      /* the old turn sits behind the saved offset */
    }
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, event('thread_settings_applied') + '\n', 'utf8')
      await new Promise((r) => setTimeout(r, 800))
      expect(src.listSessions()).toEqual([])

      // Typing into it is another matter.
      await appendFile(file, [event('task_started'), item()].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.turnState === 'working')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('does not list a new conversation before anything is sent in it', async () => {
    // Codex creates the thread's file when a new conversation is opened; the
    // first turn can start minutes later, or never.
    const file = rollout(THREAD)
    await writeFile(file, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, [sessionMeta(THREAD), event('thread_settings_applied')].join('\n') + '\n', 'utf8')
      await new Promise((r) => setTimeout(r, 800))
      expect(src.listSessions()).toEqual([])
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('does not move a listed conversation’s activity clock when it is merely opened', async () => {
    const file = rollout(THREAD)
    await writeFile(file, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      const done = at(-5 * 60_000)
      await appendFile(file, [sessionMeta(THREAD), event('task_started', at(-6 * 60_000)), event('task_complete', done)].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished')
      expect(src.listSessions()[0]!.lastActivityTs).toBe(Date.parse(done))

      await appendFile(file, event('thread_settings_applied') + '\n', 'utf8')
      await new Promise((r) => setTimeout(r, 800))
      expect(src.listSessions()[0]!.lastActivityTs).toBe(Date.parse(done))
    } finally {
      await watcher.close()
    }
  }, 20_000)

  /** Codex's question to the user — accepted at once, answered later. */
  const ask = (callId: string, ts = at()) =>
    [
      JSON.stringify({
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'request_user_input_async',
          call_id: callId,
          arguments: JSON.stringify({ questions: [{ title: '已儲存並關閉編輯器了嗎?', options: ['已儲存並關閉', '目前無法關閉'] }] }),
        },
      }),
      JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output: '{"accepted":true}' } }),
    ].join('\n')
  const userText = (text: string) =>
    JSON.stringify({ timestamp: at(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
  const reply = (callId: string) =>
    userText(
      `<send_user_message_question_reply>\n[{"questionItemId":"[\\"request_user_input_async\\",\\"${callId}\\",\\"q0\\"]","answer":"已儲存並關閉"}]\n</send_user_message_question_reply>\n`,
    )

  it('waits on the user while Codex’s question is unanswered, even as it keeps working', async () => {
    // The reported case: Codex asked, carried on with checks while it waited,
    // and the row stayed green.
    const file = rollout(THREAD)
    await writeFile(file, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, [sessionMeta(THREAD), event('task_started'), ask('call_q1'), item()].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince != null)
      expect(src.listSessions()[0]!.turnState).toBe('working')

      await appendFile(file, reply('call_q1') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince == null)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('drops the question when the user writes a message of their own instead', async () => {
    // On real threads, a question left open when the user typed something else
    // was never answered afterwards — the message superseded it.
    const file = rollout(THREAD)
    await writeFile(file, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, [sessionMeta(THREAD), event('task_started'), ask('call_q1'), event('task_complete')].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince != null)

      // Context Codex injects as a user message is not the user writing.
      await appendFile(file, [event('task_started'), userText('<environment_context>\n<cwd>D:\\x</cwd>\n</environment_context>')].join('\n') + '\n', 'utf8')
      await new Promise((r) => setTimeout(r, 600))
      expect(src.listSessions()[0]!.askingSince).not.toBeNull()

      await appendFile(file, userText('先不用，改看另一個問題') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince == null)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('counts a user message that begins with markup as the user writing', async () => {
    // Codex's own injected context is always one element from start to end;
    // a message that only *begins* with a tag is the user's — pasted markup,
    // or browser context Codex prepends to what the user typed.
    const file = rollout(THREAD)
    await writeFile(file, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, [sessionMeta(THREAD), event('task_started'), ask('call_q1')].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince != null)
      await appendFile(
        file,
        userText('<in-app-browser-context source="ambient-page">\n{"url":"http://x"}\n</in-app-browser-context>\n\n## My request:\n詳細解釋這個錯誤') + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.askingSince == null)

      await appendFile(file, ask('call_q2') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince != null)
      await appendFile(file, userText('<div>hello</div>\n改看這個') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince == null)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('closes a synchronous question when its own result comes back', async () => {
    // The async tool's result is only "shown"; a synchronous one's result is
    // the answer itself.
    const file = rollout(THREAD)
    await writeFile(file, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      const syncAsk = JSON.stringify({
        timestamp: at(),
        type: 'response_item',
        payload: { type: 'function_call', name: 'request_user_input', call_id: 'call_sync', arguments: '{"questions":[]}' },
      })
      await appendFile(file, [sessionMeta(THREAD), event('task_started'), syncAsk].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince != null)

      await appendFile(
        file,
        JSON.stringify({ timestamp: at(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_sync', output: '{"answers":["是"]}' } }) + '\n',
        'utf8',
      )
      await waitFor(() => src.listSessions()[0]?.askingSince == null)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('lets a newer question replace one still unanswered', async () => {
    // The reported case: Codex asked at 10:08, carried on,
    // asked again at 10:13, and the user answered the second. The first was
    // never answered nor withdrawn in the transcript — and no longer on screen.
    const file = rollout(THREAD)
    await writeFile(file, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      const secondAt = at(1_000)
      await appendFile(file, [sessionMeta(THREAD), event('task_started'), ask('call_first'), item(), ask('call_second', secondAt)].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince === Date.parse(secondAt))

      await appendFile(file, reply('call_second') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince == null)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('takes an answer to an earlier question as answering the later one too', async () => {
    // The reported case (2026-11-13): Codex asked at 10:03 and again at
    // 10:15; the user answered the 10:03 one at 10:18, and the 10:15 one was never
    // answered — yet nothing was waiting on screen.
    const file = rollout(THREAD)
    await writeFile(file, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, [sessionMeta(THREAD), event('task_started'), ask('call_first'), item(), ask('call_second', at(1_000))].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince != null)

      await appendFile(file, reply('call_first') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince == null)
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('recovers an unanswered Codex question after a restart', async () => {
    const file = rollout(THREAD)
    const askedAt = at(-50_000)
    await writeFile(file, [sessionMeta(THREAD), event('task_started', at(-60_000)), ask('call_q1', askedAt), event('task_complete', at(-40_000))].join('\n') + '\n', 'utf8')
    const src = source()
    for await (const _ of src.backfill()) {
      /* the question sits behind the saved offset */
    }
    const watcher = await src.watch(() => {})
    try {
      // Codex carries on with a background check of its own.
      await appendFile(file, [event('task_started'), item()].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.askingSince != null)
      expect(src.listSessions()[0]!.askingSince).toBe(Date.parse(askedAt))
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('keeps a synchronous answer that arrives while the transcript is still being read', async () => {
    // After a restart the transcript is read in the background. If the answer
    // to a question asked before the restart lands during that read, the
    // read's older view must not bring the question back.
    const file = rollout(THREAD)
    const startedAt = at(-60_000)
    const syncAsk = JSON.stringify({
      timestamp: at(-50_000),
      type: 'response_item',
      payload: { type: 'function_call', name: 'request_user_input', call_id: 'call_sync', arguments: '{"questions":[]}' },
    })
    await writeFile(file, [sessionMeta(THREAD), event('task_started', startedAt), syncAsk].join('\n') + '\n', 'utf8')
    const src = source()
    for await (const _ of src.backfill()) {
      /* the question sits behind the saved offset */
    }
    const watcher = await src.watch(() => {})
    // The row stays off the list until the read says it is no sub-thread, so
    // the live side is watched from inside.
    const live = () => (src as unknown as { sessions: Map<string, SessionMeta> }).sessions.get(THREAD)
    let release = () => {}
    readHold.until = new Promise((resolve) => (release = resolve))
    try {
      await appendFile(file, item() + '\n', 'utf8')
      await waitFor(() => live() != null)
      const answeredAt = at(1_000)
      await appendFile(
        file,
        JSON.stringify({ timestamp: answeredAt, type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_sync', output: '{"answers":["是"]}' } }) + '\n',
        'utf8',
      )
      await waitFor(() => live()!.lastActivityTs === Date.parse(answeredAt))
      readHold.until = null
      release()
      // The read is done once it has carried the run's start back to the file's.
      await waitFor(() => src.listSessions()[0]?.startedAt === Date.parse(startedAt))
      expect(src.listSessions()[0]!.askingSince).toBeNull()
    } finally {
      readHold.until = null
      release()
      await watcher.close()
    }
  }, 20_000)

  it('treats an interrupted turn as over', async () => {
    const file = rollout(THREAD)
    await writeFile(file, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, [sessionMeta(THREAD), event('task_started'), event('turn_aborted')].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.turnState === 'finished')
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('does not list Codex’s internal sub-threads', async () => {
    // The guardian runs a short turn before every step of the real
    // conversation; listing it would bury the list in rows nobody started.
    const main = rollout(THREAD)
    const guardian = rollout(GUARDIAN)
    await writeFile(main, '', 'utf8')
    await writeFile(guardian, '', 'utf8')
    const src = source()
    const watcher = await src.watch(() => {})
    try {
      await appendFile(
        guardian,
        [sessionMeta(GUARDIAN, { source: { subagent: { other: 'guardian' } }, parent_thread_id: THREAD }), event('task_started')].join('\n') + '\n',
        'utf8',
      )
      await appendFile(main, [sessionMeta(THREAD), event('task_started')].join('\n') + '\n', 'utf8')
      await waitFor(() => src.listSessions().length > 0)
      await new Promise((r) => setTimeout(r, 400))

      expect(src.listSessions().map((s) => s.sessionId)).toEqual([THREAD])
    } finally {
      await watcher.close()
    }
  }, 20_000)

  it('recovers a conversation already mid-turn when the app starts', async () => {
    // After a restart the offset sits past the thread's first record and its
    // task_started; the transcript itself still says what it is and where its
    // turn stands.
    await writeFile(join(dir, 'session_index.jsonl'), JSON.stringify({ id: THREAD, thread_name: '舊標題' }) + '\n' + JSON.stringify({ id: THREAD, thread_name: '新標題' }) + '\n', 'utf8')
    const file = rollout(THREAD)
    await writeFile(file, [sessionMeta(THREAD), event('task_started', at(-30_000)), item(at(-20_000))].join('\n') + '\n', 'utf8')

    const src = source()
    for await (const _ of src.backfill()) {
      /* offsets now sit at the end */
    }
    expect(src.listSessions()).toEqual([])

    const watcher = await src.watch(() => {})
    try {
      await appendFile(file, item() + '\n', 'utf8')
      await waitFor(() => src.listSessions()[0]?.title != null)
      expect(src.listSessions()[0]).toMatchObject({ title: '新標題', project: 'sample-app', turnState: 'working' })
    } finally {
      await watcher.close()
    }
  }, 20_000)
})

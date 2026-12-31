import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { liveKeyForFile, mainTranscriptFor, parseAgentWorkSignals, parseClaudeSignals } from '../src/sources/claude.js'

describe('liveKeyForFile', () => {
  const session = join(tmpdir(), '.claude', 'projects', 'D--GitSource-App', 'sess-1', 'subagents')

  it('names the workflow a workflow agent’s transcript belongs to', () => {
    expect(liveKeyForFile(join(session, 'workflows', 'wf_438be20e-b48', 'agent-aec79.jsonl'))).toBe('workflow:wf_438be20e-b48')
    expect(liveKeyForFile(join(session, 'workflows', 'wf_438be20e-b48', 'journal.jsonl'))).toBe('workflow:wf_438be20e-b48')
  })

  it('names the agent a background agent’s transcript belongs to', () => {
    expect(liveKeyForFile(join(session, 'agent-a59cc9b60f68a4239.jsonl'))).toBe('agent:a59cc9b60f68a4239')
  })

  it('names nothing for a main transcript', () => {
    expect(liveKeyForFile(join(tmpdir(), '.claude', 'projects', 'D--GitSource-App', 'sess-1.jsonl'))).toBeNull()
  })
})

describe('mainTranscriptFor', () => {
  const project = join(tmpdir(), '.claude', 'projects', 'D--GitSource-App')
  const main = join(project, 'sess-1.jsonl')

  it('is the file itself for the main transcript', () => {
    expect(mainTranscriptFor(main, 'sess-1')).toBe(main)
  })

  it('finds the main transcript from a subagent’s file', () => {
    // Subagent records carry the parent's session id but live under a folder
    // named after it; the launches and the title are in the main file.
    expect(mainTranscriptFor(join(project, 'sess-1', 'subagents', 'agent-a1.jsonl'), 'sess-1')).toBe(main)
    expect(
      mainTranscriptFor(join(project, 'sess-1', 'subagents', 'workflows', 'wf_x', 'agent-a2.jsonl'), 'sess-1'),
    ).toBe(main)
  })

  it('falls back to the file it was given for a layout it does not recognise', () => {
    const odd = join(project, 'something-else.jsonl')
    expect(mainTranscriptFor(odd, 'sess-1')).toBe(odd)
  })
})

/**
 * Shapes taken from real Claude Code transcripts: the question and launch
 * records, the three places a task notification is written, and a tool result
 * that merely quotes one.
 */
const TS = '2026-10-15T06:00:00.000Z'
const at = Date.parse(TS)

const base = { sessionId: 's', timestamp: TS, isSidechain: false, cwd: 'D:\\GitSource\\TokenTrainer' }

function assistant(content: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ...base,
    type: 'assistant',
    message: { role: 'assistant', model: 'claude-opus-5', content, stop_reason: 'tool_use', usage: { output_tokens: 5 } },
    ...extra,
  })
}

function toolResult(toolUseId: string, toolUseResult: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ...base,
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
    toolUseResult,
    ...extra,
  })
}

const NOTIFICATION =
  '<task-notification>\n<task-id>bfh3nwqyg</task-id>\n<tool-use-id>toolu_bg</tool-use-id>\n<output-file>x</output-file>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>'

describe('parseClaudeSignals', () => {
  it('records a question to the user by its tool-use id', () => {
    const line = assistant([{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: {} }])
    expect(parseClaudeSignals(line)).toMatchObject({ sessionId: 's', asked: [{ id: 'toolu_ask', ts: at }] })
  })

  it('treats a plan waiting for approval as a question too', () => {
    const line = assistant([{ type: 'tool_use', id: 'toolu_plan', name: 'ExitPlanMode', input: {} }])
    expect(parseClaudeSignals(line)!.asked).toEqual([{ id: 'toolu_plan', ts: at }])
  })

  it('treats the desktop app’s "start this in its own session?" card as a question too', () => {
    // Offered with initiation "offer", the call waits on the user's pick; one
    // Claude proposes on its own, or the user asked for, comes back at once.
    const offer = assistant([
      { type: 'tool_use', id: 'toolu_offer', name: 'mcp__ccd_session__start_session', input: { initiation: 'offer' } },
    ])
    expect(parseClaudeSignals(offer)!.asked).toEqual([{ id: 'toolu_offer', ts: at }])
    for (const initiation of ['own_initiative', 'user_asked']) {
      const start = assistant([
        { type: 'tool_use', id: 'toolu_start', name: 'mcp__ccd_session__start_session', input: { initiation, context: 'fresh', background: 'x' } },
      ])
      expect(parseClaudeSignals(start)?.asked ?? []).toEqual([])
    }
    const fromProposal = assistant([
      { type: 'tool_use', id: 'toolu_go', name: 'mcp__ccd_session__start_session', input: { proposal_id: 'task_de6ee7fd' } },
    ])
    expect(parseClaudeSignals(fromProposal)?.asked ?? []).toEqual([])
    // The user's pick comes back as its result.
    const picked = toolResult('toolu_offer', undefined)
    expect(parseClaudeSignals(picked)!.answered).toEqual(['toolu_offer'])
  })

  it('reports which tool calls came back', () => {
    expect(parseClaudeSignals(toolResult('toolu_ask', { answers: {} }))!.answered).toEqual(['toolu_ask'])
  })

  it('records a background command by its tool-use id and task id', () => {
    // A command writes no transcript of its own, so nothing can show it alive.
    const line = toolResult('toolu_bg', { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bfh3nwqyg' })
    expect(parseClaudeSignals(line)!.launched).toEqual([
      { toolUseId: 'toolu_bg', taskId: 'bfh3nwqyg', liveKey: null, ts: at },
    ])
  })

  it('reads where a background command writes its output, from its own words only', () => {
    const launched = (text: string) =>
      parseClaudeSignals(
        toolResult(
          'toolu_bg',
          { stdout: '', stderr: '', backgroundTaskId: 'bfh3nwqyg' },
          { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bg', content: text }] } },
        ),
      )!.launched[0]!.output
    const file = 'C:\\Users\\u u\\AppData\\Local\\Temp\\claude\\x\\tasks\\bfh3nwqyg.output'
    expect(launched(`Command running in background with ID: bfh3nwqyg. Output is being written to: ${file}. You will be notified.`)).toBe(file)
    expect(
      launched(
        `Command did not complete within its 35s timeout and was moved to the background (ID: bfh3nwqyg). Output is being written to: ${file}. It is running now.`,
      ),
    ).toBe(file)
    // Another command's, or one over the network, is no file of this command's.
    expect(launched(`Output is being written to: ${file.replace('bfh3nwqyg', 'bother123')}.`)).toBeUndefined()
    expect(launched('Output is being written to: \\\\server\\share\\bfh3nwqyg.output.')).toBeUndefined()
  })

  it('records a background agent and a workflow, with where their own transcripts are', () => {
    const agent = toolResult('toolu_agent', { status: 'async_launched', agentId: 'a59cc9b60f68a4239', isAsync: true })
    const workflow = toolResult('toolu_wf', { status: 'async_launched', taskId: 'w7g2x4bkf', runId: 'wf_438be20e-b48' })
    expect(parseClaudeSignals(agent)!.launched).toEqual([
      { toolUseId: 'toolu_agent', taskId: 'a59cc9b60f68a4239', liveKey: 'agent:a59cc9b60f68a4239', ts: at },
    ])
    expect(parseClaudeSignals(workflow)!.launched).toEqual([
      { toolUseId: 'toolu_wf', taskId: 'w7g2x4bkf', liveKey: 'workflow:wf_438be20e-b48', ts: at },
    ])
  })

  it('records an agent sent back to work with a message as background work again', () => {
    // SendMessage to an agent that already finished starts it on another round;
    // that round reports back under the SendMessage call's own tool-use id.
    const line = toolResult('toolu_send', {
      success: true,
      message: 'Resuming agent ae3f354',
      resumedAgentId: 'ae3f35452a2adc3db',
      revivedAgentId: 'ae3f35452a2adc3db',
      pin: { id: 'ae3f35452a2adc3db', name: 'ae3f35452a2adc3db', ref: '681ebe' },
    })
    expect(parseClaudeSignals(line)!.launched).toEqual([
      { toolUseId: 'toolu_send', taskId: 'ae3f35452a2adc3db', liveKey: 'agent:ae3f35452a2adc3db', ts: at },
    ])
  })

  it('records a monitor as background work, alive while it reports events', () => {
    // A monitor watches something — a training log, say — and reports each
    // matching line as an event; only a notification with a status ends it.
    const launch = toolResult('toolu_mon', { taskId: 'bynprw3pw', timeoutMs: 1800000, persistent: false })
    expect(parseClaudeSignals(launch)!.launched).toEqual([
      { toolUseId: 'toolu_mon', taskId: 'bynprw3pw', liveKey: 'task:bynprw3pw', ts: at },
    ])

    const event =
      '<task-notification>\n<task-id>bynprw3pw</task-id>\n<summary>Monitor event: "END lines"</summary>\n<event>[16:55:33] END   runs_ablation exit=0 <status>x</status></event>\nIf this event is something the user would act on now, send a PushNotification.\n</task-notification>'
    const asPrompt = parseClaudeSignals(JSON.stringify({ ...base, type: 'user', message: { role: 'user', content: event } }))!
    expect(asPrompt.settled).toEqual([])
    expect(asPrompt.progressed).toEqual(['bynprw3pw'])
    const queued = parseClaudeSignals(JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: TS, sessionId: 's', content: event }))!
    expect(queued.progressed).toEqual(['bynprw3pw'])

    const ended = parseClaudeSignals(
      JSON.stringify({ ...base, type: 'user', message: { role: 'user', content: '<task-notification>\n<task-id>bynprw3pw</task-id>\n<status>completed</status>\n</task-notification>' } }),
    )!
    expect(ended.settled).toEqual(['bynprw3pw'])
    expect(ended.progressed).toEqual([])
  })

  it('does not count an agent that ran to completion in the foreground', () => {
    const line = toolResult('toolu_agent', { status: 'completed', agentId: 'a1' })
    expect(parseClaudeSignals(line)!.launched).toEqual([])
  })

  it('reads a task notification delivered as a new prompt', () => {
    const line = JSON.stringify({ ...base, type: 'user', message: { role: 'user', content: NOTIFICATION } })
    expect(parseClaudeSignals(line)!.settled).toEqual(['toolu_bg'])
  })

  it('settles by task id only a notification that names no tool call', () => {
    // A notification naming its tool call is that call's report alone: an agent
    // sent back to work keeps its task id, and the earlier round's report must
    // not settle the new one.
    const bare = NOTIFICATION.replace('<tool-use-id>toolu_bg</tool-use-id>\n', '')
    const line = JSON.stringify({ ...base, type: 'user', message: { role: 'user', content: bare } })
    expect(parseClaudeSignals(line)!.settled).toEqual(['bfh3nwqyg'])
  })

  it('reads a task notification queued while the model was busy', () => {
    const attachment = JSON.stringify({
      ...base,
      type: 'attachment',
      attachment: { type: 'queued_command', prompt: NOTIFICATION, commandMode: 'task-notification' },
    })
    const enqueue = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: TS, sessionId: 's', content: NOTIFICATION })
    expect(parseClaudeSignals(attachment)!.settled).toEqual(['toolu_bg'])
    expect(parseClaudeSignals(enqueue)!.settled).toEqual(['toolu_bg'])
  })

  it('counts a task stopped by hand as reported back', () => {
    // Stopping a task often writes no notification at all — on real
    // transcripts most of the launches that never heard back had been stopped.
    const line = toolResult('toolu_stop', {
      message: 'Successfully stopped task: b0kw8kpnu (npm run dev)',
      task_id: 'b0kw8kpnu',
      task_type: 'local_bash',
      command: 'npm run dev',
    })
    expect(parseClaudeSignals(line)!.settled).toEqual(['b0kw8kpnu'])
  })

  it('reads the desktop app’s end-of-turn box, and whether it asks something', () => {
    // The desktop app ends a turn with a "next step" box rather than an
    // AskUserQuestion. Its own result comes back at once, so the question is
    // not answered by that result — only by the user's next message.
    const withAsk = assistant([
      { type: 'tool_use', id: 'toolu_wrap', name: 'mcp__ccd_turn__wrap_up', input: { recap: 'done', ask: 'Ship it?', actions: [] } },
    ])
    const recapOnly = assistant([{ type: 'tool_use', id: 'toolu_wrap2', name: 'mcp__ccd_turn__wrap_up', input: { recap: 'done' } }])
    expect(parseClaudeSignals(withAsk)!.wrapUps).toEqual([{ id: 'toolu_wrap', ts: at, ask: true }])
    expect(parseClaudeSignals(recapOnly)!.wrapUps).toEqual([{ id: 'toolu_wrap2', ts: at, ask: false }])
    expect(parseClaudeSignals(withAsk)!.asked).toEqual([])
  })

  it('tells the user’s own reply apart from everything else that arrives as a prompt', () => {
    const prompt = (content: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ ...base, type: 'user', message: { role: 'user', content }, ...extra })
    expect(parseClaudeSignals(prompt('Fix orientation now', { origin: { kind: 'human' } }))!.humanPrompt).toBe(true)
    // Transcripts from before the origin field existed.
    expect(parseClaudeSignals(prompt('Fix orientation now'))!.humanPrompt).toBe(true)
    expect(parseClaudeSignals(prompt(NOTIFICATION, { origin: { kind: 'task-notification' } }))?.humanPrompt ?? false).toBe(false)
    expect(parseClaudeSignals(prompt('from a subagent', { origin: { kind: 'peer' } }))?.humanPrompt ?? false).toBe(false)
    expect(parseClaudeSignals(prompt([{ type: 'text', text: 'reminder' }], { isMeta: true }))?.humanPrompt ?? false).toBe(false)
    expect(parseClaudeSignals(toolResult('toolu_x', {}))!.humanPrompt).toBe(false)
  })

  it('counts the user’s message handed over mid-turn as their own reply', () => {
    // What the user sends while the model is still at work arrives as a queued
    // command, not as a user record.
    const queued = (prompt: unknown, commandMode: string, origin?: string) =>
      JSON.stringify({
        ...base,
        type: 'attachment',
        attachment: { type: 'queued_command', prompt, commandMode, ...(origin ? { origin: { kind: origin } } : {}) },
      })
    expect(parseClaudeSignals(queued('貼上的輸出', 'prompt', 'human'))!.humanPrompt).toBe(true)
    expect(parseClaudeSignals(queued([{ type: 'text', text: 'with an image' }], 'prompt', 'human'))!.humanPrompt).toBe(true)
    // Transcripts from before the origin field existed.
    expect(parseClaudeSignals(queued('older version', 'prompt'))!.humanPrompt).toBe(true)
    expect(parseClaudeSignals(queued('<agent-message from="x">hi</agent-message>', 'prompt', 'peer'))?.humanPrompt ?? false).toBe(false)
    expect(parseClaudeSignals(queued(NOTIFICATION, 'task-notification', 'task-notification'))!.humanPrompt).toBe(false)
  })

  it('ignores a tool result that only quotes a notification', () => {
    // Reading a log or a transcript puts this text inside a tool result; it is
    // not a task reporting back.
    const line = JSON.stringify({
      ...base,
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content: NOTIFICATION }] },
      toolUseResult: { stdout: NOTIFICATION },
    })
    expect(parseClaudeSignals(line)!.settled).toEqual([])
  })

  it('ignores a subagent’s questions and prompts', () => {
    // A subagent cannot ask the user anything, and its prompt is the main
    // conversation's, not the user's reply.
    const line = assistant([{ type: 'tool_use', id: 'toolu_x', name: 'AskUserQuestion', input: {} }], { isSidechain: true })
    expect(parseClaudeSignals(line)).toBeNull()
    const prompt = JSON.stringify({ ...base, isSidechain: true, type: 'user', message: { role: 'user', content: 'Build the logo job' } })
    expect(parseClaudeSignals(prompt)).toBeNull()
    const result = JSON.stringify({
      ...base,
      isSidechain: true,
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content: 'file text' }] },
      toolUseResult: { type: 'text' },
    })
    expect(parseClaudeSignals(result)?.answered ?? []).toEqual([])
  })

  describe('a background agent’s own background work', () => {
    // A background agent can end its round with a command or a monitor still
    // going: it reports back, and the work wakes it up again later. Its records
    // carry no toolUseResult for these; the result's text is all there is.
    // Shapes from real subagent transcripts.
    const sub = (content: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ ...base, isSidechain: true, agentId: 'a7e58ad1caa771256', type: 'user', message: { role: 'user', content }, ...extra })
    const result = (toolUseId: string, content: unknown, extra: Record<string, unknown> = {}) =>
      sub([{ type: 'tool_result', tool_use_id: toolUseId, content, ...extra }])

    it('ignores its questions and prompts', () => {
      const ask = assistant([{ type: 'tool_use', id: 'toolu_x', name: 'AskUserQuestion', input: {} }], { isSidechain: true })
      expect(parseAgentWorkSignals(ask)).toBeNull()
      expect(parseAgentWorkSignals(sub('Build the logo job'))).toBeNull()
    })

    it('records a command it started in the background', () => {
      const line = result(
        'toolu_sub_bg',
        'Command running in background with ID: b8fhd0c0o. Output is being written to: C:\\Users\\u\\AppData\\Local\\Temp\\claude\\x\\tasks\\b8fhd0c0o.output. You will be notified when it completes.',
      )
      expect(parseAgentWorkSignals(line)!.launched).toEqual([
        {
          toolUseId: 'toolu_sub_bg',
          taskId: 'b8fhd0c0o',
          liveKey: null,
          ts: at,
          output: 'C:\\Users\\u\\AppData\\Local\\Temp\\claude\\x\\tasks\\b8fhd0c0o.output',
        },
      ])
    })

    it('records a monitor it started, alive while it reports events', () => {
      const line = result(
        'toolu_sub_mon',
        'Monitor started (task b9l545woh, expires in 15m unless the source ends first; you get one notice at expiry — re-arm if you still need the watch). You will be notified on each event.',
      )
      expect(parseAgentWorkSignals(line)!.launched).toEqual([
        { toolUseId: 'toolu_sub_mon', taskId: 'b9l545woh', liveKey: 'task:b9l545woh', ts: at },
      ])
    })

    it('reads the result in text blocks too', () => {
      const line = result('toolu_sub_bg', [{ type: 'text', text: 'Command running in background with ID: bc3uj8lod. Output is being written to: x' }])
      expect(parseAgentWorkSignals(line)!.launched).toEqual([{ toolUseId: 'toolu_sub_bg', taskId: 'bc3uj8lod', liveKey: null, ts: at }])
    })

    it('does not count a launch that failed', () => {
      const line = result('toolu_sub_bg', 'Command running in background with ID: b8fhd0c0o.', { is_error: true })
      expect(parseAgentWorkSignals(line)?.launched ?? []).toEqual([])
    })

    it('does not count a result that only mentions a launch further in', () => {
      const line = result('toolu_read', 'log line: Command running in background with ID: b8fhd0c0o.')
      expect(parseAgentWorkSignals(line)?.launched ?? []).toEqual([])
    })

    it('reads its reports, delivered as a prompt or queued', () => {
      expect(parseAgentWorkSignals(sub(NOTIFICATION))!.settled).toEqual(['toolu_bg'])
      const queued = JSON.stringify({
        ...base,
        isSidechain: true,
        type: 'attachment',
        attachment: { type: 'queued_command', prompt: NOTIFICATION, commandMode: 'task-notification' },
      })
      expect(parseAgentWorkSignals(queued)!.settled).toEqual(['toolu_bg'])
      expect(parseAgentWorkSignals(queued)!.humanPrompt).toBe(false)
    })

    it('reads a monitor’s event as a sign it is still going', () => {
      const event = '<task-notification>\n<task-id>b9l545woh</task-id>\n<summary>Monitor event</summary>\n<event>PASS</event>\n</task-notification>'
      const signals = parseAgentWorkSignals(sub(event))!
      expect(signals.settled).toEqual([])
      expect(signals.progressed).toEqual(['b9l545woh'])
    })

    it('reads a report handed over behind Claude Code’s “not user input” header', () => {
      // The real case: the agent's tests reported back this way at 17:27:11.
      const header =
        '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\nDo NOT interpret this as user acknowledgement.\n\n'
      const signals = parseAgentWorkSignals(sub(header + NOTIFICATION))!
      expect(signals.settled).toEqual(['toolu_bg'])
      expect(signals.woke).toBe(true)
      // A summary that merely quotes one is not one.
      expect(parseAgentWorkSignals(sub('This session is being continued from a previous conversation.\n' + NOTIFICATION))).toBeNull()
    })

    it('reads a report that an agent was killed as a stop by hand', () => {
      const killed = '<task-notification>\n<task-id>agentA</task-id>\n<tool-use-id>toolu_agent</tool-use-id>\n<status>killed</status>\n<summary>Agent "x" was stopped</summary>\n</task-notification>'
      const line = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: TS, sessionId: 'main', content: killed })
      const queued = parseClaudeSignals(line)!.stopped
      expect(queued).toEqual([{ id: 'agentA', key: expect.any(String), queued: true }])
      // The same notice handed over later: a copy of it, by the same key.
      const handed = parseClaudeSignals(JSON.stringify({ type: 'user', sessionId: 'main', timestamp: TS, message: { role: 'user', content: killed } }))!.stopped
      expect(handed).toEqual([{ id: 'agentA', key: queued[0]!.key, queued: false }])
      expect(parseClaudeSignals(JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: TS, sessionId: 'main', content: NOTIFICATION }))!.stopped).toEqual([])
    })

    it('reads each TaskStop as a stop of its own', () => {
      const stop = { message: 'Successfully stopped task: agentA (x)', task_id: 'agentA', task_type: 'local_agent', command: 'x' }
      const line = JSON.stringify({ type: 'user', sessionId: 'main', timestamp: TS, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_stop', content: 'stopped' }] }, toolUseResult: stop })
      expect(parseClaudeSignals(line)!.stopped).toEqual([{ id: 'agentA', key: 'TaskStop', queued: true }])
    })

    it('reads a report of its own work as waking it up', () => {
      expect(parseAgentWorkSignals(sub(NOTIFICATION))!.woke).toBe(true)
      const launch = result('toolu_sub_bg', 'Command running in background with ID: b8fhd0c0o. Output x')
      expect(parseAgentWorkSignals(launch)!.woke).toBe(false)
    })

    it('reads a launch it records the structured way too', () => {
      // Should the agent's records carry toolUseResult, as the main transcript's do.
      const line = sub([{ type: 'tool_result', tool_use_id: 'toolu_sub_bg', content: 'started' }], {
        toolUseResult: { stdout: '', stderr: '', backgroundTaskId: 'bfh3nwqyg' },
      })
      expect(parseAgentWorkSignals(line)!.launched).toEqual([{ toolUseId: 'toolu_sub_bg', taskId: 'bfh3nwqyg', liveKey: null, ts: at }])
    })

    it('does not take a command printing task details for a stop', () => {
      const printed = JSON.stringify({ task_id: 'b8fhd0c0o', task_type: 'local_bash', status: 'running' })
      expect(parseAgentWorkSignals(result('toolu_cat', printed))).toBeNull()
    })

    it('counts one it stopped by hand as reported back', () => {
      const stop = JSON.stringify({
        message: 'Successfully stopped task: b8fhd0c0o (npm test)',
        task_id: 'b8fhd0c0o',
        task_type: 'local_bash',
        command: 'npm test',
      })
      expect(parseAgentWorkSignals(result('toolu_stop', stop))!.settled).toEqual(['b8fhd0c0o'])
    })
  })

  it('returns null for a record that carries none of this', () => {
    expect(parseClaudeSignals(JSON.stringify({ type: 'custom-title', sessionId: 's', customTitle: 't' }))).toBeNull()
    expect(parseClaudeSignals('not json')).toBeNull()
  })
})

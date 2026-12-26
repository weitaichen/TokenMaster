import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { desktopSessionReader, sideSessionReader } from '../src/sources/claude-side-sessions.js'

/**
 * The desktop app keeps one file per conversation, shaped like this (4.4212):
 * its own `local_` id is the file's name, `cliSessionId` is the transcript it
 * writes, and a session it started for another names that one in `spawnedFrom`.
 */
const spawned = (parent: string, extra: Record<string, unknown> = {}) => ({
  sessionId: `local_${parent}`,
  taskId: 'task_ec502ce6',
  title: 'check compatibility',
  sideSession: true,
  sharedFolder: true,
  name: 'check-compat',
  ...extra,
})

describe('sideSessionReader', () => {
  let root: string
  let folder: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'tt-side-'))
    folder = join(root, 'account', 'org')
    await mkdir(folder, { recursive: true })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const store = (id: string, body: Record<string, unknown>) =>
    writeFile(join(folder, `local_${id}.json`), JSON.stringify(body), 'utf8')

  it('finds the sessions a conversation started, by the ids its transcripts carry', async () => {
    await store('parent', { cliSessionId: 'cli-parent', title: 'Parent' })
    await store('child', { cliSessionId: 'cli-child', spawnedFrom: spawned('parent') })
    await store('other', { cliSessionId: 'cli-other' })
    expect(await sideSessionReader(root)()).toEqual(new Map([['cli-parent', ['cli-child']]]))
  })

  it('lists every session a conversation started', async () => {
    await store('parent', { cliSessionId: 'cli-parent' })
    await store('a', { cliSessionId: 'cli-a', spawnedFrom: spawned('parent') })
    await store('b', { cliSessionId: 'cli-b', spawnedFrom: spawned('parent') })
    const links = await sideSessionReader(root)()
    expect([...links.get('cli-parent')!].sort()).toEqual(['cli-a', 'cli-b'])
  })

  it('leaves out what the conversation is not waiting on', async () => {
    await store('parent', { cliSessionId: 'cli-parent' })
    // The user's own fork, and work handed over for good.
    await store('fork', { cliSessionId: 'cli-fork', spawnedFrom: spawned('parent', { userFork: true }) })
    await store('handed', { cliSessionId: 'cli-handed', spawnedFrom: spawned('parent', { handOff: true }) })
    // Cut loose from its parent, archived, or a plain task card's session.
    await store('detached', { cliSessionId: 'cli-detached', lineageDetached: true, spawnedFrom: spawned('parent') })
    await store('archived', { cliSessionId: 'cli-archived', isArchived: true, spawnedFrom: spawned('parent') })
    await store('card', { cliSessionId: 'cli-card', spawnedFrom: { sessionId: 'local_parent', taskId: 'task_1' } })
    expect(await sideSessionReader(root)()).toEqual(new Map())
  })

  it('skips a link it cannot follow', async () => {
    await store('orphan', { cliSessionId: 'cli-orphan', spawnedFrom: spawned('deleted') })
    await store('parent', { cliSessionId: 'cli-parent' })
    await store('new', { spawnedFrom: spawned('parent') })
    await store('unstarted', { cliSessionId: null, spawnedFrom: spawned('parent') })
    expect(await sideSessionReader(root)()).toEqual(new Map())
  })

  it('finds nothing when the desktop app was never installed', async () => {
    expect(await sideSessionReader(join(root, 'missing'))()).toEqual(new Map())
    expect(await sideSessionReader(null)()).toEqual(new Map())
  })

  it('follows changes, and keeps the last good reading of a file being rewritten', async () => {
    const read = sideSessionReader(root)
    const childFile = join(folder, 'local_child.json')
    const at = (seconds: number) => new Date(1_790_000_000_000 + seconds * 1000)

    await store('parent', { cliSessionId: 'cli-parent' })
    await store('child', { cliSessionId: 'cli-child', spawnedFrom: spawned('parent') })
    await utimes(childFile, at(0), at(0))
    expect(await read()).toEqual(new Map([['cli-parent', ['cli-child']]]))

    await writeFile(childFile, '{"cliSessionId":"cli-chi', 'utf8')
    await utimes(childFile, at(1), at(1))
    expect(await read()).toEqual(new Map([['cli-parent', ['cli-child']]]))

    await store('child', { cliSessionId: 'cli-child', isArchived: true, spawnedFrom: spawned('parent') })
    await utimes(childFile, at(2), at(2))
    expect(await read()).toEqual(new Map())

    await store('child', { cliSessionId: 'cli-child', spawnedFrom: spawned('parent') })
    await utimes(childFile, at(3), at(3))
    expect(await read()).toEqual(new Map([['cli-parent', ['cli-child']]]))

    await rm(childFile)
    expect(await read()).toEqual(new Map())
  })

  it('fails rather than forgets when a folder cannot be read', async () => {
    const read = sideSessionReader(folder)
    await store('parent', { cliSessionId: 'cli-parent' })
    await store('child', { cliSessionId: 'cli-child', spawnedFrom: spawned('parent') })
    const links = new Map([['cli-parent', ['cli-child']]])
    expect(await read()).toEqual(links)

    // Reading a file as a folder fails, where a folder that has simply gone does not.
    await rename(folder, `${folder}-moved`)
    await writeFile(folder, '', 'utf8')
    await expect(read()).rejects.toThrow()

    await rm(folder)
    await rename(`${folder}-moved`, folder)
    expect(await read()).toEqual(links)
  })

  it('forgets a folder that has gone', async () => {
    const read = sideSessionReader(root)
    await store('parent', { cliSessionId: 'cli-parent' })
    await store('child', { cliSessionId: 'cli-child', spawnedFrom: spawned('parent') })
    expect(await read()).toEqual(new Map([['cli-parent', ['cli-child']]]))

    await rm(folder, { recursive: true })
    expect(await read()).toEqual(new Map())
  })

  it('knows which transcripts are the app\'s own conversations, earlier transcripts included', async () => {
    await store('a', { cliSessionId: 'cli-a', priorCliSessionIds: ['cli-a-before'] })
    await store('b', { cliSessionId: 'cli-b' })
    expect((await desktopSessionReader(root)()).known).toEqual(new Set(['cli-a', 'cli-a-before', 'cli-b']))
  })

  it('tells which message the app says leaves the user something to do', async () => {
    const summary = (over: Record<string, unknown> = {}) => ({
      postTurnSummary: { status_category: 'blocked', status_detail: 'd', needs_action: 'Send the first test?', summarizes_uuid: 'msg-1', ...over },
    })
    await store('asks', { cliSessionId: 'cli-asks', ...summary() })
    await store('done', { cliSessionId: 'cli-done', ...summary({ status_category: 'completed' }) })
    await store('nothing', { cliSessionId: 'cli-nothing', ...summary({ needs_action: '' }) })
    await store('none', { cliSessionId: 'cli-none' })
    expect((await desktopSessionReader(root)()).needsUser).toEqual(new Map([['cli-asks', 'msg-1']]))
  })

  it('counts only a question or a decision, not work to go and do first', async () => {
    // The user's call (2026-12-15): a turn that asks something waits on an
    // answer; one that sends them off to run a test on site and report back is
    // done until they do. What the app writes as needed, from real summaries.
    const needing = (needs_action: string) => ({
      postTurnSummary: { status_category: 'blocked', status_detail: 'd', needs_action, summarizes_uuid: 'msg-1' },
    })
    const asks = {
      q1: 'confirm: delete ~/Downloads/archive.zip?',
      q2: '順帶一提：昨天那筆紀錄裡有錯字。要我改寫成修正後的版本嗎？',
      q3: 'decide: section label name, omitted rows OK?, add the old link back?',
      q4: '請確認匯出要用 CSV、JSON 還是 XML；並提供每頁筆數',
      q5: 'pick execution mode: do all tasks then review once (recommended), or independent review per task',
      q6: 'Choose which branch to port first',
      q7: '要我直接改嗎',
      q8: 'Please choose a deployment target',
      q9: 'Which target should I use? The default is staging.',
      q10: 'Please tell me which deployment target to use',
      q11: '告訴我要用哪個分支',
      q12: '是否要把這個修正也移植到 2.0',
    }
    const tasks = {
      t1: 'run tools/Test-Printer on site and send the PrinterTest_*.txt file',
      t2: '在實機照上一則的測試步驟驗過，再告訴我合併 MR !12',
      t3: 'run `hostname -I` in the device terminal and send me the printed IP',
      t4: '在客戶機執行上方 PowerShell 掃描指令，把輸出貼回來',
      t5: '執行 `npx vercel@64.3.1 login`，在瀏覽器完成登入後告訴 agent',
      t6: 'Reply to the customer with the log from the device',
    }
    for (const [name, need] of Object.entries({ ...asks, ...tasks })) await store(name, { cliSessionId: `cli-${name}`, ...needing(need) })
    const needsUser = (await desktopSessionReader(root)()).needsUser
    expect([...needsUser.keys()].sort()).toEqual(Object.keys(asks).map((name) => `cli-${name}`).sort())
  })

  describe('deleted conversations', () => {
    // The app removes a deleted conversation's file and leaves `deleted_<id>`
    // beside it, named by its own id, holding the time.
    const tombstone = (name: string) => writeFile(join(folder, `deleted_${name}`), '1793939545350', 'utf8')

    it('names a conversation deleted after it was seen, by its transcript id', async () => {
      const read = desktopSessionReader(root)
      await store('gone', { cliSessionId: 'cli-gone' })
      await store('kept', { cliSessionId: 'cli-kept' })
      expect((await read()).deleted).toEqual(new Set())

      await rm(join(folder, 'local_gone.json'))
      await tombstone('gone')
      expect((await read()).deleted).toEqual(new Set(['gone', 'cli-gone']))
    })

    it('takes a tombstone naming a transcript id as it is', async () => {
      await tombstone('cli-direct')
      expect((await desktopSessionReader(root)()).deleted).toEqual(new Set(['cli-direct']))
    })

    it('does not take a conversation that merely went missing for deleted', async () => {
      const read = desktopSessionReader(root)
      await store('moved', { cliSessionId: 'cli-moved' })
      await read()
      await rm(join(folder, 'local_moved.json'))
      expect((await read()).deleted).toEqual(new Set())
    })

    it('forgets the deletion when the app takes it back', async () => {
      const read = desktopSessionReader(root)
      await store('back', { cliSessionId: 'cli-back' })
      await read()
      await tombstone('back')
      expect((await read()).deleted.has('cli-back')).toBe(true)
      await rm(join(folder, 'deleted_back'))
      expect((await read()).deleted.has('cli-back')).toBe(false)
    })
  })

  it('reads an unchanged file once', async () => {
    const read = sideSessionReader(root)
    const childFile = join(folder, 'local_child.json')
    const when = new Date(1_790_000_000_000)

    await store('parent', { cliSessionId: 'cli-parent' })
    await store('child', { cliSessionId: 'cli-child', spawnedFrom: spawned('parent') })
    await utimes(childFile, when, when)
    await read()

    // Same timestamp, different content: only a re-read could notice.
    await store('child', { cliSessionId: 'cli-child', isArchived: true, spawnedFrom: spawned('parent') })
    await utimes(childFile, when, when)
    expect(await read()).toEqual(new Map([['cli-parent', ['cli-child']]]))
  })
})

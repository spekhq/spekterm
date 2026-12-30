import '../../scripts/lib/test-tmp.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

import { configureAgentEvents, isBackgroundWork, prepareEventInjection } from './agent-events'
import { attentionProjection } from './wait-attention'
import {
  activeWaitSessions,
  backgroundOf,
  clearWait,
  dismissRequest,
  forgetRequests,
  heldTaskOf,
  lastTranscriptPathOf,
  markAnswered,
  openRequestsOf,
  refreshWait,
  releaseAnswered,
  resetTasks,
  observeWaits,
  pendingRequestOf,
  subscribeWait,
  TASK_TABLE_LIMIT,
  taskTableSizeOf,
  waitStateOf,
  type WaitSnapshot,
} from './agent-wait'

const bases: string[] = []
after(() => {
  for (const base of bases) fs.rmSync(base, { recursive: true, force: true })
})

function configure(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-wait-'))
  bases.push(base)
  configureAgentEvents(base)
  return base
}

/** 寫一則事件到該 session 的落點 —— 模擬注入的 hook。 */
function fire(base: string, sessionId: string, body: Record<string, unknown>): void {
  const dir = path.join(base, 'agent-events', sessionId)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${process.hrtime.bigint()}-x.json`)
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(body))
  fs.renameSync(`${file}.tmp`, file)
}

async function waitFor(label: string, predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail(`timed out waiting for: ${label}`)
}

describe('單一 drainer', () => {
  it('兩個訂閱者同時存在時事件不遺失', async () => {
    // 事件是**讀完即刪**的串流。兩個消費者各自 drain 同一個目錄會互相偷事件 ——
    // 而那正是 `agent-event-bridge` 的「事件的寫入與讀取不得遺失事件」要擋的。
    const base = configure()
    const sessionId = 'S1'
    prepareEventInjection(sessionId, true)

    const seenA: string[] = []
    const seenB: string[] = []
    const offA = subscribeWait(sessionId, (s) => {
      if (s.count > 0) seenA.push(s.state)
    })
    const offB = subscribeWait(sessionId, (s) => {
      if (s.count > 0) seenB.push(s.state)
    })

    assert.equal(activeWaitSessions(), 1, '兩個訂閱者只能有一個計時器')

    fire(base, sessionId, { hook_event_name: 'SessionStart' })
    await waitFor('兩個訂閱者都收到', () => seenA.length > 0 && seenB.length > 0)
    assert.deepEqual(seenA, seenB)

    offA()
    offB()
    clearWait(sessionId)
  })

  it('訂閱者全部離開後，該 session 的等待狀態仍保留', async () => {
    const base = configure()
    const sessionId = 'S2'
    prepareEventInjection(sessionId, true)

    const off = subscribeWait(sessionId, () => undefined)
    fire(base, sessionId, { hook_event_name: 'SessionStart' })
    await waitFor('狀態成為 ready', () => waitStateOf(sessionId) === 'ready')

    off()
    assert.equal(activeWaitSessions(), 0, '沒有訂閱者時不該還在輪詢')
    // **狀態屬於 session，不屬於訂閱。** 切走再切回不該退回未知 ——
    // 而重建它所需的事件早已被讀走刪掉。
    assert.equal(waitStateOf(sessionId), 'ready')

    clearWait(sessionId)
    assert.equal(waitStateOf(sessionId), 'unknown')
  })

  it('沒有人在看的 session 也求得出等待狀態', async () => {
    // 這是整個解耦的理由：預填要等 `ready`，而它發生在使用者還沒打開對話 view 的時候。
    const base = configure()
    const sessionId = 'S3'
    prepareEventInjection(sessionId, true)

    const off = subscribeWait(sessionId, () => undefined)
    fire(base, sessionId, { hook_event_name: 'SessionStart' })
    await waitFor('無觀察者仍求得出', () => waitStateOf(sessionId) === 'ready')
    off()
    clearWait(sessionId)
  })
})

describe('the last reported transcript location (session-hibernation)', () => {
  it('is kept per session after the event that carried it was consumed, and cleared with the session', async () => {
    // Every running claude session is drained whether or not its conversation view is open; a
    // relocation consumed with no view open must still be found by a view opened later.
    const base = configure()
    const sessionId = 'T1'
    prepareEventInjection(sessionId, true)
    const off = subscribeWait(sessionId, () => undefined)
    fire(base, sessionId, { hook_event_name: 'SessionStart', transcript_path: '/x/relocated.jsonl' })
    await waitFor('relocation recorded', () => lastTranscriptPathOf(sessionId) === '/x/relocated.jsonl')
    off()
    assert.equal(lastTranscriptPathOf(sessionId), '/x/relocated.jsonl', 'kept after the subscription ended')
    clearWait(sessionId)
    assert.equal(lastTranscriptPathOf(sessionId), null)
  })
})

describe('turn and choice reports (remote-notifications)', () => {
  it('a turn that starts and ends in one batch reports turnEnded, though the state stays ready', async () => {
    const base = configure()
    const sessionId = 'T1'
    prepareEventInjection(sessionId, true)
    const batches: WaitSnapshot[] = []
    const off = subscribeWait(sessionId, (s) => {
      if (s.count > 0) batches.push(s)
    })
    fire(base, sessionId, { hook_event_name: 'SessionStart' })
    await waitFor('ready', () => waitStateOf(sessionId) === 'ready')
    fire(base, sessionId, { hook_event_name: 'PreToolUse', tool_name: 'Bash' })
    fire(base, sessionId, { hook_event_name: 'Stop' })
    await waitFor('the turn batch', () => batches.some((b) => b.turnEnded))
    const turn = batches.find((b) => b.turnEnded)
    assert.equal(turn?.state, 'ready')
    off()
    clearWait(sessionId)
  })

  it('an answered prompt followed by another in one batch raises the second as a choice', async () => {
    const base = configure()
    const sessionId = 'T2'
    prepareEventInjection(sessionId, true)
    const batches: WaitSnapshot[] = []
    const off = subscribeWait(sessionId, (s) => {
      if (s.count > 0) batches.push(s)
    })
    fire(base, sessionId, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'e1', tool_input: { file_path: 'a' } })
    fire(base, sessionId, { hook_event_name: 'PermissionRequest', tool_name: 'Edit', tool_input: { file_path: 'a' } })
    await waitFor('first prompt', () => waitStateOf(sessionId) === 'awaiting-choice')
    fire(base, sessionId, { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: 'e1', tool_input: { file_path: 'a' } })
    fire(base, sessionId, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'b1', tool_input: { command: 'ls' } })
    fire(base, sessionId, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } })
    await waitFor('second prompt', () => batches.some((b) => b.choicesRaised.some((c) => c.tool === 'Bash')))
    assert.deepEqual(batches.at(-1)?.choicesRaised, [{ tool: 'Bash', arg: 'ls' }])
    assert.equal(batches.at(-1)?.state, 'awaiting-choice')
    off()
    clearWait(sessionId)
  })

  it('the notification for a prompt raises no choice of its own', async () => {
    const base = configure()
    const sessionId = 'T3'
    prepareEventInjection(sessionId, true)
    const batches: WaitSnapshot[] = []
    const off = subscribeWait(sessionId, (s) => {
      if (s.count > 0) batches.push(s)
    })
    fire(base, sessionId, { hook_event_name: 'Notification', notification_type: 'permission_prompt' })
    await waitFor('the batch', () => batches.length > 0)
    assert.equal(batches[0].state, 'awaiting-choice')
    assert.deepEqual(batches[0].choicesRaised, [])
    off()
    clearWait(sessionId)
  })

  it('a process-wide observer sees a session that has no remote subscriber', async () => {
    const base = configure()
    const sessionId = 'T4'
    prepareEventInjection(sessionId, true)
    const seen: { sessionId: string; previous: string; state: string }[] = []
    const stopObserving = observeWaits((id, snapshot, previous) => {
      if (snapshot.count > 0) seen.push({ sessionId: id, previous, state: snapshot.state })
    })
    // Some other subscriber keeps the session drained (the hibernation tracker does, in the app).
    const off = subscribeWait(sessionId, () => undefined)
    fire(base, sessionId, { hook_event_name: 'SessionStart' })
    await waitFor('observed', () => seen.length > 0)
    assert.deepEqual(seen[0], { sessionId, previous: 'unknown', state: 'ready' })
    stopObserving()
    off()
    clearWait(sessionId)
  })
})

describe('the pending request (agent-event-bridge)', () => {
  it('still names the tool after ticks that found nothing, for a view opened later', async () => {
    const base = configure()
    const sessionId = 'P1'
    prepareEventInjection(sessionId, true)
    let ticks = 0
    const off = subscribeWait(sessionId, () => {
      ticks += 1
    })
    // A failed assertion must not leave the tick's interval running: it keeps the test process alive.
    try {
      fire(base, sessionId, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } })
      await waitFor('the request', () => waitStateOf(sessionId) === 'awaiting-choice')
      const seen = ticks
      await waitFor('two more ticks with no event', () => ticks >= seen + 2)
      // What `conversation-follow` hands a view that opens now.
      assert.deepEqual(pendingRequestOf(sessionId), { tool: 'Bash', arg: 'ls' })
      fire(base, sessionId, { hook_event_name: 'Notification', notification_type: 'permission_prompt' })
      const after = ticks
      await waitFor('the notice drained', () => ticks > after + 1)
      assert.deepEqual(pendingRequestOf(sessionId), { tool: 'Bash', arg: 'ls' })
    } finally {
      off()
      clearWait(sessionId)
    }
  })
})

describe('on-demand refresh, answers and dismissal (remote-prompts-attachments-rename D4)', () => {
  it('refreshWait drains now, once, and its batch reaches subscribers and observers', async () => {
    const base = configure()
    const sessionId = 'R1'
    prepareEventInjection(sessionId, true)
    const seen: WaitSnapshot[] = []
    const observed: string[] = []
    const off = subscribeWait(sessionId, (s) => {
      if (s.count > 0) seen.push(s)
    })
    const offObserver = observeWaits((id, s) => {
      if (id === sessionId && s.count > 0) observed.push(s.state)
    })
    try {
      fire(base, sessionId, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't', tool_input: { command: 'ls' } })
      fire(base, sessionId, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } })
      const snapshot = refreshWait(sessionId)
      assert.equal(snapshot.count, 2, 'drained at once, not on the next tick')
      assert.equal(snapshot.state, 'awaiting-choice')
      assert.equal(seen.length, 1)
      assert.deepEqual(observed, ['awaiting-choice'])
      assert.equal(refreshWait(sessionId).count, 0, 'nothing is read twice')
    } finally {
      off()
      offObserver()
      clearWait(sessionId)
    }
  })

  it('a session with no timer is not drained', () => {
    const base = configure()
    fire(base, 'R2', { hook_event_name: 'Stop' })
    assert.equal(refreshWait('R2').count, 0)
    assert.equal(fs.readdirSync(path.join(base, 'agent-events', 'R2')).length, 1)
  })

  it('markAnswered records the first answer only and tells subscribers', async () => {
    const base = configure()
    const sessionId = 'R3'
    prepareEventInjection(sessionId, true)
    let pokes = 0
    const off = subscribeWait(sessionId, (s) => {
      if (s.count === 0) pokes += 1
    })
    try {
      fire(base, sessionId, { hook_event_name: 'PermissionRequest', tool_name: 'Bash' })
      refreshWait(sessionId)
      const [request] = openRequestsOf(sessionId)
      const before = pokes
      assert.equal(markAnswered(sessionId, request.id, 5), true)
      assert.equal(markAnswered(sessionId, request.id, 9), true)
      assert.equal(openRequestsOf(sessionId)[0].answeredAt, 5)
      assert.ok(pokes > before)
      assert.equal(markAnswered(sessionId, 'gone', 1), false)
      // A denial that left the prompt open: unanswered again, and the followers are told.
      const answered = pokes
      assert.equal(releaseAnswered(sessionId, request.id), true)
      assert.equal(openRequestsOf(sessionId)[0].answeredAt, null)
      assert.ok(pokes > answered, 'releasing the mark notifies subscribers')
      assert.equal(releaseAnswered(sessionId, 'gone'), false)
    } finally {
      off()
      clearWait(sessionId)
    }
  })

  it('dismissing the agent\'s own request makes it ready; a subagent\'s leaves the state alone', () => {
    const base = configure()
    const sessionId = 'R4'
    prepareEventInjection(sessionId, true)
    const off = subscribeWait(sessionId, () => undefined)
    try {
      fire(base, sessionId, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'a', tool_input: { command: 'x' } })
      fire(base, sessionId, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'x' } })
      refreshWait(sessionId)
      assert.equal(dismissRequest(sessionId, openRequestsOf(sessionId)[0].id), true)
      assert.equal(waitStateOf(sessionId), 'ready')
      assert.equal(openRequestsOf(sessionId).length, 0)

      fire(base, sessionId, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'b', agent_id: 'sub', tool_input: { command: 'y' } })
      fire(base, sessionId, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', agent_id: 'sub', tool_input: { command: 'y' } })
      refreshWait(sessionId)
      assert.equal(dismissRequest(sessionId, openRequestsOf(sessionId)[0].id), true)
      assert.equal(waitStateOf(sessionId), 'busy', 'the base state the subagent\'s start left')
    } finally {
      off()
      clearWait(sessionId)
    }
  })
})

describe('idle with background work (`idle-with-background-work`)', () => {
  it('hibernation clears it: after clearWait and a wake the session is idle until the agent reports work again', async () => {
    // Control: keep `background` across clearWait → the post-wake assertion goes red.
    const base = configure()
    const sessionId = 'BG1'
    prepareEventInjection(sessionId, true)
    const project = () =>
      attentionProjection({
        running: () => [sessionId],
        wait: waitStateOf,
        inTurn: () => false,
        seen: () => true,
        requestTimes: () => [],
        lastKeystroke: () => null,
        background: (id) => backgroundOf(id).some(isBackgroundWork),
      })[0]?.attention
    // A failed assertion must not leave a drain's timer running: the run would never end.
    let off = subscribeWait(sessionId, () => {})
    try {
      fire(base, sessionId, {
        hook_event_name: 'Stop',
        background_tasks: [{ id: 'sh1', type: 'shell', status: 'running', command: 'npm run dev' }],
      })
      await waitFor('the shell is held', () => backgroundOf(sessionId).length === 1)
      assert.equal(project(), 'idleBackground')
      off()
      clearWait(sessionId)
      // The wake: a fresh drain over a prepared drop point, with only the agent's start reported.
      prepareEventInjection(sessionId, true)
      off = subscribeWait(sessionId, () => {})
      fire(base, sessionId, { hook_event_name: 'SessionStart', source: 'resume' })
      await waitFor('the start is read', () => waitStateOf(sessionId) === 'ready')
      assert.equal(project(), 'idle')
    } finally {
      off()
      clearWait(sessionId)
    }
  })
})

describe('where held background tasks are (`remote-background-task-detail` D1)', () => {
  const T1 = '/home/me/.claude/projects/-home-me-repo/11111111-aaaa.jsonl'
  const T2 = '/home/me/.claude/projects/-home-me-repo/22222222-bbbb.jsonl'
  const TASKS = '/tmp/claude-1000/-home-me-repo/11111111-aaaa/tasks'
  const sub = (t: string, id: string) => `${t.slice(0, -6)}/subagents/agent-${id}.jsonl`
  const shellPost = (id: string, transcript = T1) => ({
    hook_event_name: 'PostToolUse', transcript_path: transcript, tool_name: 'Bash',
    tool_response: { backgroundTaskId: id, backgroundOutputPath: `${TASKS}/${id}.output` },
  })
  const stop = (tasks: { id: string; type: string }[], transcript = T1) => ({
    hook_event_name: 'Stop', transcript_path: transcript,
    background_tasks: tasks.map((t) => ({ ...t, status: 'running' })),
  })
  const offs: (() => void)[] = []
  after(() => offs.forEach((off) => off()))
  /** A drained session: `refreshWait` reads events only for a subscribed one. */
  const session = (name: string): { base: string; id: string } => {
    const id = `tasks-${name}`
    const base = configure()
    offs.push(subscribeWait(id, () => {}))
    return { base, id }
  }

  it('a reported shell listed by a Stop is held with its location, and stays held after it leaves the list', () => {
    const { base, id } = session('shell')
    fire(base, id, shellPost('b1'))
    fire(base, id, stop([{ id: 'b1', type: 'shell' }]))
    refreshWait(id)
    assert.deepEqual(heldTaskOf(id, 'b1'), { kind: 'shell', location: `${TASKS}/b1.output` })
    fire(base, id, stop([]))
    refreshWait(id)
    assert.deepEqual(heldTaskOf(id, 'b1'), { kind: 'shell', location: `${TASKS}/b1.output` }, 'a finished task stays')
    clearWait(id)
  })

  it('a conversation start (/clear) keeps the table', () => {
    const { base, id } = session('clear')
    fire(base, id, shellPost('b1'))
    fire(base, id, stop([{ id: 'b1', type: 'shell' }]))
    refreshWait(id)
    fire(base, id, { hook_event_name: 'SessionStart', source: 'clear', transcript_path: T2 })
    refreshWait(id)
    assert.deepEqual(heldTaskOf(id, 'b1'), { kind: 'shell', location: `${TASKS}/b1.output` })
    clearWait(id)
  })

  it('an id reported but never listed is not held; neither is a monitor or an id outside the pattern', () => {
    const { base, id } = session('unlisted')
    fire(base, id, shellPost('b1'))
    fire(base, id, stop([{ id: 'm1', type: 'monitor' }]))
    refreshWait(id)
    assert.equal(heldTaskOf(id, 'b1'), null)
    assert.equal(heldTaskOf(id, 'm1'), null)
    assert.equal(heldTaskOf(id, '../b1'), null)
    clearWait(id)
  })

  it('a subagent: launch derives, its completion states and wins, a later derived one does not replace it', () => {
    const { base, id } = session('agent')
    fire(base, id, {
      hook_event_name: 'PostToolUse', transcript_path: T2, tool_name: 'Agent',
      tool_response: { isAsync: true, agentId: 'a1', outputFile: `${TASKS}/a1.output` },
    })
    fire(base, id, stop([{ id: 'a1', type: 'subagent' }], T2))
    refreshWait(id)
    assert.deepEqual(heldTaskOf(id, 'a1'), { kind: 'agent', location: sub(T2, 'a1') })
    const stated = '/home/me/.claude/projects/-home-me-repo/elsewhere/subagents/agent-a1.jsonl'
    fire(base, id, { hook_event_name: 'SubagentStop', transcript_path: T2, agent_id: 'a1', agent_transcript_path: stated })
    refreshWait(id)
    assert.deepEqual(heldTaskOf(id, 'a1'), { kind: 'agent', location: stated }, 'the stated transcript replaces the derived one')
    fire(base, id, { hook_event_name: 'PreToolUse', transcript_path: T1, agent_id: 'a1', tool_name: 'Read' })
    fire(base, id, stop([{ id: 'a1', type: 'subagent' }], T1))
    refreshWait(id)
    assert.deepEqual(heldTaskOf(id, 'a1'), { kind: 'agent', location: stated }, 'a derived location never replaces a stated one')
    clearWait(id)
  })

  it('a subagent listed and stopped within one drain is held (every listing of a batch counts)', () => {
    const { base, id } = session('one-batch')
    const stated = '/home/me/.claude/projects/-home-me-repo/x/subagents/agent-a5.jsonl'
    fire(base, id, stop([{ id: 'a5', type: 'subagent' }]))
    fire(base, id, { hook_event_name: 'SubagentStop', transcript_path: T1, agent_id: 'a5', agent_transcript_path: stated, background_tasks: [] })
    refreshWait(id)
    assert.deepEqual(heldTaskOf(id, 'a5'), { kind: 'agent', location: stated })
    clearWait(id)
  })

  it('a subagent sent to the background without a launch: from its own events, else from the listing', () => {
    const { base, id } = session('backgrounded')
    fire(base, id, { hook_event_name: 'PreToolUse', transcript_path: T1, agent_id: 'a2', tool_name: 'Read' })
    fire(base, id, stop([{ id: 'a2', type: 'subagent' }, { id: 'a3', type: 'subagent' }], T2))
    refreshWait(id)
    assert.deepEqual(heldTaskOf(id, 'a2'), { kind: 'agent', location: sub(T1, 'a2') }, 'its own event came first')
    assert.deepEqual(heldTaskOf(id, 'a3'), { kind: 'agent', location: sub(T2, 'a3') }, 'only the listing named it')
    clearWait(id)
  })

  it('a Monitor is located in the tasks directory known when reported, or the first reported after', () => {
    const before = session('monitor-before')
    fire(before.base, before.id, shellPost('b1'))
    fire(before.base, before.id, { hook_event_name: 'PostToolUse', transcript_path: T1, tool_name: 'Monitor', tool_response: { taskId: 'w1' } })
    fire(before.base, before.id, stop([{ id: 'w1', type: 'shell' }]))
    refreshWait(before.id)
    assert.deepEqual(heldTaskOf(before.id, 'w1'), { kind: 'shell', location: `${TASKS}/w1.output` })
    clearWait(before.id)

    const after = session('monitor-after')
    fire(after.base, after.id, { hook_event_name: 'PostToolUse', transcript_path: T1, tool_name: 'Monitor', tool_response: { taskId: 'w1' } })
    fire(after.base, after.id, stop([{ id: 'w1', type: 'shell' }]))
    refreshWait(after.id)
    assert.equal(heldTaskOf(after.id, 'w1'), null, 'no tasks directory known yet')
    fire(after.base, after.id, shellPost('b2'))
    refreshWait(after.id)
    assert.deepEqual(heldTaskOf(after.id, 'w1'), { kind: 'shell', location: `${TASKS}/w1.output` })
    clearWait(after.id)
  })

  it('the bound never drops a kept task', () => {
    const { base, id } = session('bound')
    fire(base, id, shellPost('keep'))
    fire(base, id, stop([{ id: 'keep', type: 'shell' }]))
    refreshWait(id)
    for (let i = 0; i < TASK_TABLE_LIMIT + 20; i += 1) {
      fire(base, id, { hook_event_name: 'PreToolUse', transcript_path: T1, agent_id: `x${i}`, tool_name: 'Read' })
    }
    fire(base, id, stop([{ id: 'keep', type: 'shell' }]))
    refreshWait(id)
    assert.deepEqual(heldTaskOf(id, 'keep'), { kind: 'shell', location: `${TASKS}/keep.output` })
    assert.ok(taskTableSizeOf(id) <= TASK_TABLE_LIMIT, `size ${taskTableSizeOf(id)}`)
    clearWait(id)
  })

  it('a process end, a hibernation and a new process clear the table', () => {
    for (const end of [forgetRequests, clearWait, resetTasks]) {
      const { base, id } = session(`end-${end.name}`)
      fire(base, id, shellPost('b1'))
      fire(base, id, stop([{ id: 'b1', type: 'shell' }]))
      refreshWait(id)
      assert.ok(heldTaskOf(id, 'b1'), `${end.name}: held before`)
      end(id)
      assert.equal(heldTaskOf(id, 'b1'), null, `${end.name}: cleared`)
      assert.equal(taskTableSizeOf(id), 0, `${end.name}: empty`)
      clearWait(id)
    }
  })
})

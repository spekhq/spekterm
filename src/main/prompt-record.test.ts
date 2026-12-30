import '../../scripts/lib/test-tmp.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import type { OpenRequest } from './agent-events'
import { MAX_READS, PromptRecord, RETRY_MS, SETTLE_MS } from './prompt-record'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-record-'))
after(() => fs.rmSync(root, { recursive: true, force: true }))

const use = (id: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: {} }] } })
const result = (id: string, error = false) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, ...(error ? { is_error: true } : {}), content: 'x' }] },
})
const text = (value: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: value }] } })

const asked = (extra: Partial<OpenRequest> = {}): OpenRequest => ({
  id: 'r1', toolUseId: 't1', agentId: null, tool: 'AskUserQuestion', arg: null, questions: [], plan: null, at: 1000, answeredAt: null, stirred: false, ...extra,
})

let files = 0
function rig(lines: unknown[] | null) {
  const file = path.join(root, `${(files += 1)}.jsonl`)
  const append = (...more: unknown[]) => fs.appendFileSync(file, more.map((line) => `${JSON.stringify(line)}\n`).join(''))
  if (lines) append(...lines)
  let requests: OpenRequest[] = [asked()]
  let decisive: number | null = null
  let now = 1000
  let changed = 0
  const timers = new Map<number, { at: number; run: () => void }>()
  let nextTimer = 0
  const record = new PromptRecord({
    requests: () => requests,
    lastDecisiveAt: () => decisive,
    fileOf: () => file,
    changed: () => (changed += 1),
    now: () => now,
    setTimer: (run, ms) => {
      timers.set((nextTimer += 1), { at: now + ms, run })
      return nextTimer
    },
    clearTimer: (timer) => timers.delete(timer as number),
  })
  return {
    record,
    append,
    setRequests: (next: OpenRequest[]) => (requests = next),
    decide: (at: number) => {
      now = Math.max(now, at)
      decisive = at
    },
    changed: () => changed,
    timers: () => timers.size,
    /** Moves the clock, running what is due, and lets the file reads finish. */
    advance: async (ms: number) => {
      const until = now + ms
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = due[1].at
        due[1].run()
        await record.read('s', 't1')
        await new Promise((resolve) => setImmediate(resolve))
      }
      now = until
    },
  }
}

test('what the record says about a call', async () => {
  assert.equal(await rig([use('t1')]).record.read('s', 't1'), 'open')
  assert.equal(await rig([use('t1'), result('t1')]).record.read('s', 't1'), 'ended')
  assert.equal(await rig([use('t1'), result('t1', true)]).record.read('s', 't1'), 'ended', 'an error result, a dismissal')
  assert.equal(await rig(null).record.read('s', 't1'), 'unknown', 'no file')
  assert.equal(await rig([text('hello')]).record.read('s', 't1'), 'unknown', 'the call is not there')
  assert.equal(await rig([text('about t1'), use('t2'), result('t2')]).record.read('s', 't1'), 'unknown', 'only quoted')
  const grows = rig([use('t1')])
  assert.equal(await grows.record.read('s', 't1'), 'open')
  grows.append(result('t1', true))
  assert.equal(await grows.record.read('s', 't1'), 'ended')
})

test('a deciding key a question survived is cleared after the settle time, and said once', async () => {
  const r = rig([use('t1')])
  r.decide(1500)
  r.record.consider('s')
  await r.advance(SETTLE_MS - 1)
  assert.equal(r.record.clearedThrough('s'), null, 'not before the settle time')
  await r.advance(1)
  assert.equal(r.record.clearedThrough('s'), 1500)
  assert.equal(r.changed(), 1)
  r.record.consider('s')
  assert.equal(r.timers(), 0, 'a settled key is not checked again')
})

test('a plan approval is cleared too', async () => {
  const r = rig([use('t1')])
  r.setRequests([asked({ tool: 'ExitPlanMode', plan: 'p' })])
  r.decide(1500)
  r.record.consider('s')
  await r.advance(SETTLE_MS)
  assert.equal(r.record.clearedThrough('s'), 1500)
})

test('a second deciding key starts over', async () => {
  const r = rig([use('t1')])
  r.decide(1500)
  r.record.consider('s')
  await r.advance(600)
  r.decide(2100)
  r.record.consider('s')
  await r.advance(SETTLE_MS - 1)
  assert.equal(r.record.clearedThrough('s'), null)
  await r.advance(1)
  assert.equal(r.record.clearedThrough('s'), 2100)
})

test('an ended prompt is not cleared, nor read again', async () => {
  const r = rig([use('t1'), result('t1', true)])
  r.decide(1500)
  r.record.consider('s')
  await r.advance(60_000)
  assert.equal(r.record.clearedThrough('s'), null)
  assert.equal(r.changed(), 0)
})

test('a permission prompt, a subagent\'s question and a request without a call are never cleared', async () => {
  for (const extra of [{ tool: 'Bash' }, { agentId: 'sub' }, { toolUseId: null }]) {
    const r = rig([use('t1')])
    r.setRequests([asked(extra)])
    r.decide(1500)
    r.record.consider('s')
    await r.advance(60_000)
    assert.equal(r.record.clearedThrough('s'), null, JSON.stringify(extra))
  }
})

test('nothing typed since the prompt, nothing to check', () => {
  const r = rig([use('t1')])
  r.record.consider('s')
  r.decide(900)
  r.record.consider('s')
  assert.equal(r.timers(), 0)
})

test('a key typed before the request was drained is checked at the next batch', async () => {
  const r = rig([use('t1')])
  r.setRequests([])
  r.decide(1500)
  r.record.consider('s')
  assert.equal(r.timers(), 0)
  r.setRequests([asked()])
  r.record.consider('s')
  await r.advance(SETTLE_MS)
  assert.equal(r.record.clearedThrough('s'), 1500)
})

test('a prompt replaced before the check is not cleared by it', async () => {
  const r = rig([use('t1')])
  r.decide(1500)
  r.record.consider('s')
  r.setRequests([asked({ id: 'r2', toolUseId: 't2', at: 1800 })])
  await r.advance(SETTLE_MS)
  assert.equal(r.record.clearedThrough('s'), null)
  assert.equal(r.timers(), 0, 'the key came before the new prompt')
})

test('a record that cannot answer yet is asked again, five times at most', async () => {
  const late = rig(null)
  late.decide(1500)
  late.record.consider('s')
  await late.advance(SETTLE_MS)
  assert.equal(late.record.clearedThrough('s'), null)
  late.append(use('t1'))
  await late.advance(RETRY_MS)
  assert.equal(late.record.clearedThrough('s'), 1500)

  const never = rig(null)
  never.decide(1500)
  never.record.consider('s')
  await never.advance(SETTLE_MS + RETRY_MS * (MAX_READS - 2))
  assert.equal(never.timers(), 1, 'one read left')
  await never.advance(RETRY_MS)
  assert.equal(never.timers(), 0)
  assert.equal(never.record.clearedThrough('s'), null)
})

test('an open prompt\'s record keeps its place between reads; a closed one\'s is dropped', async () => {
  const r = rig([text('x'.repeat(5000)), use('t1')])
  assert.equal(await r.record.read('s', 't1'), 'open')
  const first = r.record.bytesScanned('s') as number
  r.record.consider('s')
  // The total alone cannot tell: a dropped record read again from the start adds up to the same number.
  assert.equal(r.record.bytesScanned('s'), first, 'still held')
  r.append(result('t1'))
  assert.equal(await r.record.read('s', 't1'), 'ended')
  assert.equal((r.record.bytesScanned('s') as number) - first, JSON.stringify(result('t1')).length + 1, 'only what was appended')
  r.setRequests([])
  r.record.consider('s')
  assert.equal(r.record.bytesScanned('s'), null)
})

test('a closed prompt and an ended process drop the check', () => {
  const r = rig([use('t1')])
  r.decide(1500)
  r.record.consider('s')
  r.setRequests([])
  r.record.consider('s')
  assert.equal(r.timers(), 0)
  r.setRequests([asked()])
  r.record.consider('s')
  r.record.forget('s')
  assert.equal(r.timers(), 0)
})

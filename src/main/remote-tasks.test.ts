import '../../scripts/lib/test-tmp.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { checkTaskLocation, followShellOutput, followSubagent, type OutputDelivery } from './remote-tasks'

const roots: string[] = []
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
})

function layout(): { tasks: string; subagents: string; root: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-tasks-')))
  roots.push(root)
  const tasks = path.join(root, 'tmp', 'sess', 'tasks')
  const subagents = path.join(root, 'projects', 'sess', 'subagents')
  fs.mkdirSync(tasks, { recursive: true })
  fs.mkdirSync(subagents, { recursive: true })
  return { tasks, subagents, root }
}

async function waitFor(label: string, predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail(`timed out waiting for: ${label}`)
}

/** A manual tick in place of the session's wait ticks, and a watcher that never fires: every read is a tick. */
function manual(): { tick: () => void; deps: Parameters<typeof followShellOutput>[4] } {
  let fire: () => void = () => {}
  return {
    tick: () => fire(),
    deps: {
      makeWatcher: () => ({ on: () => undefined, close: async () => undefined }) as never,
      onTick: (_id, tick) => {
        fire = tick
        return () => {
          fire = () => {}
        }
      },
    },
  }
}

test('a shell location must be the task\'s own regular file in a tasks directory', async () => {
  const { tasks, root } = layout()
  const file = path.join(tasks, 'b1.output')
  fs.writeFileSync(file, 'ok\n')
  assert.equal(await checkTaskLocation('shell', 'b1', file), true)
  assert.equal(await checkTaskLocation('shell', 'b2', file), false, 'another id')
  const other = path.join(root, 'b1.output')
  fs.writeFileSync(other, 'x')
  assert.equal(await checkTaskLocation('shell', 'b1', other), false, 'not under tasks')
  fs.symlinkSync(other, path.join(tasks, 'b3.output'))
  assert.equal(await checkTaskLocation('shell', 'b3', path.join(tasks, 'b3.output')), false, 'a symlink')
  assert.equal(await checkTaskLocation('shell', '../b1', file), false, 'an id outside the pattern')
  assert.equal(await checkTaskLocation('shell', 'b9', path.join(tasks, 'b9.output')), false, 'missing')
})

test('a FIFO named as a task output is refused without blocking', async () => {
  const { tasks } = layout()
  const fifo = path.join(tasks, 'f1.output')
  execFileSync('mkfifo', [fifo])
  const started = Date.now()
  assert.equal(await checkTaskLocation('shell', 'f1', fifo), false)
  assert.ok(Date.now() - started < 1000)
})

test('an agent location must be its transcript inside subagents', async () => {
  const { subagents, root } = layout()
  const file = path.join(subagents, 'agent-a1.jsonl')
  fs.writeFileSync(file, '')
  assert.equal(await checkTaskLocation('agent', 'a1', file), true)
  assert.equal(await checkTaskLocation('agent', 'a2', file), false)
  const outside = path.join(root, 'elsewhere.jsonl')
  fs.writeFileSync(outside, '')
  fs.symlinkSync(outside, path.join(subagents, 'agent-a3.jsonl'))
  assert.equal(await checkTaskLocation('agent', 'a3', path.join(subagents, 'agent-a3.jsonl')), false, 'realpath leaves subagents')
  fs.mkdirSync(path.join(subagents, 'agent-a4.jsonl'))
  assert.equal(await checkTaskLocation('agent', 'a4', path.join(subagents, 'agent-a4.jsonl')), false, 'not a file')
})

test('a shell follow delivers in order, keeps characters whole, and resumes', async () => {
  const { tasks } = layout()
  const file = path.join(tasks, 'b1.output')
  fs.writeFileSync(file, 'one\n')
  const got: OutputDelivery[] = []
  const m = manual()
  const follow = followShellOutput('S', file, undefined, { output: (d) => got.push(d), gone: () => assert.fail('gone') }, m.deps)
  await waitFor('first', () => got.length === 1)
  assert.deepEqual(got[0], { offset: 0, next: 4, data: 'one\n', truncated: false, reset: true })
  const word = Buffer.from('測試\n')
  fs.appendFileSync(file, word.subarray(0, 4)) // 測 and one byte of 試
  m.tick()
  await waitFor('second', () => got.length === 2)
  assert.deepEqual(got[1], { offset: 4, next: 7, data: '測', truncated: false, reset: false })
  fs.appendFileSync(file, word.subarray(4))
  m.tick()
  await waitFor('third', () => got.length === 3)
  assert.deepEqual(got[2], { offset: 7, next: 11, data: '試\n', truncated: false, reset: false })
  follow.stop()

  const resumed: OutputDelivery[] = []
  const r = followShellOutput('S', file, 7, { output: (d) => resumed.push(d), gone: () => {} }, manual().deps)
  await waitFor('resumed', () => resumed.length === 1)
  assert.deepEqual(resumed[0], { offset: 7, next: 11, data: '試\n', truncated: false, reset: false })
  r.stop()

  const atEnd: OutputDelivery[] = []
  const e = followShellOutput('S', file, 11, { output: (d) => atEnd.push(d), gone: () => {} }, manual().deps)
  await waitFor('at end', () => atEnd.length === 1)
  assert.deepEqual(atEnd[0], { offset: 11, next: 11, data: '', truncated: false, reset: false }, 'the first delivery is always sent')
  e.stop()

  const past: OutputDelivery[] = []
  const p = followShellOutput('S', file, 99, { output: (d) => past.push(d), gone: () => {} }, manual().deps)
  await waitFor('past the end', () => past.length === 1)
  assert.equal(past[0].reset, true)
  assert.equal(past[0].offset, 0)
  p.stop()
})

test('truncation and replacement send an opening; removal ends the watch as gone', async () => {
  const { tasks } = layout()
  const file = path.join(tasks, 'b1.output')
  fs.writeFileSync(file, 'one\ntwo\n')
  const got: OutputDelivery[] = []
  let gone = 0
  const m = manual()
  followShellOutput('S', file, undefined, { output: (d) => got.push(d), gone: () => (gone += 1) }, m.deps)
  await waitFor('first', () => got.length === 1)
  fs.writeFileSync(file, 'x\n')
  m.tick()
  await waitFor('after truncation', () => got.length === 2)
  assert.deepEqual(got[1], { offset: 0, next: 2, data: 'x\n', truncated: false, reset: true })
  // Another inode for sure: written beside it while it exists, then renamed over it.
  fs.writeFileSync(`${file}.new`, 'new file, longer than before\n')
  fs.renameSync(`${file}.new`, file)
  m.tick()
  await waitFor('after replacement', () => got.length === 3)
  assert.equal(got[2].reset, true)
  fs.rmSync(file)
  m.tick()
  await waitFor('gone', () => gone === 1)
  m.tick()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(gone, 1, 'told once')
})

test('a subagent follow delivers its entries and ends gone when its transcript is removed', async () => {
  const { subagents } = layout()
  const file = path.join(subagents, 'agent-a1.jsonl')
  const line = (uuid: string, text: string) =>
    `${JSON.stringify({ type: 'user', isSidechain: true, uuid, timestamp: '2026-12-08T00:00:00.000Z', message: { role: 'user', content: text } })}\n`
  fs.writeFileSync(file, line('u1', 'go'))
  const updates: { uuids: string[]; reset: boolean }[] = []
  let gone = 0
  const m = manual()
  followSubagent('S', file, { update: (u) => updates.push({ uuids: u.events.map((e) => e.uuid), reset: u.reset }), gone: () => (gone += 1) }, {
    onTick: m.deps!.onTick,
    follower: { makeWatcher: () => ({ on: () => undefined, close: async () => undefined }) as never },
  })
  assert.deepEqual(updates, [{ uuids: ['u1'], reset: true }])
  fs.appendFileSync(file, line('u2', 'more'))
  m.tick()
  assert.deepEqual(updates[1], { uuids: ['u2'], reset: false })
  fs.rmSync(file)
  m.tick()
  assert.equal(gone, 1)
})

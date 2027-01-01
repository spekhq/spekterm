import '../../scripts/lib/test-tmp.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import { AgentLive, ENTRY_WAIT_MS } from './agent-live'
import { LIVE_DIR_ENV } from './agent-live-mod'

const KEY = 'remote:1:conversation'

function setup(t: TestContext, root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'live-')), 'agent-live')) {
  const state = { busy: true, enabled: true, conversation: 'conv' as string | null, now: 1000 }
  const live = new AgentLive({
    root,
    enabled: () => state.enabled,
    conversationOf: () => state.conversation,
    now: () => state.now,
    busy: () => state.busy,
  })
  t.after(() => live.dispose())
  const place = path.join(root, 'sessions', 's1')
  const gate = (): string | null => {
    try {
      return fs.readFileSync(path.join(place, 'on'), 'utf8')
    } catch {
      return null
    }
  }
  const store = (name: string, value: Record<string, unknown>): void =>
    fs.writeFileSync(
      path.join(place, `${name}.json`),
      JSON.stringify({ gate: gate(), session: 'conv', text: '', done: false, over: false, dropped: false, ...value }),
    )
  const files = (): string[] => fs.readdirSync(place).filter((name) => name.endsWith('.json'))
  const texts = (): string[] => live.textsOf('s1').map((text) => text.text)
  return { live, state, root, place, gate, store, files, texts }
}

test('an agent gets the mod and its place only while the switches are on', (t) => {
  const { live, state, root, place } = setup(t)
  assert.deepEqual(live.prepare('s1'), {
    settings: {},
    flags: [['--plugin-dir', path.join(root, 'mod')]],
    env: { [LIVE_DIR_ENV]: place },
  })
  assert.ok(fs.existsSync(path.join(root, 'mod', 'hooks', 'register.ts')))
  state.enabled = false
  assert.equal(live.prepare('s1'), null)
})

test('the gate is open while any device watches, with a new token each time', (t) => {
  const { live, gate } = setup(t)
  live.prepare('s1')
  assert.equal(gate(), null)
  live.setWatch(KEY, 's1')
  const first = gate()
  assert.ok(first)
  live.setWatch('remote:2:conversation', 's1')
  live.setWatch(KEY, null)
  assert.equal(gate(), first, 'the second device still watches')
  live.setWatch('remote:2:conversation', 's2')
  assert.equal(gate(), null, 'it moved to another session')
  live.setWatch(KEY, 's1')
  assert.notEqual(gate(), first)
})

test('a session spawned again while watched has its gate open', (t) => {
  const { live, gate, store, texts } = setup(t)
  live.prepare('s1')
  live.setWatch(KEY, 's1')
  const first = gate()
  live.prepare('s1')
  assert.ok(gate())
  assert.notEqual(gate(), first)
  store('a', { text: 'hello' })
  live.look('s1')
  assert.deepEqual(texts(), ['hello'])
})

test('a watch on a session started without the mod opens nothing, and its restart does', (t) => {
  const { live, gate } = setup(t)
  live.setWatch(KEY, 's1')
  assert.equal(gate(), null)
  live.prepare('s1')
  assert.ok(gate())
})

test('texts are read whole, told once per change, and a half-written file is read later', (t) => {
  const { live, place, store, texts } = setup(t)
  live.prepare('s1')
  live.setWatch(KEY, 's1')
  let told = 0
  const off = live.subscribe('s1', () => (told += 1))
  store('a', { text: 'one' })
  live.look('s1')
  live.look('s1')
  assert.deepEqual([texts(), told], [['one'], 1])
  const whole = fs.readFileSync(path.join(place, 'a.json'), 'utf8')
  fs.writeFileSync(path.join(place, 'a.json'), whole.slice(0, 20))
  live.look('s1')
  assert.deepEqual([texts(), told], [['one'], 1], 'kept as it was')
  store('a', { text: 'one two' })
  live.look('s1')
  assert.deepEqual([texts(), told], [['one two'], 2])
  off()
})

test('a text of an earlier gate is removed; one of another conversation waits for /clear to be known', (t) => {
  const { live, state, store, files, texts } = setup(t)
  live.prepare('s1')
  live.setWatch(KEY, 's1')
  store('old', { gate: 'earlier', text: 'old' })
  store('next', { session: 'after-clear', text: 'next' })
  live.look('s1')
  assert.deepEqual([texts(), files()], [[], ['next.json']])
  state.conversation = 'after-clear'
  live.look('s1')
  assert.deepEqual(texts(), ['next'])
})

test('a finished text stays two seconds for its entry, an abandoned one until the next look, and neither comes back', (t) => {
  const { live, state, store, files, texts } = setup(t)
  live.prepare('s1')
  live.setWatch(KEY, 's1')
  store('a', { text: 'done', done: true, over: true })
  store('b', { text: 'abandoned', done: true, dropped: true })
  live.look('s1')
  assert.deepEqual([texts(), files()], [['done', 'abandoned'], []])
  store('b', { text: 'abandoned', done: true, over: true, dropped: true })
  live.look('s1')
  assert.deepEqual([texts(), files()], [['done'], []])
  state.now += ENTRY_WAIT_MS
  live.look('s1')
  assert.deepEqual(texts(), [])
})

test('closing empties the place, and again a second later for a write that was under way', async (t) => {
  const { live, store, files, texts } = setup(t)
  live.prepare('s1')
  live.setWatch(KEY, 's1')
  store('a', { text: 'x' })
  live.look('s1')
  live.setWatch(KEY, null)
  assert.deepEqual([texts(), files()], [[], []])
  store('a', { text: 'late' })
  await new Promise((resolve) => setTimeout(resolve, 1200))
  assert.deepEqual(files(), [])
})

test('the place goes with the process, and what an abnormal end left goes at the next start', (t) => {
  const first = setup(t)
  first.live.prepare('s1')
  first.live.setWatch(KEY, 's1')
  first.store('a', { text: 'x' })
  const second = setup(t, first.root)
  assert.equal(fs.existsSync(second.place), false)
  second.live.prepare('s1')
  second.live.ended('s1')
  assert.equal(fs.existsSync(second.place), false)
})

test('the timer reads without being asked', async (t) => {
  const { live, store, texts } = setup(t)
  live.prepare('s1')
  live.setWatch(KEY, 's1')
  const changed = new Promise<void>((resolve) => live.subscribe('s1', resolve))
  store('a', { text: 'x' })
  // The product's timer does not hold the process; this one does while the test waits.
  const hold = setTimeout(() => undefined, 5000)
  await changed
  clearTimeout(hold)
  assert.deepEqual(texts(), ['x'])
})

test('a text of the conversation before /clear goes when the move is known', (t) => {
  const { live, state, store, texts } = setup(t)
  live.prepare('s1')
  live.setWatch(KEY, 's1')
  store('a', { text: 'before', done: true })
  live.look('s1')
  assert.deepEqual(texts(), ['before'])
  state.conversation = 'after-clear'
  live.look('s1')
  assert.deepEqual(texts(), [])
})

test('a text whose writer stopped without a word goes once the agent is idle, not while it works', (t) => {
  const { live, state, store, texts } = setup(t)
  live.prepare('s1')
  live.setWatch(KEY, 's1')
  store('a', { text: 'half' })
  live.look('s1')
  state.now += 60_000
  live.look('s1')
  assert.deepEqual(texts(), ['half'])
  state.busy = false
  live.look('s1')
  live.look('s1')
  assert.deepEqual(texts(), [])
})

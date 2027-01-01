import assert from 'node:assert/strict'
import test from 'node:test'

import type { LiveText } from './agent-live'
import { type LiveEvent, LivePace, LiveSender } from './remote-live'

const live = (id: string, text: string, over: Partial<LiveText> = {}): LiveText => ({ id, text, done: false, over: false, dropped: false, ...over })
const done = (id: string, text: string): LiveText => live(id, text, { done: true })
const entry = (uuid: string, text: string) => ({ uuid, text })

/** A watch whose first update held `entries`, on a connection that confirms at once unless told otherwise. */
function watch(entries: { uuid: string; text: string }[] = [], pace = new LivePace((received) => received())) {
  const sent: LiveEvent[] = []
  const sender = new LiveSender((event) => sent.push(event), pace)
  sender.replaced(entries)
  /** What was sent since the last call. */
  const take = (): LiveEvent[] => sent.splice(0)
  return { sender, take }
}

test('a text is sent in pieces that follow each other, and nothing when nothing is new', () => {
  const { sender, take } = watch()
  sender.texts([live('a', 'Hel')])
  sender.texts([live('a', 'Hel')])
  sender.texts([live('a', 'Hello 👋'), live('b', 'x')])
  assert.deepEqual(take(), [
    { id: 'a', offset: 0, text: 'Hel' },
    { id: 'a', offset: 3, text: 'lo 👋' },
    { id: 'b', offset: 0, text: 'x' },
  ])
})

test('nothing goes out before the first update, then the text from its beginning', () => {
  const sent: LiveEvent[] = []
  const sender = new LiveSender((event) => sent.push(event), new LivePace((received) => received()))
  sender.texts([live('a', 'everything so far')])
  assert.deepEqual(sent, [])
  sender.replaced([])
  assert.deepEqual(sent, [{ id: 'a', offset: 0, text: 'everything so far' }])
})

test('the entry ends its text, unfinished or not, and no piece follows', () => {
  const { sender, take } = watch()
  sender.texts([live('a', ' Hello wor')])
  take()
  sender.entries([entry('u1', 'Hello world')])
  assert.deepEqual(take(), [{ id: 'a', ended: true, entry: 'u1' }])
  sender.texts([done('a', ' Hello world\n')])
  assert.deepEqual(take(), [])
})

test('an entry that came first keeps its text from being sent', () => {
  const { sender, take } = watch()
  sender.entries([entry('u1', 'Let me look at the file.')])
  sender.texts([live('a', 'Let me')])
  sender.texts([done('a', 'Let me look at the file.')])
  sender.texts([])
  assert.deepEqual(take(), [])
})

test('a text that begins like an earlier entry is sent from its beginning once it grows past it', () => {
  const { sender, take } = watch([entry('u0', 'Let me look.')])
  sender.texts([live('a', 'Let me')])
  assert.deepEqual(take(), [])
  sender.texts([live('a', 'Let me explain')])
  assert.deepEqual(take(), [{ id: 'a', offset: 0, text: 'Let me explain' }])
})

test('two equal sentences in a row each end by their own entry', () => {
  const { sender, take } = watch()
  sender.texts([done('a', 'Let me look.')])
  sender.texts([done('a', 'Let me look.'), done('b', 'Let me look.')])
  take()
  sender.entries([entry('u1', 'Let me look.')])
  sender.entries([entry('u2', 'Let me look.')])
  assert.deepEqual(take(), [
    { id: 'a', ended: true, entry: 'u1' },
    { id: 'b', ended: true, entry: 'u2' },
  ])
})

test('the exact text goes before one the entry only begins with', () => {
  const { sender, take } = watch()
  sender.texts([live('a', 'I'), done('b', 'I will look.')])
  take()
  sender.entries([entry('u1', 'I will look.')])
  assert.deepEqual(take(), [{ id: 'b', ended: true, entry: 'u1' }])
})

test('an entry that fits nothing leaves the text', () => {
  const { sender, take } = watch()
  sender.texts([live('a', 'FIRST half')])
  take()
  sender.entries([entry('u1', 'A whole other answer')])
  assert.deepEqual(take(), [])
  // A finished text needs the whole entry, not its beginning.
  sender.texts([done('a', 'FIRST half')])
  sender.entries([entry('u2', 'FIRST half and more')])
  assert.deepEqual(take(), [])
})

test('an abandoned text ends at once, and one nobody was sent ends without an event', () => {
  const { sender, take } = watch()
  sender.texts([live('a', 'FIRST')])
  take()
  sender.texts([live('a', 'FIRST', { done: true, dropped: true }), live('b', 'SECOND')])
  assert.deepEqual(take(), [{ id: 'a', ended: true }, { id: 'b', offset: 0, text: 'SECOND' }])
  const late = watch()
  late.sender.texts([live('a', 'FIRST', { done: true, dropped: true })])
  assert.deepEqual(late.take(), [])
})

test('a text that was given up ends without an entry', () => {
  const { sender, take } = watch()
  sender.texts([live('a', 'no entry ever comes')])
  take()
  sender.texts([])
  assert.deepEqual(take(), [{ id: 'a', ended: true }])
})

test('white space alone is not sent and takes no entry', () => {
  const { sender, take } = watch()
  sender.texts([live('a', '\n\n')])
  sender.entries([entry('u1', 'Something')])
  assert.deepEqual(take(), [])
  sender.texts([live('a', '\n\nNow')])
  assert.deepEqual(take(), [{ id: 'a', offset: 0, text: '\n\nNow' }])
})

test('after a replacing update a current text is sent again, unless the update holds its entry', () => {
  const { sender, take } = watch()
  sender.texts([done('a', 'Finished.'), live('b', 'still going')])
  take()
  sender.replaced([entry('u1', 'Finished.')])
  sender.texts([done('a', 'Finished.'), live('b', 'still going on')])
  assert.deepEqual(take(), [
    { id: 'b', offset: 0, text: 'still going' },
    { id: 'b', offset: 11, text: ' on' },
  ])
})

test('one piece at a time: the rest waits for the confirmation and goes as one, endings do not wait', () => {
  const waiting: (() => void)[] = []
  const pace = new LivePace((received) => waiting.push(received))
  const { sender, take } = watch([], pace)
  pace.onReady = () => sender.flush()
  for (let i = 1; i <= 10; i += 1) sender.texts([live('a', 'x'.repeat(i))])
  assert.deepEqual(take(), [{ id: 'a', offset: 0, text: 'x' }])
  waiting.shift()!()
  assert.deepEqual(take(), [{ id: 'a', offset: 1, text: 'x'.repeat(9) }])
  sender.texts([live('a', 'x'.repeat(12))])
  sender.entries([entry('u1', 'x'.repeat(12))])
  assert.deepEqual(take(), [{ id: 'a', ended: true, entry: 'u1' }])
  // The connection's next watch waits for the piece of the one before.
  const next = watch([], pace)
  pace.onReady = () => next.sender.flush()
  next.sender.texts([live('b', 'y')])
  assert.deepEqual(next.take(), [])
  waiting.shift()!()
  assert.deepEqual(next.take(), [{ id: 'b', offset: 0, text: 'y' }])
})

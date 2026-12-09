import assert from 'node:assert/strict'
import test from 'node:test'

import {
  boundaryLength,
  decodeOutput,
  isReplaced,
  openingStart,
  resumeIsOpening,
  sliceOutput,
  TASK_OUTPUT_WINDOW,
  tailStartOf,
} from './task-output'

const W = TASK_OUTPUT_WINDOW
const b = (s: string): Buffer => Buffer.from(s, 'utf8')

test('a character split across two reads arrives whole', () => {
  const all = b('ok 測試\n')
  const split = all.indexOf(b('試')) + 1 // inside 試
  const first = sliceOutput(all.subarray(0, split), 0)
  assert.equal(first.slices.length, 1)
  assert.equal(first.slices[0].data, 'ok 測')
  assert.equal(first.consumed, first.slices[0].next)
  const second = sliceOutput(all.subarray(first.consumed), first.consumed)
  assert.equal(second.slices[0].offset, first.slices[0].next)
  assert.equal(second.slices[0].data, '試\n')
  assert.equal(second.slices[0].next, all.length)
})

test('boundaryLength moves back only over an incomplete trailing sequence', () => {
  assert.equal(boundaryLength(b('abc')), 3)
  assert.equal(boundaryLength(Buffer.from([0x61, 0xe6, 0xb8])), 1, 'two of three bytes')
  assert.equal(boundaryLength(Buffer.from([0x61, 0xf0, 0x9f, 0x98])), 1, 'three of four bytes')
  assert.equal(boundaryLength(Buffer.from([0x61, 0xe6, 0xb8, 0xac])), 4, 'complete')
  assert.equal(boundaryLength(Buffer.from([0x61, 0xff])), 2, 'an invalid byte is kept')
  assert.equal(boundaryLength(Buffer.from([0x61, 0x80])), 2, 'a stray continuation byte is kept')
})

test('invalid bytes arrive as U+FFFD and keep the positions', () => {
  const bytes = Buffer.concat([b('a'), Buffer.from([0xff, 0x80]), b('b\n')])
  const { slices, consumed } = sliceOutput(bytes, 100)
  assert.equal(slices.length, 1)
  assert.equal(slices[0].offset, 100)
  assert.equal(slices[0].next - slices[0].offset, bytes.length, 'next − offset = bytes read')
  assert.equal(consumed, bytes.length)
  assert.equal(slices[0].data, 'a��b\n')
  assert.equal(decodeOutput(Buffer.from([0xe6, 0xb8])), '�', 'a truncated sequence decodes to one replacement')
})

test('an opening of a long output starts at a line start within the last 64 KiB', () => {
  const line = 'x'.repeat(99) + '\n'
  const file = b(line.repeat(3000)) // 300 000 bytes
  const tailStart = tailStartOf(file.length)
  assert.equal(tailStart, file.length - W)
  const { start, truncated } = openingStart(file.subarray(tailStart), tailStart)
  assert.equal(truncated, true)
  assert.ok(start >= tailStart && start < file.length)
  assert.equal(file[start - 1], 0x0a, 'just after a line end')
})

test('an opening with no usable line end starts at a character boundary and is not empty', () => {
  const noLine = b('測'.repeat(30000)) // 90 000 bytes, no newline
  const ts = tailStartOf(noLine.length)
  const open = openingStart(noLine.subarray(ts), ts)
  assert.equal(open.truncated, true)
  assert.ok(open.start < noLine.length)
  assert.equal(noLine[open.start] & 0xc0, 0xc0, 'a lead byte')
  // The window's only `\n` is its last byte: no output after it, so the boundary rule applies.
  const endLine = Buffer.concat([b('測'.repeat(30000)), b('\n')])
  const ts2 = tailStartOf(endLine.length)
  const open2 = openingStart(endLine.subarray(ts2), ts2)
  assert.ok(open2.start < endLine.length - 1, 'not the empty tail after the last newline')
  const short = b('one\ntwo\n')
  assert.deepEqual(openingStart(short, 0), { start: 0, truncated: false }, 'a short file opens at its start')
})

test('a resume past the end or more than 64 KiB behind is an opening; within bounds it is not', () => {
  assert.equal(resumeIsOpening(11, 10), true, 'past the end')
  assert.equal(resumeIsOpening(0, W + 1), true, 'more than a window behind')
  assert.equal(resumeIsOpening(1, W + 1), false)
  assert.equal(resumeIsOpening(10, 10), false, 'at the end')
})

test('a backlog over 64 KiB is cut into deliveries of at most 64 KiB, each at a boundary, contiguous', () => {
  const bytes = b('測'.repeat(50000)) // 150 000 bytes; 64 KiB is not a multiple of 3
  const { slices, consumed } = sliceOutput(bytes, 7)
  assert.equal(consumed, bytes.length)
  assert.ok(slices.length >= 3)
  let at = 7
  for (const slice of slices) {
    assert.equal(slice.offset, at)
    assert.ok(slice.next - slice.offset <= W)
    assert.ok(!slice.data.includes('�'), 'no character split')
    at = slice.next
  }
  assert.equal(slices.map((s) => s.data).join(''), '測'.repeat(50000))
})

test('escapes and carriage returns pass through', () => {
  const text = '\x1b[32mok\x1b[0m\r50%\r100%\n'
  assert.equal(sliceOutput(b(text), 0).slices[0].data, text)
})

test('a replaced or shrunk file is an opening', () => {
  assert.equal(isReplaced({ ino: 1, size: 10 }, { ino: 2, size: 20 }), true)
  assert.equal(isReplaced({ ino: 1, size: 10 }, { ino: 1, size: 5 }), true)
  assert.equal(isReplaced({ ino: 1, size: 10 }, { ino: 1, size: 10 }), false)
  assert.equal(isReplaced({ ino: 1, size: 10 }, { ino: 1, size: 30 }), false)
})

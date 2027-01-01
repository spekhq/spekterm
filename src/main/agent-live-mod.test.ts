import '../../scripts/lib/test-tmp.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import ts from 'typescript'

import { LIVE_MOD_FILES, writeLiveMod } from './agent-live-mod'

/**
 * The mod runs inside the agent's CLI, whose real engine no test here starts (dogfooding and design.md's measurements
 * carry that). These run the shipped text against a stand-in for `$`.
 */
type Chunk = { kind: string; index?: number; text?: string; json?: string; ref?: number }
type Hook = ($: unknown, e: { agentId?: string }, next: (e: unknown) => unknown) => AsyncGenerator<Chunk, unknown>
interface Stored { gate: string; session: string; text: string; done: boolean; over: boolean; dropped: boolean }

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

async function load(): Promise<Hook> {
  const js = ts.transpileModule(LIVE_MOD_FILES['hooks/register.ts'], {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'live-mod-')), 'register.mjs')
  fs.writeFileSync(file, js)
  const { register } = (await import(file)) as { register: (on: (event: string, hook: Hook) => void) => void }
  let hook: Hook | null = null
  register((event, given) => {
    assert.equal(event, 'turn.step')
    hook = given
  })
  return hook!
}

interface World {
  gate: string | null
  writes: { name: string; value: Stored }[]
  $: unknown
}

function world(over: { write?: () => Promise<void>; env?: () => Promise<string | undefined> } = {}): World {
  const w: World = { gate: 'g1', writes: [], $: null }
  w.$ = {
    env: { get: over.env ?? (async () => '/place') },
    session: { id: async () => 'conv' },
    clock: { sleep: async () => undefined },
    fs: {
      read: async (file: string) => {
        assert.equal(file, '/place/on')
        if (w.gate === null) throw new Error('ENOENT')
        return w.gate
      },
      write: (file: string, body: string) => {
        w.writes.push({ name: path.basename(file), value: JSON.parse(body) as Stored })
        return over.write ? over.write() : Promise.resolve()
      },
    },
  }
  return w
}

function stream(chunks: (Chunk | (() => void | Promise<void>))[]): () => unknown {
  return () => {
    const generator = (async function* () {
      for (const item of chunks) {
        if (typeof item === 'function') await item()
        else yield item
      }
      return 'RESULT'
    })()
    return Object.assign(generator, { result: Promise.resolve('RESULT') })
  }
}

const text = (value: string, index = 0): Chunk => ({ kind: 'text', index, text: value })
const engine: Chunk = { kind: 'engine', ref: 1 }

async function run(hook: Hook, w: World, chunks: Parameters<typeof stream>[0], e: { agentId?: string } = {}) {
  const seen: Chunk[] = []
  const generator = hook(w.$, e, stream(chunks))
  for (;;) {
    const step = await generator.next()
    if (step.done) {
      await settle()
      return { seen, result: step.value }
    }
    seen.push(step.value)
  }
}

/** The last thing stored of each text. */
function last(w: World): Stored[] {
  const byName = new Map(w.writes.map((write) => [write.name, write.value]))
  return [...byName.values()]
}

test('every chunk is passed on unchanged and before anything of it is stored', async () => {
  const w = world()
  const hook = await load()
  const chunks = [engine, text('Hello '), text('world'), engine]
  const generator = hook(w.$, {}, stream([engine, settle, text('Hello '), text('world'), engine]))
  const seen: Chunk[] = []
  for (let step = await generator.next(); !step.done; step = await generator.next()) {
    seen.push(step.value)
    const held = w.writes.map((write) => write.value.text).join('')
    if (step.value.text) assert.ok(!held.includes(step.value.text), `"${step.value.text}" was stored before it was shown`)
  }
  assert.deepEqual(seen, chunks)
  await settle()
  assert.deepEqual(last(w), [{ gate: 'g1', session: 'conv', text: 'Hello world', done: true, over: true, dropped: false }])
})

test('the response passes whole when storing or looking up the place fails or never ends', async () => {
  const never = (): Promise<never> => new Promise(() => undefined)
  const worlds = [
    world({ write: () => Promise.reject(new Error('ENOSPC')) }),
    world({ write: never }),
    world({ env: never }),
    world({ env: () => Promise.reject(new Error('no')) }),
    world({ env: async () => undefined }),
  ]
  for (const w of worlds) {
    const { seen, result } = await run(await load(), w, [engine, settle, text('a'), text('b'), engine])
    assert.equal(seen.length, 4)
    assert.equal(result, 'RESULT')
  }
})

test('nothing is stored while the gate is closed, and a gate opened midway gets the text from its beginning', async () => {
  const closed = world()
  closed.gate = null
  await run(await load(), closed, [engine, settle, text('a'), settle, text('b'), engine])
  assert.deepEqual(closed.writes, [])

  const w = world()
  w.gate = null
  const realNow = Date.now
  let ahead = 0
  Date.now = () => realNow() + ahead
  try {
    await run(await load(), w, [
      engine, settle, text('one '), settle,
      () => { w.gate = 'g1'; ahead += 600 },
      text('two '), settle,
      // Closed and opened again between two looks: only the token tells.
      () => { w.gate = 'g2'; ahead += 600 },
      text('three'), settle, engine,
    ])
  } finally {
    Date.now = realNow
  }
  const first = (gate: string): string | undefined => w.writes.find((write) => write.value.gate === gate)?.value.text
  assert.equal(first('g1'), 'one two ')
  assert.equal(first('g2'), 'one two three')
})

test('a tool call ends the text at once, and its own chunks abandon nothing', async () => {
  const w = world()
  let atTool: Stored[] = []
  await run(await load(), w, [
    engine, settle, text('Let me look.'), engine, { kind: 'tool', index: 1 }, settle,
    () => { atTool = last(w) },
    { kind: 'input', index: 1, json: '{' }, { kind: 'input', index: 1, json: '}' }, engine, text('After.', 2), engine,
  ])
  assert.deepEqual(atTool.map(({ text: t, done, over }) => [t, done, over]), [['Let me look.', true, false]])
  assert.deepEqual(last(w).map(({ text: t, over, dropped }) => [t, over, dropped]), [['Let me look.', true, false], ['After.', true, false]])
})

test('a sentence that ended before the place was known is stored as soon as it is', async () => {
  let know!: (dir: string) => void
  const w = world({ env: () => new Promise((resolve) => (know = resolve)) })
  let atTool: Stored[] = []
  await run(await load(), w, [
    engine, text('Let me look.'), engine, { kind: 'tool', index: 1 }, () => know('/place'), settle,
    () => { atTool = last(w) },
    { kind: 'input', index: 1, json: '{}' }, engine,
  ])
  assert.deepEqual(atTool.map(({ text: t, done, over }) => [t, done, over]), [['Let me look.', true, false]])
})

test('a response asked for anew abandons what it wrote, also when it thinks first', async () => {
  const shapes: Chunk[][] = [
    [text('FIRST'), engine, text('SECOND')],
    [text('FIRST'), engine, { kind: 'thinking', index: 0, text: 'hm' }, engine, text('SECOND', 1)],
    [{ kind: 'thinking', index: 0, text: 'hm' }, text('FIRST', 1), engine, text('SECOND', 0)],
  ]
  for (const shape of shapes) {
    const w = world()
    await run(await load(), w, [engine, settle, ...shape, engine])
    assert.deepEqual(last(w).map(({ text: t, dropped }) => [t, dropped]), [['FIRST', true], ['SECOND', false]])
  }
})

test('an interrupted response is marked finished', async () => {
  const w = world()
  const generator = (await load())(w.$, {}, stream([engine, settle, text('Half an'), text(' answer')]))
  // The chunk being shown when the stream is closed is not stored; the one before it is.
  for (let i = 0; i < 3; i += 1) await generator.next()
  await generator.return(undefined)
  await settle()
  assert.deepEqual(last(w).map(({ text: t, done, over }) => [t, done, over]), [['Half an', true, true]])
})

test('a subagent, thinking and white space store nothing', async () => {
  const w = world()
  const hook = await load()
  const { seen, result } = await run(hook, w, [engine, settle, text('sub')], { agentId: 'a1' })
  assert.deepEqual([seen.length, result], [2, 'RESULT'])
  await run(hook, w, [engine, settle, { kind: 'thinking', index: 0, text: 'hm' }, text('\n\n', 1), engine])
  assert.deepEqual(w.writes, [])
})

test('a text has one write under way, and the next carries everything written meanwhile', async () => {
  let finish: (() => void)[] = []
  const w = world({ write: () => new Promise<void>((resolve) => finish.push(resolve)) })
  await run(await load(), w, [engine, settle, text('a'), text('b'), text('c'), text('d'), settle])
  assert.deepEqual(w.writes.map((write) => write.value.text), ['a'])
  finish.forEach((done) => done())
  await settle()
  assert.deepEqual(w.writes.map((write) => [write.value.text, write.value.over]), [['a', false], ['abcd', true]])
  finish = []
})

test('the mod is written once and only rewritten where it differs', () => {
  const folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'live-mod-')), 'mod')
  assert.equal(writeLiveMod(folder), true)
  const files = Object.keys(LIVE_MOD_FILES).map((name) => path.join(folder, name))
  for (const file of files) fs.utimesSync(file, 1, 1)
  fs.writeFileSync(files[2], 'edited')
  fs.utimesSync(files[2], 1, 1)
  assert.equal(writeLiveMod(folder), true)
  assert.deepEqual(files.map((file) => fs.statSync(file).mtimeMs === 1000), [true, true, false])
  assert.equal(fs.readFileSync(files[2], 'utf8'), LIVE_MOD_FILES['hooks/register.ts'])
  assert.equal(writeLiveMod(path.join(files[0], 'below-a-file')), false)
})

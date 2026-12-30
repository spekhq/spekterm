/**
 * Every test file that uses `os.tmpdir()` imports `lib/test-tmp.mjs`, and that import does clean up.
 *
 * Without the import a test leaves its directories in /tmp with nothing turning red: they were found by
 * the hundred, when the disk was full.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import './lib/test-tmp.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const helper = pathToFileURL(join(repoRoot, 'scripts', 'lib', 'test-tmp.mjs')).href

function testSources() {
  return ['src', 'scripts'].flatMap((root) =>
    readdirSync(join(repoRoot, root), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(test|testkit)\.(ts|tsx|mjs|js)$/.test(entry.name))
      .map((entry) => join(entry.parentPath, entry.name)),
  )
}

const usesTmpdir = (source) => /['"](node:)?os['"]/.test(source) && /\btmpdir\b/.test(source)
const importsHelper = (source) => /^import '[./]+(scripts\/)?lib\/test-tmp\.mjs'$/m.test(source)

test('every test file that uses os.tmpdir() imports lib/test-tmp.mjs', () => {
  const using = testSources().filter((file) => usesTmpdir(readFileSync(file, 'utf8')))
  assert.ok(using.length > 50, `only ${using.length} files found: the search itself is broken`)
  const missing = using.filter((file) => !importsHelper(readFileSync(file, 'utf8')))
  assert.deepEqual(missing.map((file) => relative(repoRoot, file)), [])
})

test('every script that creates a temporary directory registers it with removeOnExit', () => {
  const creating = readdirSync(join(repoRoot, 'scripts'), { recursive: true })
    .filter((name) => /\.(ts|mjs)$/.test(name) && !/\.test\.mjs$/.test(name))
    .map((name) => [name, readFileSync(join(repoRoot, 'scripts', name), 'utf8')])
    .filter(([, source]) => /\bmkdtempSync\(/.test(source))
  assert.ok(creating.length > 10, `only ${creating.length} scripts found: the search itself is broken`)
  const bare = creating.flatMap(([name, source]) =>
    source.split('\n').filter((line) => /\bmkdtempSync\(/.test(line) && !line.includes('removeOnExit('))
      .map((line) => `${name}: ${line.trim()}`))
  assert.deepEqual(bare, [])
})

/** Runs `body` in a process that imported the helper, with a base directory of its own. */
async function run(body, { signal } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'base-'))
  const script = join(mkdtempSync(join(tmpdir(), 'script-')), 'child.mjs')
  writeFileSync(script, [
    `import '${helper}'`,
    `import { mkdtempSync } from 'node:fs'`,
    `import { tmpdir } from 'node:os'`,
    `import { join } from 'node:path'`,
    `mkdtempSync(join(tmpdir(), 'left-behind-'))`,
    `console.log('ready')`,
    body,
  ].join('\n'))
  const child = spawn(process.execPath, [script], { env: { ...process.env, TMPDIR: base }, stdio: ['ignore', 'pipe', 'ignore'] })
  const closed = once(child, 'close')
  await once(child.stdout, 'data')
  const during = readdirSync(base)
  if (signal) child.kill(signal)
  const [code, endedBy] = await closed
  return { base, during, after: readdirSync(base), code, endedBy }
}

const WAIT = 'setInterval(() => {}, 1000)'

test('a failing process and an interrupted one both leave nothing', async () => {
  const failed = await run(`setTimeout(() => { throw new Error('x') }, 300)`)
  assert.equal(failed.code, 1)
  assert.equal(failed.during.length, 1, 'the directory was there while it ran')
  assert.deepEqual(failed.after, [])

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const ended = await run(WAIT, { signal })
    assert.equal(ended.endedBy, signal)
    assert.deepEqual(ended.after, [], signal)
  }
})

test('what a killed process left is removed by the next one; a running one is not touched', async () => {
  const killed = await run(WAIT, { signal: 'SIGKILL' })
  assert.equal(killed.after.length, 1, 'SIGKILL cannot be caught')
  const running = `spekterm-tests-${process.pid}-inuse`
  mkdirSync(join(killed.base, running))

  const next = spawn(process.execPath, ['--import', helper, '-e', ''], { env: { ...process.env, TMPDIR: killed.base } })
  await once(next, 'close')
  assert.deepEqual(readdirSync(killed.base), [running])
})

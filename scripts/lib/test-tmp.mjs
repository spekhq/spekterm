/**
 * Import this first in every test file that creates something under `os.tmpdir()`.
 *
 * It points `os.tmpdir()` of this process, and of the processes it starts, at one directory of its own and
 * removes that directory when the process ends. A test file therefore cannot leave anything in /tmp, and
 * needs no cleanup of its own for that. `scripts/test-tmp-source.test.mjs` requires the import.
 *
 * It is an import in each file rather than a flag of `npm test`, because a file is often run on its own.
 *
 * SIGKILL cannot be caught: the directory's name carries the pid, and the next test process removes those
 * whose process is gone.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeOnExit } from './temp-cleanup.mjs'

const PREFIX = 'spekterm-tests-'
const base = tmpdir()

function isGone(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

for (const name of readdirSync(base)) {
  const pid = /^spekterm-tests-(\d+)-/.exec(name)?.[1]
  if (!pid || !isGone(Number(pid))) continue
  try {
    rmSync(join(base, name), { recursive: true, force: true })
  } catch {
    // Another test process may be removing the same one.
  }
}

process.env.TMPDIR = removeOnExit(mkdtempSync(join(base, `${PREFIX}${process.pid}-`)))

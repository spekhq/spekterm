/**
 * Removes temporary directories when this process ends, however it ends short of SIGKILL.
 *
 * A probe's or test's own cleanup (`finally`, `after`) does not run when the process is interrupted or
 * exits early, and what it leaves in /tmp is never noticed. This is the net under it, not a replacement:
 * a directory already removed is skipped.
 */
import { rmSync } from 'node:fs'

const pending = new Set()
let installed = false

function removeAll() {
  for (const dir of pending) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    } catch (error) {
      console.error(`could not remove the temporary directory ${dir}: ${error.message}`)
    }
  }
  pending.clear()
}

function install() {
  process.on('exit', removeAll)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      removeAll()
      // End by the same signal, so the caller still sees one.
      process.kill(process.pid, signal)
    })
  }
}

/** @param {string} dir @returns {string} the same path, so a creation can be wrapped in place */
export function removeOnExit(dir) {
  if (!installed) {
    installed = true
    install()
  }
  pending.add(dir)
  return dir
}

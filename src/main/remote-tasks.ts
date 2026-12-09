import { lstat as fsLstat, open as fsOpen, realpath as fsRealpath } from 'node:fs/promises'
import path from 'node:path'

import type { FSWatcher } from 'chokidar'

import { TASK_ID } from './agent-events'
import { subscribeWait } from './agent-wait'
import { READ_FLAGS } from './remote-sent-files'
import {
  isReplaced,
  openingStart,
  resumeIsOpening,
  sliceOutput,
  TASK_OUTPUT_WINDOW,
  tailStartOf,
} from './task-output'
import { type FollowUpdate, TranscriptFollower } from './transcript-follow-service'
import { createWatcher } from './watcher'

/**
 * A paired device's watch of one background task's content (`remote-background-task-detail` D3–D6): a background
 * shell's output file, or a background subagent's own transcript. The location comes from what the session's
 * process held (`heldTaskOf`, `agent-wait.ts`); nothing a device sends is a path.
 *
 * ## Not a security boundary
 *
 * The locations are the agent's own reports, and the agent could write a forged report: it has a shell, and gains
 * nothing it could not already show in its conversation. The checks below keep an honest report from reaching a file
 * that is not the task's — a symlink, a FIFO, a name or a directory that is not the CLI's layout (measured CLI 2.1.339).
 *
 * ## Reading a shell's output without waiting on the file
 *
 * The way `remote-sent-files` measured: `lstat` the location **itself** (a symlink is refused there, and is not
 * resolved first), open that path with `O_NONBLOCK | O_NOFOLLOW`, and the descriptor must be the file that was
 * `lstat`ed. Opening a FIFO without `O_NONBLOCK` blocks forever, holding a pool thread.
 */

/** The file access this module uses; injected in tests. */
export interface TaskFs {
  lstat(file: string): Promise<{ dev: number; ino: number; size: number; isFile(): boolean }>
  realpath(file: string): Promise<string>
  /** Opens `file` with `READ_FLAGS`; `fstat` and positional reads. */
  open(file: string): Promise<{
    stat(): Promise<{ dev: number; ino: number; size: number; isFile(): boolean }>
    read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
    close(): Promise<void>
  }>
}

export const nodeTaskFs: TaskFs = {
  lstat: (file) => fsLstat(file),
  realpath: (file) => fsRealpath(file),
  open: async (file) => {
    const handle = await fsOpen(file, READ_FLAGS)
    return {
      stat: () => handle.stat(),
      read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
      close: () => handle.close(),
    }
  },
}

export type TaskKind = 'agent' | 'shell'

/** Whether a held task's location has the CLI's layout and names the task's own regular file. */
export async function checkTaskLocation(kind: TaskKind, taskId: string, location: string, fs: TaskFs = nodeTaskFs): Promise<boolean> {
  if (!TASK_ID.test(taskId) || !path.isAbsolute(location)) return false
  const dir = path.dirname(location)
  try {
    if (kind === 'shell') {
      if (path.basename(location) !== `${taskId}.output` || path.basename(dir) !== 'tasks') return false
      const shape = await fs.lstat(location)
      if (!shape.isFile()) return false
      const handle = await fs.open(location)
      try {
        const opened = await handle.stat()
        return opened.isFile() && opened.dev === shape.dev && opened.ino === shape.ino
      } finally {
        await handle.close().catch(() => {})
      }
    }
    if (path.basename(location) !== `agent-${taskId}.jsonl` || path.basename(dir) !== 'subagents') return false
    const [real, realDir] = await Promise.all([fs.realpath(location), fs.realpath(dir)])
    const relative = path.relative(realDir, real)
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return false
    // Checked once, here: the reads after are the transcript follower's (`remote-background-task-detail` D3). A FIFO
    // or device reports size 0, so the follower never opens one.
    return (await fs.lstat(real)).isFile()
  } catch {
    return false
  }
}

/** One delivery of a shell's output (`tasks.output`, without the ids). */
export interface OutputDelivery {
  offset: number
  next: number
  data: string
  truncated: boolean
  reset: boolean
}

export interface TaskSink {
  /** A subagent's entries, as a conversation's follow delivers them. */
  update(update: FollowUpdate): void
  /** A shell's output. */
  output(delivery: OutputDelivery): void
  /** The content went away or can no longer be read; the follow has stopped. Told at most once. */
  gone(): void
}

export interface TaskFollowDeps {
  fs?: TaskFs
  makeWatcher?: (options: { target: string; label: string }) => Pick<FSWatcher, 'on' | 'close'>
  /** The session's wait ticks: every drain of the session (400 ms) reads the content again. */
  onTick?: (sessionId: string, tick: () => void) => () => void
  /** For the subagent follow's tests. */
  follower?: ConstructorParameters<typeof TranscriptFollower>[2]
}

const defaultTick = (sessionId: string, tick: () => void): (() => void) => subscribeWait(sessionId, () => tick())

/** At most this many bytes are read per pass; more is read on the next pass, which is scheduled at once. */
const READ_PER_PASS = 4 * TASK_OUTPUT_WINDOW

/** Follows a background shell's output file from `afterOffset` (resume) or its end (opening). */
export function followShellOutput(
  sessionId: string,
  location: string,
  afterOffset: number | undefined,
  sink: Pick<TaskSink, 'output' | 'gone'>,
  deps: TaskFollowDeps = {},
): { stop(): void } {
  const fs = deps.fs ?? nodeTaskFs
  let stopped = false
  let busy = false
  let again = false
  /** What was read: the file's identity and the next byte to deliver. `null` until the first pass. */
  let at: { ino: number; size: number; position: number } | null = null
  let first = true

  const stopAll = (): void => {
    stopped = true
    untick()
    void watcher.close().catch(() => {})
  }
  const end = (): void => {
    if (stopped) return
    stopAll()
    sink.gone()
  }

  /** Reads `[from, to)` from the opened file. */
  const readRange = async (handle: Awaited<ReturnType<TaskFs['open']>>, from: number, to: number): Promise<Buffer> => {
    const buffer = Buffer.alloc(Math.max(0, to - from))
    let got = 0
    while (got < buffer.length) {
      const { bytesRead } = await handle.read(buffer, got, buffer.length - got, from + got)
      if (bytesRead === 0) break
      got += bytesRead
    }
    return buffer.subarray(0, got)
  }

  const pass = async (): Promise<void> => {
    const shape = await fs.lstat(location)
    if (!shape.isFile()) throw new Error('not a regular file')
    const handle = await fs.open(location)
    try {
      const st = await handle.stat()
      if (!st.isFile() || st.dev !== shape.dev || st.ino !== shape.ino) throw new Error('replaced while opening')
      const size = st.size
      let position: number
      let truncated = false
      let reset = false
      if (at === null || isReplaced(at, { ino: st.ino, size })) {
        if (at === null && afterOffset !== undefined && !resumeIsOpening(afterOffset, size)) {
          position = afterOffset
        } else {
          const tailStart = tailStartOf(size)
          const tail = await readRange(handle, tailStart, size)
          const opening = openingStart(tail, tailStart)
          position = opening.start
          truncated = opening.truncated
          reset = true
        }
      } else {
        position = at.position
      }
      const to = Math.min(size, position + READ_PER_PASS)
      const bytes = await readRange(handle, position, to)
      const { slices, consumed } = sliceOutput(bytes, position)
      at = { ino: st.ino, size, position: position + consumed }
      if (to < size) again = true
      if (stopped) return
      if (slices.length === 0 && (first || reset)) {
        sink.output({ offset: position, next: position, data: '', truncated, reset })
      }
      slices.forEach((slice, index) => {
        sink.output({ ...slice, truncated: index === 0 && truncated, reset: index === 0 && reset })
      })
      first = false
    } finally {
      await handle.close().catch(() => {})
    }
  }

  const pump = (): void => {
    if (stopped) return
    if (busy) {
      again = true
      return
    }
    busy = true
    void pass()
      .catch(() => end())
      .finally(() => {
        busy = false
        if (again && !stopped) {
          again = false
          pump()
        }
      })
  }

  const watcher = (deps.makeWatcher ?? createWatcher)({ target: location, label: `task:${sessionId}` })
  watcher.on('all', () => pump())
  watcher.on('error', () => {
    // The wait ticks still read it (`createWatcher` reports the error itself).
  })
  const untick = (deps.onTick ?? defaultTick)(sessionId, pump)
  pump()
  return { stop: stopAll }
}

/** Follows a background subagent's own transcript, projected as a sidechain (D4). */
export function followSubagent(
  sessionId: string,
  location: string,
  sink: Pick<TaskSink, 'update' | 'gone'>,
  deps: TaskFollowDeps = {},
): { stop(): void } {
  let stopped = false
  const follower = new TranscriptFollower(
    sessionId,
    (update) => {
      if (!stopped) sink.update(update)
    },
    {
      ...deps.follower,
      sidechain: true,
      onUnreadable: () => {
        if (stopped) return
        stop()
        sink.gone()
      },
    },
  )
  const untick = (deps.onTick ?? defaultTick)(sessionId, () => {
    if (!stopped) follower.poll()
  })
  const stop = (): void => {
    stopped = true
    untick()
    follower.dispose()
  }
  follower.relocate(location)
  return { stop }
}

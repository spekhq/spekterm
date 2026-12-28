import type { OpenRequest } from './agent-events'
import { type TranscriptFs, TranscriptLineIndex } from './transcript-line-index'

/**
 * What the agent's conversation record says about an open prompt (`remote-answer-after-stray-key` D1, D6).
 *
 * A prompt dismissed on the desktop reports no event, but it leaves a record: a question's or a plan approval's call
 * ends when its prompt does, and the agent writes the call's result at once, also for a dismissal (measured, CLI
 * 2.1.358: 0.05–0.10 s, `docs/lessons/transcript.md`). So the call with no result, read a second after a deciding key,
 * means the prompt survived that key.
 *
 * **"No result" alone means nothing**: a wrong path or an unreadable file has none either. Only a record that holds
 * the call itself can say `open`.
 *
 * **Never for a permission prompt**: an allowed tool has no result until it ends, so a running command and an open
 * prompt look the same here.
 *
 * No path and no content leaves this module.
 */

/** `open`: the call and no result. `ended`: a result. `unknown`: the record does not hold the call, or cannot be read. */
export type RecordState = 'open' | 'ended' | 'unknown'

/** How long after a deciding key the record is read: ten times the slowest result measured. */
export const SETTLE_MS = 1000
/** An `unknown` answer is asked again, a few times: one failed read would otherwise lock a device out for good. */
export const RETRY_MS = 2000
export const MAX_READS = 5

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** What one record line says about the call: the call itself, its result, or neither. */
function lineSays(line: Buffer, toolUseId: string): 'call' | 'result' | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line.toString('utf8'))
  } catch {
    return null
  }
  const content = object(object(parsed)?.message)?.content
  if (!Array.isArray(content)) return null
  for (const item of content) {
    const block = object(item)
    if (block?.type === 'tool_result' && block.tool_use_id === toolUseId) return 'result'
    if (block?.type === 'tool_use' && block.id === toolUseId) return 'call'
  }
  return null
}

/** One call in a record that grows. Reads run one at a time: the line index keeps one offset. */
export class CallRecord {
  readonly #index: TranscriptLineIndex
  #call = false
  #result = false
  #last: Promise<unknown> = Promise.resolve()

  constructor(toolUseId: string, fs?: TranscriptFs) {
    this.#index = new TranscriptLineIndex(
      toolUseId,
      {
        line: (line) => {
          const says = lineSays(line, toolUseId)
          if (says === 'call') this.#call = true
          if (says === 'result') this.#result = true
        },
        reset: () => {
          this.#call = false
          this.#result = false
        },
      },
      fs,
    )
  }

  /** Bytes read, for tests: a later read must cover only what was appended. */
  get bytesScanned(): number {
    return this.#index.bytesScanned
  }

  state(file: string): Promise<RecordState> {
    const next = this.#last.then(async (): Promise<RecordState> => {
      try {
        if (!(await this.#index.check(file))) return 'unknown'
        await this.#index.scan(file)
      } catch {
        return 'unknown'
      }
      if (this.#result) return 'ended'
      return this.#call ? 'open' : 'unknown'
    })
    this.#last = next
    return next
  }
}

export interface PromptRecordDeps {
  /** The session's open requests, first = the prompt on screen. */
  requests(sessionId: string): OpenRequest[]
  lastDecisiveAt(sessionId: string): number | null
  /** The session's current conversation record, or `null` when it has none. */
  fileOf(sessionId: string): string | null
  /** A deciding key was cleared: what a device may do changed, with no agent event. */
  changed(sessionId: string): void
  now?: () => number
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
  fs?: TranscriptFs
}

interface Check {
  requestId: string
  /** The deciding key's time this check is about. */
  key: number
  reads: number
  cleared: boolean
  timer: unknown
}

/** A question or a plan approval of the agent itself: its call ends when its prompt does. */
function clearable(request: OpenRequest): request is OpenRequest & { toolUseId: string } {
  return request.agentId === null && request.toolUseId !== null && (request.tool === 'AskUserQuestion' || request.tool === 'ExitPlanMode')
}

export class PromptRecord {
  readonly #deps: PromptRecordDeps
  readonly #now: () => number
  readonly #setTimer: (run: () => void, ms: number) => unknown
  readonly #clearTimer: (timer: unknown) => void
  readonly #checks = new Map<string, Check>()
  readonly #records = new Map<string, { toolUseId: string; record: CallRecord }>()

  constructor(deps: PromptRecordDeps) {
    this.#deps = deps
    this.#now = deps.now ?? Date.now
    this.#setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms))
    this.#clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout))
  }

  /**
   * Starts the check a session needs, if any. Called for every wait batch and poke: a key can be typed before the
   * batch that reports its request is drained, so the key alone is not enough. Cheap when there is nothing to do.
   */
  consider(sessionId: string): void {
    const due = this.#due(sessionId)
    const check = this.#checks.get(sessionId)
    if (!due) {
      if (check) this.#clearTimer(check.timer)
      this.#checks.delete(sessionId)
      // The record's place is kept while its prompt is open: an answer reads it before every key, and a scan from the
      // start (0.2 s for 187 MB) misses what is written meanwhile.
      const held = this.#records.get(sessionId)
      if (held && !this.#deps.requests(sessionId).some((request) => request.toolUseId === held.toolUseId)) this.#records.delete(sessionId)
      return
    }
    if (check && check.requestId === due.requestId && check.key === due.key) return
    if (check) this.#clearTimer(check.timer)
    const next: Check = { requestId: due.requestId, key: due.key, reads: 0, cleared: false, timer: null }
    this.#checks.set(sessionId, next)
    this.#schedule(sessionId, next, Math.max(0, due.key + SETTLE_MS - this.#now()))
  }

  /** The time of the deciding key the open prompt is known to have survived, or `null`. */
  clearedThrough(sessionId: string): number | null {
    const check = this.#checks.get(sessionId)
    if (!check?.cleared) return null
    return this.#deps.requests(sessionId)[0]?.id === check.requestId ? check.key : null
  }

  /** What the session's record says about a call now. */
  read(sessionId: string, toolUseId: string): Promise<RecordState> {
    const file = this.#deps.fileOf(sessionId)
    if (file === null) return Promise.resolve('unknown')
    let held = this.#records.get(sessionId)
    if (held?.toolUseId !== toolUseId) {
      held = { toolUseId, record: new CallRecord(toolUseId, this.#deps.fs) }
      this.#records.set(sessionId, held)
    }
    return held.record.state(file)
  }

  /** For tests: bytes read from the record held for a session, `null` when none is held. */
  bytesScanned(sessionId: string): number | null {
    return this.#records.get(sessionId)?.record.bytesScanned ?? null
  }

  /** The session's process ended. */
  forget(sessionId: string): void {
    const check = this.#checks.get(sessionId)
    if (check) this.#clearTimer(check.timer)
    this.#checks.delete(sessionId)
    this.#records.delete(sessionId)
  }

  /** The open prompt and the deciding key typed into it, when the record can judge them. */
  #due(sessionId: string): { requestId: string; toolUseId: string; key: number } | null {
    const request = this.#deps.requests(sessionId)[0]
    if (!request || !clearable(request)) return null
    const key = this.#deps.lastDecisiveAt(sessionId)
    if (key === null || key <= request.at) return null
    return { requestId: request.id, toolUseId: request.toolUseId, key }
  }

  #schedule(sessionId: string, check: Check, ms: number): void {
    check.timer = this.#setTimer(() => void this.#run(sessionId, check), ms)
  }

  async #run(sessionId: string, check: Check): Promise<void> {
    const due = this.#due(sessionId)
    if (this.#checks.get(sessionId) !== check || due?.requestId !== check.requestId || due.key !== check.key) return this.consider(sessionId)
    const state = await this.read(sessionId, due.toolUseId)
    // The read took time: a new key or prompt has a check of its own.
    if (this.#checks.get(sessionId) !== check) return
    check.reads += 1
    if (state === 'open') {
      check.cleared = true
      this.#deps.changed(sessionId)
    } else if (state === 'unknown' && check.reads < MAX_READS) {
      this.#schedule(sessionId, check, RETRY_MS)
    }
  }
}

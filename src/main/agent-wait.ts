import { randomUUID } from 'node:crypto'
import path from 'node:path'

import {
  type BackgroundTask,
  drainEvents,
  type DrainResult,
  type FinishedCall,
  type HeldWait,
  heldWait,
  type OpenRequest,
  pendingOf,
  stateOf,
  TASK_ID,
  type TaskNote,
  type WaitState,
} from './agent-events'
import { lastKeystrokeAt } from './pty-input'

/**
 * 等待狀態的求值 —— **per session、訂閱式，而且只有一個 drainer**。
 *
 * ## 這是把既有的一條教訓走完
 *
 * `ipc/conversation.ts` 的註解早就寫著：「一個由可消費串流推導出來的狀態，其生命週期必須綁在
 * **被描述的對象**上，不能綁在觀察者上。」既有實作把**狀態**綁對了（`waitStates` 是 per
 * session），**只有輪詢還綁在觀察者身上** —— drain 掛在對話 view 的跟進器裡，而跟進器只對
 * renderer 當下盯著的那一個 session 存在。
 *
 * 於是「還沒有人在看」的 session 其等待狀態**根本不會被求值**：預填要等 `ready`，就永遠等不到。
 * （事件檔仍在磁碟上累積 —— 事件不是「錯過就沒了」，是「沒人讀」。）
 *
 * ## 單一 drainer 是硬性要求
 *
 * 事件是**讀完即刪**的串流（去重由此保證）。兩個消費者各自 drain 同一個目錄會互相偷事件，
 * 而 `agent-event-bridge` 明文要求「事件的寫入與讀取不得遺失事件」。
 * 因此：**每個 session 至多一個計時器**，所有訂閱者共用同一次 drain 的結果。
 *
 * ## 命名的限制
 *
 * 訂閱入口**不得命名為 `listen`** —— `probe-core.mjs` 的「主行程未建立 server」守衛是純文字
 * 比對：它比對的是 HTTP 伺服器那兩個慣用名，而且**連註解一起吃**。
 * （所以這一段也不能把那兩個字面寫出來 —— 寫警告的時候特別容易踩到自己警告的那件事。）
 */

/** 輪詢間隔。與狀態列的 tick 同量級 —— 事件是落盤的，沒有推送可訂閱。 */
const WAIT_TICK_MS = 400

export interface WaitSnapshot {
  state: WaitState
  pending: { tool: string; arg: string | null } | null
  /** The open permission requests, first = the prompt the terminal shows (`agent-event-bridge`). */
  requests: OpenRequest[]
  /** 最後一次事件回報的紀錄位置（若有）。跟進器據它重新定位。 */
  transcriptPath: string | null
  /** 這一次 drain 讀到幾則事件。 */
  count: number
  /** The batch contained a turn completion (`DrainResult.turnEnded`). */
  turnEnded: boolean
  /** The batch contained a start, resume or clear of the conversation (`DrainResult.sessionStarted`). */
  sessionStarted: boolean
  /** A turn is in progress (`inTurnOf`, `agent-session-control` design D3). */
  inTurn: boolean
  /** One entry per permission request in the batch (`DrainResult.choicesRaised`). */
  choicesRaised: { tool: string; arg: string | null }[]
  /** Tool calls that ended in the batch (`DrainResult.finished`). */
  finished: FinishedCall[]
  /** The batch changed the held background tasks (`DrainResult.backgroundChanged`). */
  backgroundChanged: boolean
  /**
   * Published with no event (`pokeWait`): a request was answered or dismissed, or the session was typed into.
   * What a device may answer can have changed, so followers send it again.
   */
  poke: boolean
}

type Subscriber = (snapshot: WaitSnapshot) => void

interface SessionEntry {
  timer: NodeJS.Timeout
  subscribers: Set<Subscriber>
}

/**
 * 等待狀態 —— **per session，而不是 per 訂閱**。
 *
 * 把它放在訂閱物件裡的話，使用者切走再切回時狀態重設為未知，**而重建它所需的事件早已被前一次
 * 訂閱讀走刪掉** —— agent 正閒著、不再產生新事件，於是狀態永遠停在未知。
 *
 * It is the whole `HeldWait`: the base state, the open requests and the unmatched tool starts.
 */
const helds = new Map<string, HeldWait>()
const entries = new Map<string, SessionEntry>()
/**
 * The last transcript location an event reported, per session.
 *
 * Events are read-and-delete, and since `session-hibernation` every running claude session is
 * drained whether or not its conversation view is open. A relocation (after `/clear` or a resume)
 * would otherwise be consumed with no one to follow it, and a view opened later would follow the
 * computed path — the old file — forever.
 */
const transcriptPaths = new Map<string, string>()

/**
 * Where each background task's content is, per session process (`remote-background-task-detail` D1). Filled from the
 * agent's own reports **when they are reported** — never derived later from the current conversation: after `/clear`
 * the CLI keeps running and listing the earlier tasks, and keeps their files where they were (measured CLI 2.1.339).
 * Reset only when the process ends or a new one is spawned (`resetTasks`), not by `SessionStart`.
 *
 * **Internal**: no location leaves the main process.
 */
interface TaskEntry {
  kind: 'agent' | 'shell'
  /** The content's location; for a `Monitor` task, built at lookup from `monitorDir`. */
  location: string | null
  /** The CLI named `location` itself; a derived location never replaces a stated one. */
  stated: boolean
  /** A `Monitor` task: the process's tasks directory known when it was reported (or the first one after). */
  monitor: boolean
  monitorDir: string | null
  /** The process's kept background list held it at some point: only then is it watchable. */
  held: boolean
}

interface TaskTable {
  entries: Map<string, TaskEntry>
  /** The process's tasks directory, the latest reported. */
  tasksDir: string | null
}

/** At most this many entries per session; past it the oldest entry not currently kept goes. */
export const TASK_TABLE_LIMIT = 500

const taskTables = new Map<string, TaskTable>()

function tableOf(sessionId: string): TaskTable {
  let table = taskTables.get(sessionId)
  if (!table) {
    table = { entries: new Map(), tasksDir: null }
    taskTables.set(sessionId, table)
  }
  return table
}

function applyNote(table: TaskTable, note: TaskNote): void {
  if ('listed' in note) {
    const { id, kind } = note.listed
    const entry = table.entries.get(id)
    if (entry) {
      entry.held = true
      entry.kind = kind
    } else {
      table.entries.set(id, { kind, location: null, stated: false, monitor: false, monitorDir: null, held: true })
    }
    return
  }
  if ('tasksDir' in note) {
    table.tasksDir = note.tasksDir
    for (const entry of table.entries.values()) {
      if (entry.monitor && entry.monitorDir === null) entry.monitorDir = note.tasksDir
    }
    return
  }
  const report = note.report
  const entry = table.entries.get(report.id)
  if (!entry) {
    table.entries.set(report.id, {
      kind: report.kind,
      location: report.location,
      stated: report.stated,
      monitor: report.monitor === true,
      monitorDir: report.monitor === true ? table.tasksDir : null,
      held: false,
    })
    return
  }
  if (report.monitor) {
    entry.monitor = true
    if (entry.monitorDir === null) entry.monitorDir = table.tasksDir
  }
  // A stated location replaces a derived or an earlier stated one; a derived one only fills an empty place.
  if (report.location !== null && (report.stated || entry.location === null) && !(entry.stated && !report.stated)) {
    entry.location = report.location
    entry.stated = report.stated
  }
}

function foldTasks(sessionId: string, notes: TaskNote[], background: BackgroundTask[]): void {
  if (notes.length === 0 && background.length === 0 && !taskTables.has(sessionId)) return
  const table = tableOf(sessionId)
  for (const note of notes) applyNote(table, note)
  // Held marks come from the listings themselves (`listed` notes, every one of the batch); the kept list only
  // protects what a device may still show from the bound.
  const kept = new Set(background.map((task) => task.id))
  for (const id of table.entries.keys()) {
    if (table.entries.size <= TASK_TABLE_LIMIT) break
    if (!kept.has(id)) table.entries.delete(id)
  }
}

/** For the tests: how many entries the session's table holds. */
export function taskTableSizeOf(sessionId: string): number {
  return taskTables.get(sessionId)?.entries.size ?? 0
}

/** The process ended, or a new one is spawned (a heal included): nothing of the earlier process's table is valid. */
export function resetTasks(sessionId: string): void {
  taskTables.delete(sessionId)
}

/**
 * A task the session's current process held, of kind `agent` or `shell`, with where its content is — `null` when the
 * identifier is outside `TASK_ID`, was never held, or has no known location. **The only place a path is built from an
 * identifier** (a `Monitor` task's output), and only after both checks.
 */
export function heldTaskOf(sessionId: string, taskId: string): { kind: 'agent' | 'shell'; location: string } | null {
  if (!TASK_ID.test(taskId)) return null
  const entry = taskTables.get(sessionId)?.entries.get(taskId)
  if (!entry || !entry.held) return null
  const location = entry.monitor
    ? entry.monitorDir !== null
      ? path.join(entry.monitorDir, `${taskId}.output`)
      : null
    : entry.location
  return location === null ? null : { kind: entry.kind, location }
}

let newId: () => string = randomUUID

/** For the tests: a deterministic request id source. */
export function setRequestIdSource(source: (() => string) | null): void {
  newId = source ?? randomUUID
}

function heldOf(sessionId: string): HeldWait {
  return helds.get(sessionId) ?? heldWait()
}

/** The last transcript location an event reported for this session, if any. */
export function lastTranscriptPathOf(sessionId: string): string | null {
  return transcriptPaths.get(sessionId) ?? null
}

export function waitStateOf(sessionId: string): WaitState {
  return stateOf(heldOf(sessionId))
}

/**
 * Whether a turn is in progress (`agent-session-control` design D3): an own `UserPromptSubmit`, or **any
 * keystroke**, since the last turn end. A keystroke counts because some turns report no start at all (a `!cmd`
 * reports only its `Stop`, measured). `lastKeystrokeAt` is wall-clock ms, the clock of the event files' names.
 */
export function inTurnOf(sessionId: string, keystrokeAt: number | null = lastKeystrokeAt(sessionId)): boolean {
  const held = heldOf(sessionId)
  if (held.submitted) return true
  if (keystrokeAt === null) return false
  return held.turnEndAt === null || keystrokeAt > held.turnEndAt
}

/** The background tasks in flight as of the agent's last report (`remote-background-tasks`), a copy. */
export function backgroundOf(sessionId: string): BackgroundTask[] {
  return heldOf(sessionId).background.map((task) => ({ ...task }))
}

export function pendingRequestOf(sessionId: string): { tool: string; arg: string | null } | null {
  return pendingOf(heldOf(sessionId))
}

/** The open permission requests of a session, first = the one the terminal shows. */
export function openRequestsOf(sessionId: string): OpenRequest[] {
  return heldOf(sessionId).requests.map((request) => ({ ...request }))
}

function snapshotOf(sessionId: string, extra: Partial<WaitSnapshot> = {}): WaitSnapshot {
  const held = heldOf(sessionId)
  return {
    state: stateOf(held),
    pending: pendingOf(held),
    requests: held.requests.map((request) => ({ ...request })),
    transcriptPath: null,
    count: 0,
    turnEnded: false,
    sessionStarted: false,
    inTurn: inTurnOf(sessionId),
    choicesRaised: [],
    finished: [],
    backgroundChanged: false,
    poke: false,
    ...extra,
  }
}

/** 讓測試與其他消費者共用同一個折疊結果。 */
export function foldDrain(sessionId: string, result: DrainResult): WaitSnapshot {
  helds.set(sessionId, result.held)
  if (result.transcriptPath) transcriptPaths.set(sessionId, result.transcriptPath)
  foldTasks(sessionId, result.taskNotes ?? [], result.held.background)
  return snapshotOf(sessionId, {
    transcriptPath: result.transcriptPath,
    count: result.count,
    turnEnded: result.turnEnded,
    sessionStarted: result.sessionStarted,
    choicesRaised: result.choicesRaised,
    finished: result.finished,
    backgroundChanged: result.backgroundChanged,
  })
}

/** Sees every drained batch of every session, with the state before it. */
export type WaitObserver = (sessionId: string, snapshot: WaitSnapshot, previous: WaitState) => void

const observers = new Set<WaitObserver>()

/**
 * A process-wide observer of every drained batch (`remote-notifications`). One registration covers every
 * session, including ones created later, so no per-session wiring can be forgotten — the attention events
 * and the remote session list hang off this. It sees each batch once, after the session's subscribers.
 */
export function observeWaits(observer: WaitObserver): () => void {
  observers.add(observer)
  return () => observers.delete(observer)
}

function publish(sessionId: string, snapshot: WaitSnapshot, previous: WaitState): void {
  for (const subscriber of entries.get(sessionId)?.subscribers ?? []) subscriber(snapshot)
  for (const observer of observers) {
    try {
      observer(sessionId, snapshot, previous)
    } catch (error) {
      console.error(`[agent-wait] observer failed: ${String(error)}`)
    }
  }
}

function tick(sessionId: string): WaitSnapshot {
  const previous = waitStateOf(sessionId)
  const result = drainEvents(sessionId, heldOf(sessionId), { newId })
  const snapshot = foldDrain(sessionId, result)
  // **無論有沒有變化都通知** —— 跟進器要靠每一次 tick 主動 poll 一次紀錄，
  // 那是它「監看負責延遲、主動讀負責保證」的那一半。
  publish(sessionId, snapshot, previous)
  return snapshot
}

/**
 * Reads the session's events now, through the same drain the timer runs (D4 of
 * `remote-prompts-attachments-rename`): a device answer re-checks the open request before every key. The
 * single-drainer rule holds — this is the same code path, and its batch reaches subscribers and observers as
 * any other. A session with no timer (no running process) is not drained; its stored state is returned.
 */
export function refreshWait(sessionId: string): WaitSnapshot {
  if (!entries.has(sessionId)) return snapshotOf(sessionId)
  return tick(sessionId)
}

/**
 * Tells subscribers that what they show may have changed with no event: a request was answered, dismissed,
 * or the desktop typed into its session (`remote-protocol`, the open prompt's answerability).
 */
export function pokeWait(sessionId: string): void {
  if (!entries.has(sessionId) && !helds.has(sessionId)) return
  const previous = waitStateOf(sessionId)
  publish(sessionId, snapshotOf(sessionId, { poke: true }), previous)
}

/** Marks that a device's answer wrote its first key to this request. `false` when it is not open. */
export function markAnswered(sessionId: string, requestId: string, at: number): boolean {
  const held = helds.get(sessionId)
  const request = held?.requests.find((candidate) => candidate.id === requestId)
  if (!request) return false
  request.answeredAt ??= at
  pokeWait(sessionId)
  return true
}

/**
 * A device's denial did not close this request: the Esc closed something shown over the prompt
 * (`remote-answer-after-stray-key` D5). It counts as unanswered again. **The poke is what tells the device**: no agent
 * event follows, and without it the phone would stay on "answered".
 */
export function releaseAnswered(sessionId: string, requestId: string): boolean {
  const request = helds.get(sessionId)?.requests.find((candidate) => candidate.id === requestId)
  if (!request) return false
  request.answeredAt = null
  pokeWait(sessionId)
  return true
}

/**
 * The desktop wrote a device's denial (Esc) to this request: it is no longer open (`agent-event-bridge`, a
 * denied prompt). For the agent's own request, its unmatched tool starts go too and the base state becomes
 * ready — dismissing the agent's own prompt ended its turn in every measured case. A subagent's request
 * leaves the base state alone; its `SubagentStop` follows.
 */
export function dismissRequest(sessionId: string, requestId: string): boolean {
  const held = helds.get(sessionId)
  const request = held?.requests.find((candidate) => candidate.id === requestId)
  if (!held || !request) return false
  held.requests = held.requests.filter((candidate) => candidate.id !== requestId)
  if (request.agentId === null) {
    held.starts = held.starts.filter((start) => start.agentId !== null)
    held.base = 'ready'
    // Every measured dismissal of the agent's own prompt ended its turn, and it reports nothing (D3).
    held.turnEndAt = Date.now()
    held.submitted = false
  }
  pokeWait(sessionId)
  return true
}

/**
 * 訂閱一個 session 的等待狀態。回傳退訂函式。
 *
 * 第一個訂閱者建立計時器，最後一個離開時停掉它 —— **但狀態留著**（它屬於那個 session，
 * 不屬於這次訂閱）。
 */
export function subscribeWait(sessionId: string, subscriber: Subscriber): () => void {
  let entry = entries.get(sessionId)
  if (!entry) {
    entry = {
      subscribers: new Set(),
      timer: setInterval(() => tick(sessionId), WAIT_TICK_MS),
    }
    entries.set(sessionId, entry)
  }
  entry.subscribers.add(subscriber)

  return () => {
    const current = entries.get(sessionId)
    if (!current) return
    current.subscribers.delete(subscriber)
    if (current.subscribers.size > 0) return
    clearInterval(current.timer)
    entries.delete(sessionId)
  }
}

/**
 * The session's process ended (any reason): no prompt of it can be on screen any more. The open requests and
 * the state go; the last transcript location stays, so a view or a wake still follows the right file.
 */
export function forgetRequests(sessionId: string): void {
  resetTasks(sessionId)
  if (!helds.has(sessionId)) return
  // A process that ended has no turn in progress (D3 of `agent-session-control`).
  helds.set(sessionId, heldWait('unknown', Date.now()))
}

/** session 結束時清除。**agent 回報的「對話結束」不是這個訊號。** */
export function clearWait(sessionId: string): void {
  const entry = entries.get(sessionId)
  if (entry) {
    clearInterval(entry.timer)
    entries.delete(sessionId)
  }
  helds.delete(sessionId)
  transcriptPaths.delete(sessionId)
  resetTasks(sessionId)
}

/** 測試用：目前有幾個 session 正在被輪詢。 */
export function activeWaitSessions(): number {
  return entries.size
}

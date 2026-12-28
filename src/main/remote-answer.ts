import type { FinishedCall, OpenRequest, Question } from './agent-events'
import type { RecordState } from './prompt-record'
import { RemoteError } from './remote-frames'

/**
 * A paired device answers the agent's open prompt (`remote-protocol`, D3 / D5 of
 * `remote-prompts-attachments-rename`).
 *
 * ## An answer is the keys a user would press, never text
 *
 * Text and Enter typed into an open prompt approve it (`companion-test-fixes`). So an answer is a short plan of
 * keys, written one at a time, **never including Enter but in one plan** (below). The plans rest on measurements of the real agent
 * (CLI 2.1.300, `docs/lessons/transcript.md`; re-measure after a CLI upgrade):
 *
 * - a permission prompt of `Bash`, `Edit`, `Write`, `Read`, `WebFetch`, `WebSearch`, `EnterWorktree` or an MCP tool
 *   (`mcp__*`, one prompt for every server; CLI 2.1.314) puts a one-time "Yes" first, and `1` picks it without
 *   Enter. Other tools were not measured, so they cannot be allowed from a device;
 * - Esc dismisses any prompt: the agent's own turn ends, and the agent stays in plan mode on a plan approval;
 * - a question's option digits pick a single-choice option and move on, or toggle a several-choice option.
 *   Tab leaves a several-choice question. With more than one question, or a several-choice one, a review
 *   follows, and `1` submits it. **Enter toggles the option under the cursor**, one more reason it is not sent;
 * - **a prompt of exactly one several-choice question is submitted only by Enter on its Submit row** (CLI 2.1.358,
 *   `remote-answer-lone-multi-select`). Its plan first puts the cursor on an option, always: a mouse click moves the
 *   cursor too, and is no keystroke, and from a Submit row reached through the text row the digits tick nothing;
 * - the plan approval with a plan reads `1. Yes, and use auto mode` / `2. Yes, manually approve edits`;
 *   without a plan, `1. Yes, and switch to default`;
 * - every key in one write answered wrongly; 100 ms and 250 ms gaps both answered right.
 *
 * ## Before every key, six checks
 *
 * The open requests are read again (`refreshWait`), and the key is written only if:
 * 1. exactly one request is open (queued prompts: only the first is on screen);
 * 2. it is the one answered;
 * 3. no deciding keystroke (`pty-input.ts`) was typed into the session since its tool call started: a digit,
 *    Enter or Esc may have answered or dismissed it, which reports no event before the tool ends, or at all.
 *    Measured (CLI 2.1.325): after the desktop allowed a command, a device's Esc interrupted it and its `1` stayed
 *    in the input box. **A key a question or a plan approval is known to have survived does not count**: the agent's
 *    record still holds its call without a result (`prompt-record.ts`, `remote-answer-after-stray-key`). It is ordinary
 *    typing then, check 4;
 * 4. nothing else was typed since then either, unless the device sent `despiteTyped`: then nothing since the
 *    desktop received the answer (a keystroke count read on arrival, `remote-answer-despite-typed` D2). Moving keys
 *    can leave the cursor on a text row or another question, so the client warns its user first, and the answer starts
 *    with keys that bring the cursor back (`homingKeys`);
 * 5. its agent reported no other tool start or finish since then (`OpenRequest.stirred`);
 * 6. no earlier answer was written to it (an allowed tool runs for minutes before it closes).
 *
 * The agent waits for its tool-start hook before it shows a prompt, so a prompt that replaced the answered one
 * is known before the next key.
 *
 * ## The plan with Enter reads the agent's record before every key
 *
 * Once that prompt is gone, its keys recall an earlier prompt into the input box, add the digits, and Enter sends it
 * (measured). So each key needs the record to hold the call and no result at that moment (`prompt-record.ts`); the six
 * checks run again after the read, with nothing awaited before the write.
 *
 * ## A denial is checked against the agent's record
 *
 * Esc can close a transcript view shown over the prompt, also one opened before the prompt appeared, and leave the
 * prompt open. Reading the session as ready then lets a reply's text and Enter answer it (measured, CLI 2.1.358). So
 * the request ends only when the record does not say it is still open (`settleDenial`).
 */

/** Tools whose permission prompt was measured to put a one-time approval first. */
export const ALLOW_ONCE_TOOLS: ReadonlySet<string> = new Set(['Bash', 'Edit', 'Write', 'Read', 'WebFetch', 'WebSearch', 'EnterWorktree'])

/** Every MCP tool gets the same prompt, whatever its server: `1. Yes` / `2. Yes, and don't ask again…` / `3. No`. */
const MCP_TOOL = /^mcp__[^_]/

export function canAllowOnce(tool: string): boolean {
  return ALLOW_ONCE_TOOLS.has(tool) || MCP_TOOL.test(tool)
}

export const KEY_GAP_MS = 250
export const CONFIRM_MS = 3000

const ESC = '\x1b'
const TAB = '\t'
const UP = '\x1b[A'
const LEFT = '\x1b[D'
const END = '\x1b[F'
const ENTER = '\r'

/** How often a denial looks for its result in the agent's record, for `CONFIRM_MS` at most. */
export const DENIAL_POLL_MS = 100

export type AnswerDecision = 'allow' | 'deny' | 'answer' | 'approve' | 'approve-auto'
export const DECISIONS: readonly AnswerDecision[] = ['allow', 'deny', 'answer', 'approve', 'approve-auto']

export type AnswerOutcome = 'sent' | 'partial' | 'confirmed' | 'mismatch'

/**
 * Why a device may not answer: the first that holds, in this order (`remote-answer-despite-typed` D1). `typed` is
 * last, so it means "keys were typed, none of them can have answered or dismissed the prompt, and nothing else blocks":
 * the one a client may override.
 */
export type BlockedBy = 'open' | 'size' | 'answered' | 'stirred' | 'decisive' | 'typed'

type Answerability = { answerable: boolean; blockedBy?: BlockedBy }

export type PromptView =
  | ({ id: string; kind: 'permission'; tool: string; arg: string | null; canAllow: boolean; open: number } & Answerability)
  | ({ id: string; kind: 'question'; questions: Question[]; open: number } & Answerability)
  | ({ id: string; kind: 'plan'; plan: string | null; choices: AnswerDecision[]; open: number } & Answerability)

type Kind = PromptView['kind']

export function kindOf(request: OpenRequest): Kind {
  if (request.tool === 'AskUserQuestion') return 'question'
  if (request.tool === 'ExitPlanMode') return 'plan'
  return 'permission'
}

/** 1 to 4 questions, each with 1 to 8 options: digits then always name listed options. */
export function questionsAnswerable(questions: Question[] | null): questions is Question[] {
  if (!questions || questions.length < 1 || questions.length > 4) return false
  return questions.every((question) => question.options.length >= 1 && question.options.length <= 8)
}

const after = (time: number | null, at: number): boolean => time !== null && time > at

/** Whether a deciding key typed after `at` may have ended the prompt; `cleared` is `PromptRecord.clearedThrough`. */
const decided = (lastDecisive: number | null, at: number, cleared: number | null): boolean =>
  after(lastDecisive, at) && !(cleared !== null && lastDecisive !== null && cleared >= lastDecisive)

/** The first block of the first open request, or `null` when a device may answer it (check 2 is the caller's id). */
export function blockOf(
  requests: OpenRequest[],
  lastKeystroke: number | null,
  lastDecisive: number | null,
  cleared: number | null = null,
): BlockedBy | null {
  const request = requests[0]
  if (requests.length !== 1) return 'open'
  if (kindOf(request) === 'question' && !questionsAnswerable(request.questions)) return 'size'
  if (request.answeredAt !== null) return 'answered'
  if (request.stirred) return 'stirred'
  if (decided(lastDecisive, request.at, cleared)) return 'decisive'
  if (after(lastKeystroke, request.at)) return 'typed'
  return null
}

/** What a device is told about the open prompt (`conversation.wait`'s `prompt`), or `null`. */
export function promptView(
  requests: OpenRequest[],
  lastKeystroke: number | null,
  lastDecisive: number | null,
  cleared: number | null = null,
): PromptView | null {
  const request = requests[0]
  if (!request) return null
  const block = blockOf(requests, lastKeystroke, lastDecisive, cleared)
  const answerability: Answerability = block === null ? { answerable: true } : { answerable: false, blockedBy: block }
  const open = requests.length
  switch (kindOf(request)) {
    case 'question':
      return { id: request.id, kind: 'question', questions: request.questions ?? [], ...answerability, open }
    case 'plan':
      return {
        id: request.id,
        kind: 'plan',
        plan: request.plan,
        choices: request.plan === null ? ['approve', 'deny'] : ['approve', 'approve-auto', 'deny'],
        ...answerability,
        open,
      }
    default:
      return {
        id: request.id,
        kind: 'permission',
        tool: request.tool,
        arg: request.arg,
        canAllow: canAllowOnce(request.tool),
        ...answerability,
        open,
      }
  }
}

export interface KeyPlan {
  keys: string[]
  /** What the agent records when the answer took: the question's answers, or the plan's permission mode. */
  expect?: { answers: Record<string, string> } | { mode: string }
}

function notAnswerable(message: string): RemoteError {
  return new RemoteError('NOT_ANSWERABLE', message)
}

function selectionsFor(questions: Question[], raw: unknown): number[][] {
  if (!Array.isArray(raw) || raw.length !== questions.length) {
    throw new RemoteError('BAD_PARAMS', '`selections` must hold one entry per question')
  }
  return questions.map((question, index) => {
    const entry = raw[index]
    if (!Array.isArray(entry) || entry.length === 0) throw new RemoteError('BAD_PARAMS', `question ${index + 1} needs a choice`)
    const chosen = entry.map((value) => {
      if (!Number.isInteger(value) || value < 0 || value >= question.options.length) {
        throw new RemoteError('BAD_PARAMS', `question ${index + 1} has no option ${String(value)}`)
      }
      return value as number
    })
    if (new Set(chosen).size !== chosen.length) throw new RemoteError('BAD_PARAMS', `question ${index + 1} names an option twice`)
    if (!question.multiSelect && chosen.length !== 1) throw new RemoteError('BAD_PARAMS', `question ${index + 1} takes one choice`)
    return [...chosen].sort((a, b) => a - b)
  })
}

/** A prompt of exactly one several-choice question: it has a Submit row of its own, and no review after Tab. */
const loneSeveral = (questions: Question[]): boolean => questions.length === 1 && questions[0].multiSelect

/** The keys for a decision on a request, or a refusal. Pure. */
export function planKeys(request: OpenRequest, decision: AnswerDecision, selections?: unknown): KeyPlan {
  const kind = kindOf(request)
  if (decision === 'deny') return { keys: [ESC] }
  if (kind === 'permission') {
    if (decision !== 'allow') throw notAnswerable(`\`${decision}\` does not answer a permission prompt`)
    if (!canAllowOnce(request.tool)) throw notAnswerable(`${request.tool} cannot be allowed from a device`)
    return { keys: ['1'] }
  }
  if (kind === 'plan') {
    if (decision === 'approve') return { keys: [request.plan === null ? '1' : '2'], expect: { mode: 'default' } }
    if (decision === 'approve-auto') {
      if (request.plan === null) throw notAnswerable('approving with auto mode needs a plan')
      return { keys: ['1'], expect: { mode: 'auto' } }
    }
    throw notAnswerable(`\`${decision}\` does not answer a plan approval`)
  }
  if (decision !== 'answer') throw notAnswerable(`\`${decision}\` does not answer a question`)
  const questions = request.questions
  if (!questionsAnswerable(questions)) throw notAnswerable('this question cannot be answered from a device')
  const chosen = selectionsFor(questions, selections)
  // Back from the review, to the Submit row, over the text row, onto the last option.
  const keys: string[] = loneSeveral(questions) ? [LEFT, TAB, UP, UP] : []
  const answers: Record<string, string> = {}
  questions.forEach((question, index) => {
    for (const option of chosen[index]) keys.push(String(option + 1))
    if (question.multiSelect) keys.push(TAB)
    answers[question.question] = chosen[index].map((option) => question.options[option].label).join(', ')
  })
  // One single-choice question submits on its digit, one several-choice question on its Submit row; anything else ends
  // on the review.
  if (loneSeveral(questions)) keys.push(ENTER)
  else if (questions.length > 1) keys.push('1')
  return { keys, expect: { answers } }
}

/**
 * The keys that bring a prompt typed into on the desktop back to where an answer's keys expect it
 * (`remote-answer-after-stray-key` D4; measured, CLI 2.1.358). None of them answers anything.
 *
 * End goes to the text row from any option and stays there; Up from it is the last option. Up alone wraps from the first
 * option onto the text row, and Left does nothing on a text row, hence End, Up before each Left. N Lefts, because the
 * review is one past the last question. In a several-choice question End does nothing and Up could reach its text row,
 * so a prompt with one only gets the Lefts; a prompt of just that question has its own in its plan.
 */
export function homingKeys(request: OpenRequest): string[] {
  const kind = kindOf(request)
  // The prompt without plan text has no feedback row.
  if (kind === 'plan') return request.plan === null ? [] : [END, UP]
  if (kind !== 'question') return []
  const questions = request.questions ?? []
  const many = questions.length > 1
  if (questions.some((question) => question.multiSelect)) return many ? questions.map(() => LEFT) : []
  return [...(many ? questions.flatMap(() => [END, UP, LEFT]) : []), END, UP]
}

export interface AnswerDeps {
  /** Reads the session's events now and returns its open requests (`refreshWait` + `openRequestsOf`). */
  refresh(sessionId: string): OpenRequest[]
  lastKeystrokeAt(sessionId: string): number | null
  lastDecisiveAt(sessionId: string): number | null
  /** The deciding key the open prompt is known to have survived (`prompt-record.ts`). */
  clearedThrough(sessionId: string): number | null
  /** How many keystrokes the session received so far (`pty-input.ts` `keystrokeSeq`). */
  keystrokeSeq(sessionId: string): number
  /** Writes one key as an answer's own (`origin: 'answer'`); `false` when the session has no pty. */
  write(sessionId: string, key: string): boolean
  markAnswered(sessionId: string, requestId: string, at: number): void
  dismiss(sessionId: string, requestId: string): void
  /** The request counts as unanswered again, and its followers are told. */
  release(sessionId: string, requestId: string): void
  /** What the agent's record says about a call now. */
  recordState(sessionId: string, toolUseId: string): Promise<RecordState>
  /** Resolves with the call's end when it arrives within `ms`, else `null`. */
  awaitFinished(sessionId: string, toolUseId: string, ms: number): Promise<FinishedCall | null>
  delay(ms: number): Promise<void>
  now(): number
}

function matches(expect: NonNullable<KeyPlan['expect']>, finished: FinishedCall): boolean {
  if ('mode' in expect) return finished.permissionMode === expect.mode
  if (!finished.answers) return false
  return Object.entries(expect.answers).every(([question, labels]) => finished.answers?.[question] === labels)
}

/**
 * After a denial's Esc: ends the request, unless the agent's record says its prompt is still open. `seq` is the
 * keystroke count when Esc was written: with a key typed since, a result may be that key's (a plan rejected with
 * feedback goes on working), so the request is left to the agent's events.
 */
async function settleDenial(deps: AnswerDeps, sessionId: string, request: OpenRequest, seq: number): Promise<AnswerOutcome> {
  // A subagent's record is another file; without a call id there is nothing to look for.
  if (request.agentId === null && request.toolUseId !== null) {
    for (let waited = 0; ; waited += DENIAL_POLL_MS) {
      const state = await deps.recordState(sessionId, request.toolUseId)
      if (state === 'unknown') break
      if (state === 'open' && waited < CONFIRM_MS) {
        await deps.delay(DENIAL_POLL_MS)
        continue
      }
      const open = deps.refresh(sessionId).some((candidate) => candidate.id === request.id)
      if (state === 'open' || deps.keystrokeSeq(sessionId) !== seq) {
        deps.release(sessionId, request.id)
        return 'partial'
      }
      if (!open) return 'sent'
      break
    }
  }
  deps.dismiss(sessionId, request.id)
  return 'sent'
}

/**
 * Writes a device's answer. Call it inside the session's queue (`runQueued`). Throws `PROMPT_GONE` when the
 * first key is withheld, and the refusals of `planKeys`.
 *
 * `typedThrough` is the session's keystroke count when the desktop received an answer sent `despiteTyped`, read
 * before the queue: moving keystrokes up to it do not withhold a key, and any keystroke after it does.
 */
export async function writeAnswer(
  deps: AnswerDeps,
  sessionId: string,
  promptId: string,
  decision: AnswerDecision,
  selections?: unknown,
  typedThrough?: number,
): Promise<AnswerOutcome> {
  const first = deps.refresh(sessionId)
  const request = first.find((candidate) => candidate.id === promptId)
  if (!request) throw new RemoteError('PROMPT_GONE', 'that prompt is no longer open', { open: first.length })
  const plan = planKeys(request, decision, selections)
  // Only over typing the client warned about: an untouched prompt's cursor is where the keys expect it.
  if (decision !== 'deny' && typedThrough !== undefined && after(deps.lastKeystrokeAt(sessionId), request.at)) {
    plan.keys.unshift(...homingKeys(request))
  }

  // Only this plan can send what an input box holds, so only it needs the record's word for every key.
  const submits = plan.keys.at(-1) === ENTER
  const clear = (requests: OpenRequest[], index: number): boolean => {
    const current = requests[0]
    const typed =
      typedThrough === undefined
        ? after(deps.lastKeystrokeAt(sessionId), current?.at ?? Infinity)
        : deps.keystrokeSeq(sessionId) !== typedThrough
    return (
      current?.id === promptId &&
      requests.length === 1 &&
      !current.stirred &&
      !decided(deps.lastDecisiveAt(sessionId), current.at, deps.clearedThrough(sessionId)) &&
      !typed &&
      (current.answeredAt === null || index > 0)
    )
  }
  const gone = (requests: OpenRequest[]): RemoteError =>
    new RemoteError('PROMPT_GONE', 'that prompt cannot be answered from a device now', { open: requests.length })

  for (let index = 0; index < plan.keys.length; index += 1) {
    let requests = index === 0 ? first : deps.refresh(sessionId)
    let ok = clear(requests, index)
    if (ok && submits) {
      // A subagent's record is another file; without a call id there is nothing to look for.
      const readable = request.agentId === null && request.toolUseId !== null
      const state = readable ? await deps.recordState(sessionId, request.toolUseId as string) : 'unknown'
      if (index === 0 && state === 'unknown') throw notAnswerable('the agent\'s record does not show this question open')
      // The read took time: what was checked before it may no longer hold.
      requests = deps.refresh(sessionId)
      ok = state === 'open' && clear(requests, index)
    }
    if (!ok) {
      if (index === 0) throw gone(requests)
      return 'partial'
    }
    if (index === 0) deps.markAnswered(sessionId, promptId, deps.now())
    if (!deps.write(sessionId, plan.keys[index])) {
      if (index === 0) throw new RemoteError('NOT_FOUND', 'the session has no running process')
      return 'partial'
    }
    if (index < plan.keys.length - 1) await deps.delay(KEY_GAP_MS)
  }

  if (decision === 'deny') return settleDenial(deps, sessionId, request, deps.keystrokeSeq(sessionId))
  if (!plan.expect || request.toolUseId === null) return 'sent'
  const finished = await deps.awaitFinished(sessionId, request.toolUseId, CONFIRM_MS)
  if (!finished) {
    // Every key written and the prompt still there: a view swallowed them, or they unticked the only choice. The
    // answered mark stays: a second answer would invert what is ticked now.
    if (submits && (await deps.recordState(sessionId, request.toolUseId)) === 'open') return 'partial'
    return 'sent'
  }
  return matches(plan.expect, finished) ? 'confirmed' : 'mismatch'
}

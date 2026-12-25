import { z } from 'zod'
import {
  COMPACT_RETRY_GROWTH,
  type CompactionReport,
  compact,
  SUMMARIZE_REQUEST,
} from './compact.js'
import {
  CUT_CALL_OUTPUT,
  CUT_OFF,
  DEFAULT_FINAL_RESPONSE_DIRECTIVE,
  EMPTY_REPLY,
  harnessNote,
  isHarnessNote,
  isPersonMessage,
  refusedForPicture,
  requestTokens,
  sizeOf,
  stubOldImages,
  WRITTEN_CALL,
  withoutImages,
} from './context.js'
import { type DoomVerdict, DoomWatch, identityOf, responseText } from './doom.js'
import { minutesLeft } from './job.js'
import {
  fromWire,
  type ModelCallUsage,
  postResponse,
  type ResponseEvent,
  ResponsesError,
  toWire,
  usageOf,
  type WireResponse,
} from './responses-api.js'
import { danglingCalls, LOST_TOOL_ERROR, LOST_TOOL_OUTPUT, replayable } from './saved-items.js'
import type { SavedState } from './state.js'
import {
  type Deferred,
  type FunctionTool,
  ImageResult,
  type Tool,
  type ToolContext,
  toolDefinition,
} from './tool.js'

/**
 * Our own agent loop, in place of the SDK's `callModel`: one re-entrant function, `runLoop`, that
 * sends `POST /responses`, runs the tools the model calls and saves the conversation in the SDK's
 * version-1 form, in the SDK's order of operations.
 */

/** What the loop logs through: pino's logger, or anything with these two methods. */
export interface Logger {
  info(fields: unknown, message?: string): void
  warn(fields: unknown, message?: string): void
}

/** A content part of the person's message, in the Agent SDK's saved spelling. */
export type ResponsesPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; detail: 'auto'; imageUrl: string }
  | { type: 'input_file'; filename: string; fileUrl: string }

/** A call as the model sent it; `args` trimmed and JSON-parsed ({} when blank or not JSON). */
export interface LoopCall {
  callId: string
  name: string
  args: unknown
}

/** A call the loop answers itself, unrun: the model reads `block`, the step line `summary`. */
export type Block = { block: string; summary: string; denial?: boolean }
export type AskVerdict = 'run' | 'ask' | Block

export type ToolEnd =
  | { ok: true; output: unknown; durationMs: number }
  | { ok: true; deferred: string; durationMs: number }
  | { ok: false; error: unknown; durationMs: number }
  | { ok: false; blocked: { summary: string; denial: boolean }; durationMs: 0 }

export interface ModelCallDone {
  response: WireResponse
  usage: ModelCallUsage
  durationMs: number
  final: boolean
  /**
   * A request asked aside (a compaction's summary, a job's verdict): nothing of it streamed, and
   * it measures no context.
   */
  quiet?: boolean
}

export type StopReason =
  | 'max_steps'
  | 'max_usd'
  | 'max_time'
  | 'stop_condition'
  | 'doom_loop'
  | 'output_cap'

export type LoopEnd = { state: SavedState } & (
  | { status: 'done'; reason: 'reply' | StopReason }
  | { status: 'waiting_approval' }
  | { status: 'waiting_children' }
  | { status: 'cancelled' }
)

export interface LoopSpec {
  apiKey: string
  baseUrl: string
  user: string
  sessionId: string
  instructions: string
  /** Fixed for the run; `send` may withhold definitions. */
  tools: readonly Tool[]
  /** The state the run starts from and how it is saved; a caller that keeps none saves nothing. */
  state: { loaded: SavedState; save(state: SavedState): Promise<void> }
  /** The person's message; null on a resume or a retry of the same run. */
  input: string | ResponsesPart[] | null
  /** A harness note sent right after `input`, saved with it: the day (chat's `dayNote`). */
  note?: string
  /**
   * Only when `loaded` is awaiting_approval and every held call is decided: all of them, in the
   * person's order. A denied one is approved too, and `io.block` answers it with its next step.
   */
  decisions?: { approve: readonly string[] }
  /**
   * The routing fields of each request, SDK-shaped (camelCase): model, models, provider, plugins,
   * reasoning, maxOutputTokens, maxToolCalls. `previous`: the calls whose outputs it carries.
   */
  request(turn: { final: boolean; previous: readonly LoopCall[] }): Record<string, unknown>
  /** `fetch` unless set (chat and motion: the transport's `request`). */
  send?(request: Request): Promise<Response>
  requestTimeoutMs: number
  /** A request's limit in all, in place of `requestLimitMs` (`postResponse`'s `limitMs`). */
  requestLimitMs?: number
  /** Tool rounds this attempt may run (the SDK's `stepCountIs`). */
  maxSteps: number
  capUsd?: number
  spentUsd?(): number
  /** When the run must stop, as a clock time; a function is read at each stop, for a deadline that moves with the work. */
  deadlineMs?: number | (() => number)
  stop?(): boolean
  /**
   * What the person said while the run worked. Drained after each tool round that a request follows;
   * each string goes in as the person's message, after the round's outputs and before that request.
   */
  steer?(): string[]
  /** One harness note once 80% of the steps, the dollars or the time is used. */
  wrapUpNote?: string
  /**
   * A job's second look: the first time the model replies without a call after tool work since
   * the person's message, the loop answers with this note and goes on; the next such reply ends
   * the run. Never once a stop reason holds, and once a turn, across attempts: the note is saved.
   */
  finishCheck?: string
  /**
   * A job's verdict on its own report. Each time the model replies without a call once the finish
   * check is behind it, the loop asks `request` aside: of the whole conversation as it stands, with
   * nothing of the question or its answer streamed or kept. An answer that begins "unfinished"
   * while under 80% of the steps, the dollars and the time is used adds `sendBack` as a note, with
   * the minutes left when the run has a clock, and the run goes on; `SEND_BACKS` times a turn at
   * most, across attempts (the notes are saved). Any other answer, a call, a request that fails,
   * or a run that reached a stop while it was asked leaves the report as the end.
   */
  verdict?: { request: string; sendBack: string }
  /**
   * true: the round the stop halts still runs, then one request for the final answer. false: the
   * run is done at the stop and the halted calls do not run, except on a doom stop armed by a
   * repeated call: only that call is blocked, the rest of its round (finish too) runs, then done.
   */
  finalAnswer: boolean
  /** How many calls run at once; all of a response's when absent. */
  concurrency?: number
  /** Top-level `cache_control: {type: 'ephemeral'}`. */
  cache?: boolean
  /**
   * Chat: before a tool round's follow-up, once the measured context (the last call's input and
   * output tokens, and what was added since) reaches `atTokens`, the conversation is summarized
   * (`compact`) and goes on from the summary; never while a deferred call works. After a summary,
   * or a failed one, the next waits until the context grew `COMPACT_RETRY_GROWTH` past it.
   */
  compaction?: {
    atTokens: number
    /** The context the first summary waits for: a failed one at the run's start set it. */
    floor?: number
    /** The fallback summary's routing fields; null when the request is free and gets none. */
    fallbackRequest(): Record<string, unknown> | null
    onCompacted(report: CompactionReport): Promise<void>
  }
  /** Stops requests and the starting of calls. */
  signal: AbortSignal
  /** What tools get as their signal; `signal` when absent. */
  toolSignal?: AbortSignal
  now?(): number
  log: Logger
}

export interface LoopIo {
  /** Every frame of every answer, as sent. */
  onEvent?(event: ResponseEvent): Promise<void>
  /** After an answer is read, before anything uses it. */
  onModelCall(call: ModelCallDone): Promise<void>
  /**
   * A known tool with valid JSON that is not doom-blocked, before its schema check; on a resume
   * every decided call, its tool offered or not.
   */
  block?(call: LoopCall, phase: 'new' | 'approved'): Promise<Block | null>
  /** New calls that passed `block` and the schema; `input` is the schema's parse. */
  ask?(call: LoopCall, input: unknown): Promise<AskVerdict>
  /** Every call that gets an output this attempt, in call order, after every check, before any starts. */
  onToolCall?(call: LoopCall): Promise<void>
  /** A blocked or invalid call right after its `onToolCall`; a started one as it ends, once saved. */
  onToolEnd?(call: LoopCall, end: ToolEnd): Promise<void>
}

/** The step lines of calls the loop answers itself; a test in the api holds them to the app's. */
export const REPEATED_CALL_SUMMARY = 'Repeated call'
export const NOT_STARTED_SUMMARY = 'Not started'
export const HALTED_SUMMARY = 'Halted'
/** Cut-off replies continued in a row (text, thinking or calls) before the run ends `output_cap`. */
export const CUT_OFFS_IN_A_ROW = 2
/** The most a turn asks again after a reply with no words and no call (`EMPTY_REPLY`). */
export const EMPTY_REPLIES = 2
/** The most a job is sent back to work in one turn on its own verdict (`LoopSpec.verdict`). */
export const SEND_BACKS = 2
/**
 * How often a request is asked again when its stream failed before it wrote anything but thinking:
 * at once, then after `STREAM_RETRY_MS`, and only while the tries so far took under
 * `STREAM_RETRY_WITHIN_MS`. A provider's drop comes in the first seconds; a run plans its time for
 * one request (`attemptMs`), so a stream that failed late is left to
 * the job's retry or the next model. Nothing of such a stream reached the person or the state, so
 * the retry leaves no trace; a long run meets several such drops.
 */
const STREAM_RETRIES = 2
const STREAM_RETRY_MS = 1000
const STREAM_RETRY_WITHIN_MS = 30_000

/** A made-up call's answer names the run's tools, so the model can pick a real one (stress B3). */
export const unknownToolOutput = (name: string, tools: readonly object[] = []) => {
  const names = tools.flatMap((tool) =>
    'function' in tool ? [(tool as FunctionTool).function.name] : [],
  )
  if (names.length === 0)
    return `There is no tool named "${name}". Call one of the tools you were given.`
  const listed =
    names.length > 30
      ? `${names.slice(0, 30).join(', ')} and ${names.length - 30} more`
      : names.join(', ')
  return `There is no tool named "${name}". The tools you have: ${listed}. Call one of them.`
}
export const badJsonOutput = (name: string) =>
  `The arguments for ${name} were not valid JSON. Call it again with a JSON object that matches its schema.`
export const badArgsOutput = (name: string, detail: string) =>
  `The arguments for ${name} do not match its schema:\n${detail}\nCall it again with arguments that match.`
export const repeatedCallOutput = (name: string, rounds: number) =>
  `${name} was called the same way in ${rounds} rounds in a row, so this call did not run: its result would not change. Take a different approach.`
export const deferWaitsOutput = (name: string) =>
  `${name} did not start because another call of this turn waits for the person. Call it again once they have answered.`
export const notStartedOutput = (name: string) =>
  `${name} did not start because the run stopped. Call it again if it is still needed.`
export const doomHaltOutput = (verdict: DoomVerdict) =>
  `Run halted by doom-loop detection: ${verdict.message}`
export { CUT_CALL_OUTPUT, CUT_OFF }

/** The parts of a response's messages. */
const partsOf = (response: WireResponse): Row[] =>
  response.output.flatMap((item) =>
    item.type === 'message' && Array.isArray(item.content) ? item.content.filter(isRecord) : [],
  )

/** Whether a response says anything: a message with text in it, or a refusal. */
function said(response: WireResponse): boolean {
  return partsOf(response).some(
    (part) => part.type === 'refusal' || (typeof part.text === 'string' && part.text.trim() !== ''),
  )
}

/** The markup a model's call leaks into its text when it does not go out as a call. */
const CALL_MARKUP = /<[｜|]?tool[▁_ ]?calls?[▁_ ]?begin[｜|]?>|<\/?tool_call>|<function=/

/**
 * Whether a reply writes a call to one of the run's tools out as text: leaked call markup, or a tool's name
 * called with a named argument or a quoted one (`edit(path=`, `write("a.py"`), which prose about code
 * seldom does with these names; a method (`file.read("x")`) is not one.
 */
function wroteCall(response: WireResponse, definitions: Row[]): boolean {
  const text = partsOf(response)
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('\n')
  if (text === '') return false
  if (CALL_MARKUP.test(text)) return definitions.length > 0
  return definitions.some(
    (tool) =>
      typeof tool.name === 'string' &&
      new RegExp(`(?<![.\\w])${tool.name.replace(/[^\w]/g, '\\$&')}\\(\\s*(?:\\w+\\s*=|["'])`).test(
        text,
      ),
  )
}

type Row = Record<string, unknown>
/** An output as the SDK keeps it unsent: `{callId, name, output}`, or `output: null` with `error`. */
type Unsent = { callId: string; name: string; output: unknown; error?: string }
type AsyncEntry = {
  callId: string
  taskId: string
  name: string
  mode: 'defer'
  status: string
  startedAt: number
}

/** A call of the response being handled, with what the checks made of it. */
interface Call extends LoopCall {
  raw: string
  badJson: boolean
  /** The output limit cut it mid-write: kept with `{}` and answered `CUT_CALL_OUTPUT`, unrun. */
  cut?: boolean
  tool?: FunctionTool
  /** Set by the checks: run with this input, hold for the person, or answer at once. */
  plan?: { run: unknown } | { ask: true } | { end: ToolEnd; text: string }
}

class DeferredCall implements Deferred {
  constructor(readonly taskId: string) {}
}

const isRecord = (value: unknown): value is Row =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * A request's body as the SDK builds it: the routing fields, the instructions, `input`, the tools
 * (`definitions`, when the caller already built them) and the fixed fields. The run's start
 * builds its compaction summary with it too, so the summary reads the same cached prefix.
 */
export function requestBody(
  spec: Pick<LoopSpec, 'request' | 'instructions' | 'tools' | 'user' | 'sessionId' | 'cache'>,
  input: unknown[],
  turn: { final: boolean; previous: readonly LoopCall[] },
  definitions = spec.tools.map(toolDefinition),
): Row {
  return {
    ...(toWire(spec.request(turn)) as Row),
    instructions: spec.instructions,
    input: toWire(input),
    ...(definitions.length > 0 && { tools: definitions }),
    user: spec.user,
    session_id: spec.sessionId,
    store: false,
    stream: true,
    service_tier: 'auto',
    ...(spec.cache && { cache_control: { type: 'ephemeral' } }),
    ...(turn.final && definitions.length > 0 && { tool_choice: 'none' }),
  }
}

/** The SDK's parse of a call's arguments: trimmed, blank is {}, anything else JSON or bad. */
function parseArgs(raw: string): { args: unknown; badJson: boolean } {
  const trimmed = raw.trim()
  if (trimmed === '') return { args: {}, badJson: false }
  try {
    return { args: JSON.parse(trimmed), badJson: false }
  } catch {
    return { args: {}, badJson: true }
  }
}

/**
 * `args` with each top-level string its field's schema refuses, but takes once JSON-parsed (a
 * number, list, object, boolean or null), decoded. OpenRouter has handed Anthropic models'
 * arguments back as JSON text; a string field keeps "5".
 */
export function decodeJsonText(schema: z.ZodObject, args: unknown): unknown {
  if (!isRecord(args)) return args
  let decoded: Row | undefined
  for (const [key, value] of Object.entries(args)) {
    // Own keys only: a key such as "constructor" would find Object.prototype's method.
    const field = Object.hasOwn(schema.shape, key) ? (schema.shape[key] as z.ZodType) : undefined
    if (!field || typeof value !== 'string' || field.safeParse(value).success) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(value)
    } catch {
      continue
    }
    if (typeof parsed === 'string' || !field.safeParse(parsed).success) continue
    decoded ??= { ...args }
    decoded[key] = parsed
  }
  return decoded ?? args
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)

/** The SDK's content-array rule: a list of input parts is sent as it is, anything else as JSON. */
const isContentArray = (value: unknown) =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(
    (part) =>
      isRecord(part) && ['input_text', 'input_image', 'input_file'].includes(String(part.type)),
  )

/** An unsent output as an item (the SDK's `unsentResultsToAPIFormat`). */
function outputItem(entry: Unsent): Row {
  const output = entry.error
    ? JSON.stringify({ error: entry.error })
    : isContentArray(entry.output)
      ? entry.output
      : JSON.stringify(entry.output ?? null)
  return {
    type: 'function_call_output',
    id: `output_${entry.callId}`,
    callId: entry.callId,
    output,
  }
}

/** `entries` merged into `existing` by call id, the others kept (the SDK's async-pause merge). */
function mergeAsync(existing: unknown, entries: readonly AsyncEntry[]): unknown[] | undefined {
  const kept = (Array.isArray(existing) ? existing : []).filter(
    (entry) => !entries.some((added) => added.callId === (entry as Row).callId),
  )
  const merged = [...kept, ...entries]
  return merged.length > 0 ? merged : undefined
}

/** Whether saving outputs for `answered` parks the run: a working, non-orphaned task of one of them. */
function parks(pending: unknown, answered: ReadonlySet<string>): boolean {
  return (Array.isArray(pending) ? pending : []).some(
    (entry) =>
      isRecord(entry) &&
      entry.status === 'working' &&
      entry.orphaned !== true &&
      typeof entry.callId === 'string' &&
      answered.has(entry.callId),
  )
}

/**
 * Whether a deferred call is still to settle its output into the history: a summary must keep it. An
 * orphaned entry (its run was stopped or failed) never settles, so it does not hold the summary back.
 */
function settling(pending: unknown): boolean {
  return (Array.isArray(pending) ? pending : []).some(
    (entry) => isRecord(entry) && entry.status === 'working' && entry.orphaned !== true,
  )
}

/** Whether a streamed event shows the person, or the run's records, something of the answer. */
function leavesTrace(event: ResponseEvent): boolean {
  if (event.type === 'response.output_text.delta') return true
  if (event.type !== 'response.output_item.added' && event.type !== 'response.output_item.done')
    return false
  return !isRecord(event.item) || event.item.type !== 'reasoning'
}

/**
 * One model request, asked again (`STREAM_RETRIES`) when its stream failed before it wrote anything
 * but thinking; `quiet` streams nothing to `io.onEvent`. The loop's rounds and /compact's summary both
 * go through it.
 */
async function postRetried(
  spec: LoopSpec,
  io: Pick<LoopIo, 'onEvent' | 'onModelCall'>,
  body: Row,
  final: boolean,
  quiet: boolean,
): Promise<WireResponse> {
  const now = spec.now ?? Date.now
  const asked = now()
  for (let tries = 0; ; tries++) {
    const started = now()
    let traced = false
    try {
      const response = await postResponse({
        baseUrl: spec.baseUrl,
        apiKey: spec.apiKey,
        body,
        send: spec.send ?? ((request) => fetch(request)),
        signal: spec.signal,
        timeoutMs: spec.requestTimeoutMs,
        limitMs: spec.requestLimitMs,
        onEvent: async (event) => {
          traced ||= leavesTrace(event)
          if (!quiet) await io.onEvent?.(event)
        },
      })
      await io.onModelCall({
        response,
        usage: usageOf(response.usage),
        durationMs: now() - started,
        final,
        quiet,
      })
      return response
    } catch (error) {
      // A provider's refusal (4xx) says the same next time; a stream that wrote text cannot be unsaid.
      const dropped = error instanceof ResponsesError && (error.statusCode ?? 500) >= 500 && !traced
      const late = now() - asked >= STREAM_RETRY_WITHIN_MS
      if (!dropped || tries >= STREAM_RETRIES || late || spec.signal.aborted) throw error
      spec.log.warn(
        { tries, said: error.message },
        'the model stream failed before its reply; asking again',
      )
      if (tries > 0) await new Promise((done) => setTimeout(done, STREAM_RETRY_MS))
    }
  }
}

/**
 * `/compact`: the summary `compactRound` asks for, asked now of the saved conversation whatever its
 * size, with the person's `focus` (none when blank) added to the request. The body is the loop's
 * own, its instructions and tools as `spec` gives them, so it reads the same cached prefix. The new
 * conversation is saved through `spec.state.save` and reported to `spec.compaction.onCompacted`;
 * null when nothing older than the newest turn would go, or while a deferred call is still to settle
 * (the reason logged), so nothing was asked. No fallback model. A stream that drops before its reply
 * is asked again, as the loop's own requests are; a request that fails throws its error, and nothing is
 * reported.
 */
export async function compactSaved(
  spec: LoopSpec,
  io: Pick<LoopIo, 'onModelCall'>,
  focus: string,
): Promise<CompactionReport | null> {
  const now = spec.now ?? Date.now
  const loaded = spec.state.loaded as unknown as Row
  const items: unknown[] = Array.isArray(loaded.messages) ? loaded.messages : []
  if (settling(loaded.pendingAsyncTools)) {
    spec.log.warn(
      undefined,
      'not compacted: a deferred call is still to settle its output into the conversation',
    )
    return null
  }
  const turn = { final: false, previous: [] }
  const definitions = spec.tools.map(toolDefinition)
  const body = (input: unknown[]) => requestBody(spec, input, turn, definitions)
  const request = focus.trim()
    ? `${SUMMARIZE_REQUEST}\nThe person asks that the summary keep, above all: ${focus.trim()}`
    : SUMMARIZE_REQUEST
  let failed: { error: unknown } | undefined
  const result = await compact({
    items,
    atTokens: spec.compaction?.atTokens ?? 0,
    where: 'start',
    sizeBefore: requestTokens(body(items)),
    ask: () =>
      postRetried(spec, io, body([...items, harnessNote(request)]), false, true).catch((error) => {
        failed = { error }
        throw error
      }),
    fallback: false,
    sizeAfter: (next) => requestTokens(body(next)),
    signal: spec.signal,
    log: spec.log,
  })
  if (!result) return null
  // The person asked for this one: a request that failed ends it with its own error (a spent balance, say),
  // not as a summary that did not fit.
  if (!result.items && failed) throw failed.error
  if (result.items) {
    await spec.state.save({ ...loaded, messages: result.items, updatedAt: now() } as SavedState)
  }
  await spec.compaction?.onCompacted(result.report)
  return result.report
}

/**
 * Runs one attempt of an agent: the person's message (or the decisions on held calls) through
 * tool rounds to a reply, a pause or a stop. It never returns or throws while a tool it started
 * is still running, and a started call's output is saved the moment the call ends. Throws
 * `ResponsesError`, or what `send`, `io` or `state.save` threw.
 */
export async function runLoop(spec: LoopSpec, io: LoopIo): Promise<LoopEnd> {
  const now = spec.now ?? Date.now
  const log = spec.log
  const toolSignal = spec.toolSignal ?? spec.signal
  const startedAt = now()
  const doom = new DoomWatch()
  let st: Row = { ...(spec.state.loaded as unknown as Row) }
  let items: unknown[] = Array.isArray(st.messages) ? [...st.messages] : []
  let rounds = 0
  let cutOffs = 0
  let emptyReplies = 0
  let toldToCall = false
  let doomStop: DoomVerdict | null = null
  /**
   * Whether the turn under way already holds this note: an earlier attempt of the run wrote it. A
   * new message from the person opens a new turn, which the saved items do not hold yet.
   */
  const noted = (text: string | undefined): boolean => {
    if (text === undefined || spec.input !== null) return false
    const note = harnessNote(text).content
    return items
      .slice(items.findLastIndex(isPersonMessage) + 1)
      .some((item) => isHarnessNote(item) && (item as Row).content === note)
  }
  // Each is written once a turn: the flag holds for this attempt (a summary may drop the note),
  // the saved note for the attempts before it.
  let wrapped = noted(spec.wrapUpNote)
  let lookedOver = noted(spec.finishCheck)
  const sendBackStart = spec.verdict ? harnessNote(spec.verdict.sendBack).content : ''
  let sentBack =
    spec.verdict && spec.input === null
      ? items
          .slice(items.findLastIndex(isPersonMessage) + 1)
          .filter(
            (item) =>
              isHarnessNote(item) &&
              typeof (item as Row).content === 'string' &&
              ((item as Row).content as string).startsWith(sendBackStart),
          ).length
      : 0

  // Saves land one at a time, in the order asked; a patch may read the state as it is by then.
  let queue: Promise<unknown> = Promise.resolve()
  const save = (patch: Row | ((state: Row) => Row)): Promise<void> => {
    const write = async () => {
      const next: Row = {
        ...st,
        ...(typeof patch === 'function' ? patch(st) : patch),
        updatedAt: now(),
      }
      for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key]
      st = next
      await spec.state.save(st as unknown as SavedState)
    }
    const saved = queue.then(write)
    queue = saved.catch(() => {})
    return saved
  }
  const end = (
    result:
      | { status: 'done'; reason: 'reply' | StopReason }
      | { status: 'waiting_approval' | 'waiting_children' | 'cancelled' },
  ): LoopEnd => ({ ...result, state: st as unknown as SavedState }) as LoopEnd

  const findTool = (name: string): FunctionTool | undefined =>
    spec.tools.find(
      (entry): entry is FunctionTool => 'function' in entry && entry.function.name === name,
    )

  const callOf = (item: unknown): Call | null => {
    if (!isRecord(item) || item.type !== 'function_call') return null
    const callId = item.callId ?? item.call_id
    if (typeof callId !== 'string' || typeof item.name !== 'string') return null
    const raw =
      typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {})
    return { callId, name: item.name, raw, ...parseArgs(raw), tool: findTool(item.name) }
  }

  const deadlineMs = (): number | undefined =>
    typeof spec.deadlineMs === 'function' ? spec.deadlineMs() : spec.deadlineMs

  const stopReason = (): StopReason | null => {
    if (rounds >= spec.maxSteps) return 'max_steps'
    if (spec.capUsd !== undefined && (spec.spentUsd?.() ?? 0) >= spec.capUsd) return 'max_usd'
    const deadline = deadlineMs()
    if (deadline !== undefined && now() >= deadline) return 'max_time'
    return spec.stop?.() ? 'stop_condition' : null
  }

  const timeUsed = (): number => {
    const deadline = deadlineMs()
    return deadline !== undefined && deadline > startedAt
      ? (now() - startedAt) / (deadline - startedAt)
      : 0
  }

  /** The share of the steps, dollars or time used, whichever is most. */
  const used = (): number =>
    Math.max(
      rounds / spec.maxSteps,
      spec.capUsd ? (spec.spentUsd?.() ?? 0) / spec.capUsd : 0,
      timeUsed(),
    )

  // ---- requests ----
  const definitions = spec.tools.map(toolDefinition)
  let lastBody: Row = {}
  // Set once a request was answered only without its pictures: the person's message lands without them too.
  let picturesGone = false
  const post = async (body: Row, final: boolean, quiet = false): Promise<WireResponse> => {
    if (!quiet) lastBody = body
    return postRetried(spec, io, body, final, quiet)
  }
  const send = async (
    turn: { final: boolean; previous: readonly LoopCall[] },
    extras: unknown[] = [],
  ) => {
    try {
      return await post(requestBody(spec, [...items, ...extras], turn, definitions), turn.final)
    } catch (error) {
      // A model that takes no pictures refuses the request that carries one, and would refuse every later
      // one of the session. The request is asked once more without them, and only when that is
      // answered do the pictures go for good: a refusal that was about something else (a model's name
      // with "vision" in it, a picture too large) fails again and leaves the conversation as it was.
      // Any other failure of the second request (an interrupt, an empty balance) is its own.
      const bare = withoutImages(items)
      const bareExtras = withoutImages(extras)
      if (!refusedForPicture(error) || (bare === items && bareExtras === extras)) throw error
      log.warn({}, 'the model refused a request for its pictures; asking again without them')
      let answer: WireResponse
      try {
        answer = await post(
          requestBody(spec, [...bare, ...bareExtras], turn, definitions),
          turn.final,
        )
      } catch (again) {
        throw refusedForPicture(again) ? error : again
      }
      items = [...bare]
      picturesGone = true
      await save({ messages: items })
      return answer
    }
  }

  /**
   * The model's verdict on the report it just gave, asked aside as a summary is: the same cached
   * prefix and tools, one note more, quiet. A failed request is no verdict, and never ends the run.
   */
  const unfinished = async (request: string): Promise<boolean> => {
    const body = requestBody(
      spec,
      [...items, harnessNote(request)],
      { final: false, previous: [] },
      definitions,
    )
    try {
      return /^\W*unfinished\b/i.test(responseText(await post(body, false, true)))
    } catch (error) {
      log.warn({ said: error instanceof Error ? error.message : String(error) }, 'no verdict')
      return false
    }
  }

  // ---- compaction ----
  // The context the last answer measured, and how many items there were when it landed.
  let measuredTokens = 0
  let measuredAt = 0
  // The next summary waits for the context to pass this: 20% over the last try's.
  let floor = spec.compaction?.floor ?? 0
  // Set by a summary: the next measured context sets `floor`.
  let refloor = false
  const compactRound = async (previous: readonly LoopCall[]) => {
    const c = spec.compaction
    if (!c || c.atTokens <= 0) return
    const size = measuredTokens + sizeOf(items.slice(measuredAt))
    if (size < Math.max(c.atTokens, floor)) return
    if (settling(st.pendingAsyncTools)) return
    const fallbackRequest = c.fallbackRequest()
    const turn = { final: false, previous }
    const result = await compact({
      items,
      atTokens: c.atTokens,
      where: 'round',
      sizeBefore: size,
      ask: (fallback) =>
        post(
          requestBody(
            fallback && fallbackRequest ? { ...spec, request: () => fallbackRequest } : spec,
            [...items, harnessNote(SUMMARIZE_REQUEST)],
            turn,
            definitions,
          ),
          false,
          true,
        ),
      fallback: fallbackRequest !== null,
      sizeAfter: (next) => requestTokens(requestBody(spec, next, turn, definitions)),
      signal: spec.signal,
      log,
    })
    if (!result) return
    if (result.items) {
      items = result.items
      refloor = true
      await save({ messages: items })
    } else {
      floor = size * COMPACT_RETRY_GROWTH
    }
    await c.onCompacted(result.report)
  }

  /** A response landing: cleaned once, saved with what came before it, then the doom checks. */
  const land = async (response: WireResponse, pending: readonly unknown[]) => {
    const cutIds = new Set(
      response.output
        .filter((item) => item.type === 'function_call' && item.status === 'incomplete')
        .map((item) => item.call_id ?? item.callId),
    )
    const cutNames: string[] = []
    const calls: Call[] = []
    const cleaned = replayable(response.output.map(fromWire)).map((item) => {
      const call = callOf(item)
      if (!call) return item
      // A call cut mid-write is kept, so its output and the note after it have their call.
      if (cutIds.has(call.callId)) {
        cutNames.push(call.name)
        calls.push({ ...call, args: {}, raw: '{}', badJson: false, cut: true })
        return { ...(item as Row), arguments: '{}' }
      }
      calls.push(call)
      // Invalid JSON is saved as {} so the history replays; blank arguments stay as sent.
      return call.badJson ? { ...(item as Row), arguments: '{}' } : item
    })
    const limited =
      response.status === 'incomplete' &&
      response.incomplete_details?.reason === 'max_output_tokens'
    // A thought the limit cut off is not kept: some providers refuse a turn of thinking with no
    // text or call after it, and every later request would pay for it again.
    const thought =
      limited && cleaned.length > 0 && response.output.every((item) => item.type === 'reasoning')
    items = [...items, ...pending, ...(thought ? [] : cleaned)]
    const used = usageOf(response.usage)
    if (used.inputTokens > 0) {
      measuredTokens = used.inputTokens + used.outputTokens
      measuredAt = items.length
      if (refloor) floor = measuredTokens * COMPACT_RETRY_GROWTH
      refloor = false
    }
    await save({
      messages: items,
      status: 'in_progress',
      pendingToolCalls: undefined,
      unsentToolResults: undefined,
    })
    for (const verdict of [doom.text(response), doom.server(response)]) {
      if (!verdict) continue
      log.warn(
        { detector: verdict.detector, streak: verdict.streak, tool: verdict.tool },
        'doom loop: run stops',
      )
      doomStop ??= verdict
    }
    const midText = limited && response.output.at(-1)?.type === 'message'
    const cut =
      midText ||
      (limited &&
        (cutNames.length > 0 || response.output.every((item) => item.type === 'reasoning')))
    // `kept`: how many items of this response the conversation now ends with.
    return { response, calls, cutNames, cut, midText, kept: thought ? 0 : cleaned.length }
  }

  // ---- calls ----
  const unsentOf = (call: Call, ended: ToolEnd, text?: string): Unsent => {
    if ('blocked' in ended || 'error' in ended) {
      return {
        callId: call.callId,
        name: call.name,
        output: null,
        error: text ?? errorText((ended as { error?: unknown }).error),
      }
    }
    if ('deferred' in ended) {
      return {
        callId: call.callId,
        name: call.name,
        output: { ...call.tool?.function.ack, taskId: ended.deferred },
      }
    }
    const value = ended.output
    const output =
      value instanceof ImageResult
        ? [
            { type: 'input_text', text: JSON.stringify(value.output ?? null) },
            ...value.images.map((image) => ({
              type: 'input_image',
              detail: image.detail ?? 'auto',
              imageUrl: `data:${image.mime};base64,${image.data.toString('base64')}`,
            })),
          ]
        : (value ?? null)
    return { callId: call.callId, name: call.name, output }
  }
  const asyncOf = (call: Call, ended: ToolEnd): AsyncEntry[] =>
    'deferred' in ended
      ? [
          {
            callId: call.callId,
            taskId: ended.deferred,
            name: call.name,
            mode: 'defer',
            status: 'working',
            startedAt: now(),
          },
        ]
      : []

  /** A started call's output, through the tool's output schema (an image result's output). */
  const checked = (tool: FunctionTool, value: unknown): unknown => {
    const schema = tool.function.outputSchema
    if (!schema) return value
    if (value instanceof ImageResult)
      return new ImageResult(schema.parse(value.output), value.images)
    return schema.parse(value)
  }

  /** Runs one call to its end; a throw or an output that fails the schema is an error end. */
  const start = async (call: Call, input: unknown): Promise<ToolEnd> => {
    const began = now()
    const fn = (call.tool as FunctionTool).function
    const context: ToolContext = { callId: call.callId, signal: toolSignal }
    try {
      if (fn.lifecycle === 'deferred' && fn.run) {
        const value = await fn.run(input, {
          ...context,
          defer: (taskId) => new DeferredCall(taskId),
        })
        if (value instanceof DeferredCall)
          return { ok: true, deferred: value.taskId, durationMs: now() - began }
        return {
          ok: true,
          output: checked(call.tool as FunctionTool, value),
          durationMs: now() - began,
        }
      }
      if (!fn.execute) throw new Error(`${call.name} cannot run here`)
      const value = await fn.execute(input, context)
      return {
        ok: true,
        output: checked(call.tool as FunctionTool, value),
        durationMs: now() - began,
      }
    } catch (error) {
      return { ok: false, error, durationMs: now() - began }
    }
  }

  /**
   * Saves a started call's output the moment it ends, before anyone hears of it, in place of the
   * call's placeholder if a resume saved one.
   */
  const keep = (call: Call, ended: ToolEnd) =>
    save((state) => ({
      unsentToolResults: [
        ...(Array.isArray(state.unsentToolResults) ? state.unsentToolResults : []).filter(
          (entry) => !isRecord(entry) || entry.callId !== call.callId,
        ),
        unsentOf(call, ended),
      ],
      ...('deferred' in ended && {
        pendingAsyncTools: mergeAsync(state.pendingAsyncTools, asyncOf(call, ended)),
      }),
    }))

  /**
   * Starts `calls` in order, at most `concurrency` at once; each end is kept, then heard. After an
   * abort or a throw nothing more starts, and the started ones are waited for, never aborted.
   */
  const runAll = async (calls: { call: Call; input: unknown }[]) => {
    const ends = new Map<string, ToolEnd>()
    let thrown: { error: unknown } | undefined
    let next = 0
    const worker = async () => {
      while (next < calls.length && !spec.signal.aborted && !thrown) {
        const { call, input } = calls[next++] as { call: Call; input: unknown }
        const ended = await start(call, input)
        ends.set(call.callId, ended)
        try {
          await keep(call, ended)
          await io.onToolEnd?.(call, ended)
        } catch (error) {
          thrown ??= { error }
        }
      }
    }
    const width = Math.min(spec.concurrency ?? calls.length, calls.length)
    await Promise.all(Array.from({ length: width }, worker))
    return { ends, thrown }
  }

  const blocked = (
    text: string,
    summary: string,
    denial = false,
  ): { end: ToolEnd; text: string } => ({
    end: { ok: false, blocked: { summary, denial }, durationMs: 0 },
    text,
  })
  const invalid = (text: string): { end: ToolEnd; text: string } => ({
    end: { ok: false, error: new Error(text), durationMs: 0 },
    text,
  })

  /** The checks of a new response's calls, in the SDK's order, all before any call starts. */
  const check = async (calls: Call[]) => {
    const known = calls.filter((call) => call.tool && !call.cut)
    const verdicts = doom.round(
      known.map((call) => ({
        tool: call.name,
        identity: identityOf(
          call.tool as FunctionTool,
          call.args,
          call.badJson ? call.raw : undefined,
        ),
      })),
    )
    for (const call of calls) {
      if (call.cut) {
        call.plan = invalid(CUT_CALL_OUTPUT)
        continue
      }
      if (!call.tool) {
        call.plan = invalid(unknownToolOutput(call.name, spec.tools))
        continue
      }
      const verdict = verdicts[known.indexOf(call)] ?? 'run'
      if (verdict !== 'run') {
        log.warn(
          {
            detector: verdict.detector,
            streak: verdict.streak,
            tool: verdict.tool,
            action: verdict.action,
          },
          'doom loop',
        )
        if (verdict.action === 'stop') doomStop ??= verdict
      }
      if (call.badJson) {
        call.plan = invalid(badJsonOutput(call.name))
        continue
      }
      if (verdict !== 'run') {
        call.plan = blocked(repeatedCallOutput(call.name, verdict.streak), REPEATED_CALL_SUMMARY)
        continue
      }
      const block = (await io.block?.(call, 'new')) ?? null
      if (block) {
        call.plan = blocked(block.block, block.summary, block.denial ?? false)
        continue
      }
      const schema = call.tool.function.inputSchema
      const parsed = schema.safeParse(decodeJsonText(schema, call.args))
      if (!parsed.success) {
        call.plan = invalid(badArgsOutput(call.name, z.prettifyError(parsed.error)))
        continue
      }
      const asked = (await io.ask?.(call, parsed.data)) ?? 'run'
      call.plan =
        asked === 'run'
          ? { run: parsed.data }
          : asked === 'ask'
            ? { ask: true }
            : blocked(asked.block, asked.summary, asked.denial ?? false)
    }
  }

  /** tool.call for every call, and at once the end of those that never run. */
  const announce = async (calls: Call[]) => {
    for (const call of calls) {
      await io.onToolCall?.(call)
      if (call.plan && 'end' in call.plan) await io.onToolEnd?.(call, call.plan.end)
    }
  }

  /** Runs the runnable calls of `calls`; the ones an abort or a throw left unstarted are answered. */
  const execute = async (calls: Call[]) => {
    const runnable = calls.flatMap((call) =>
      call.plan && 'run' in call.plan ? [{ call, input: call.plan.run }] : [],
    )
    let { ends, thrown } = await runAll(runnable)
    for (const { call } of runnable) {
      if (ends.has(call.callId)) continue
      call.plan = blocked(notStartedOutput(call.name), NOT_STARTED_SUMMARY)
      try {
        await io.onToolEnd?.(call, call.plan.end)
      } catch (error) {
        thrown ??= { error }
      }
    }
    const unsent = calls.map((call) => {
      const ended = ends.get(call.callId)
      if (ended) return unsentOf(call, ended)
      const plan = call.plan as { end: ToolEnd; text: string }
      return unsentOf(call, plan.end, plan.text)
    })
    const async = calls.flatMap((call) => {
      const ended = ends.get(call.callId)
      return ended ? asyncOf(call, ended) : []
    })
    return { unsent, async, thrown }
  }

  /** The finish of an attempt: an empty last answer is retried once after a round, else refused. */
  const finish = async (
    reason: 'reply' | StopReason,
    response: WireResponse,
    final: boolean,
  ): Promise<LoopEnd> => {
    if (response.output.length === 0) {
      if (rounds === 0) throw new ResponsesError('Invalid final response: empty output')
      const body = { ...lastBody, ...(definitions.length > 0 && { tool_choice: 'none' }) }
      await land(await post(body, final), [])
    }
    await save({ status: 'complete' })
    return end({ status: 'done', reason })
  }

  // ---- 1. the start of the attempt ----
  const open = new Set(danglingCalls(items).map((dangling) => dangling.callId))
  const loadedCalls = items
    .map(callOf)
    .filter((call): call is Call => call !== null && open.has(call.callId))
  const kept: Unsent[] = Array.isArray(st.unsentToolResults)
    ? (st.unsentToolResults as Unsent[])
    : []
  let landed: Awaited<ReturnType<typeof land>>

  if (!spec.decisions) {
    const repairs = loadedCalls.map((call) => {
      const saved = kept.find((entry) => entry.callId === call.callId)
      if (saved) return outputItem(saved)
      return {
        type: 'function_call_output',
        id: `output_${call.callId}`,
        callId: call.callId,
        output: LOST_TOOL_OUTPUT,
      }
    })
    // A retry after a crash or a drain that came after a deferred call was kept: park again.
    if (
      spec.input === null &&
      parks(st.pendingAsyncTools, new Set(loadedCalls.map((call) => call.callId)))
    ) {
      items = [...items, ...repairs]
      await save({
        messages: items,
        pendingToolCalls: undefined,
        unsentToolResults: undefined,
        status: 'awaiting_async_tools',
      })
      return end({ status: spec.signal.aborted ? 'cancelled' : 'waiting_children' })
    }
    const pending = [
      ...repairs,
      ...(spec.input !== null ? [{ role: 'user', content: spec.input }] : []),
      ...(spec.input !== null && spec.note ? [harnessNote(spec.note)] : []),
    ]
    if (st.status !== 'awaiting_async_tools' && st.status !== 'awaiting_client_tools') {
      await save({ status: 'in_progress' })
    }
    const answer = await send({ final: false, previous: loadedCalls }, pending)
    landed = await land(answer, picturesGone ? withoutImages(pending) : pending)
  } else {
    const held = (Array.isArray(st.pendingToolCalls) ? st.pendingToolCalls : []) as {
      id: string
      name: string
      arguments: unknown
    }[]
    const outputs: Unsent[] = [...kept]
    const async: AsyncEntry[] = []
    const left: typeof held = []
    const answered = new Set(kept.map((entry) => entry.callId))
    for (const id of spec.decisions.approve) {
      const pause = held.find((entry) => entry.id === id)
      if (!pause || answered.has(id)) continue
      if (spec.signal.aborted) {
        left.push(pause)
        continue
      }
      answered.add(id)
      const call: Call = {
        callId: pause.id,
        name: pause.name,
        args: pause.arguments,
        raw: JSON.stringify(pause.arguments ?? {}),
        badJson: false,
        tool: findTool(pause.name),
      }
      // A blocked call needs no tool: one rejected while its connector was down is still a denial.
      const block = (await io.block?.(call, 'approved')) ?? null
      if (block) call.plan = blocked(block.block, block.summary, block.denial ?? false)
      else if (!call.tool) call.plan = invalid(unknownToolOutput(call.name, spec.tools))
      else {
        const schema = call.tool.function.inputSchema
        const parsed = schema.safeParse(decodeJsonText(schema, call.args))
        call.plan = parsed.success
          ? { run: parsed.data }
          : invalid(badArgsOutput(call.name, z.prettifyError(parsed.error)))
      }
      await announce([call])
      if ('end' in call.plan) {
        outputs.push(unsentOf(call, call.plan.end, call.plan.text))
        continue
      }
      // A placeholder saved before the call starts: a retry after a crash mid-call answers it
      // with the lost-call output instead of running an approved send or payment twice.
      // shortcut: a retry on the SDK engine (the engine switch flipped mid-run) does not read it,
      // runs the call again and sends both outputs, as it does for a kept result.
      await keep(call, { ok: false, error: LOST_TOOL_ERROR, durationMs: 0 })
      const ended = await start(call, call.plan.run)
      await keep(call, ended)
      await io.onToolEnd?.(call, ended)
      outputs.push(unsentOf(call, ended))
      async.push(...asyncOf(call, ended))
    }
    if (left.length > 0) {
      // An abort mid-resume: the approved calls not started stay held, with the same decision.
      await save((state) => ({
        unsentToolResults: outputs,
        pendingToolCalls: left,
        status: 'awaiting_approval',
        pendingAsyncTools: mergeAsync(state.pendingAsyncTools, async),
      }))
      return end({ status: 'cancelled' })
    }
    items = [...items, ...outputs.map(outputItem)]
    let parked = false
    await save((state) => {
      const pendingAsyncTools = mergeAsync(state.pendingAsyncTools, async)
      parked = parks(pendingAsyncTools, answered)
      return {
        messages: items,
        pendingToolCalls: undefined,
        unsentToolResults: undefined,
        pendingAsyncTools,
        status: parked ? 'awaiting_async_tools' : 'in_progress',
      }
    })
    if (spec.signal.aborted) return end({ status: 'cancelled' })
    if (parked) return end({ status: 'waiting_children' })
    landed = await land(await send({ final: false, previous: loadedCalls }), [])
  }

  // ---- 2-10. the loop ----
  for (;;) {
    if (spec.signal.aborted) return end({ status: 'cancelled' })
    const { response, calls, cutNames, cut, midText, kept } = landed
    if (!cut) cutOffs = 0

    if (calls.length === 0) {
      if (doomStop) return finish('doom_loop', response, false)
      const reason = stopReason()
      if (cut && !reason && cutOffs < CUT_OFFS_IN_A_ROW) {
        cutOffs += 1
        log.info({ cutOffs, midText }, 'agent reply cut off at the output limit; continuing')
        items = [...items, harnessNote(midText ? CUT_OFF.text : CUT_OFF.thinking)]
        await save({ messages: items })
        landed = await land(await send({ final: false, previous: [] }), [])
        continue
      }
      // A finished response that holds something yet says nothing: thinking alone, or a message with no
      // text. One with no output at all keeps its own rule (`finish`), and a filtered one is not asked again.
      const silent =
        response.status === 'completed' && response.output.length > 0 && !said(response)
      if (!cut && !reason && emptyReplies < EMPTY_REPLIES && silent) {
        emptyReplies += 1
        log.info({ emptyReplies }, 'agent reply had no words and no call; asking again')
        // What it left is not kept: providers refuse a turn of thinking alone, and an empty message.
        items = items.slice(0, items.length - kept)
        items = [...items, harnessNote(EMPTY_REPLY)]
        await save({ messages: items })
        landed = await land(await send({ final: false, previous: [] }), [])
        continue
      }
      if (!cut && !reason && !toldToCall && wroteCall(response, definitions)) {
        toldToCall = true
        log.info({}, 'agent wrote a tool call as text; asking for the call')
        items = [...items, harnessNote(WRITTEN_CALL)]
        await save({ messages: items })
        landed = await land(await send({ final: false, previous: [] }), [])
        continue
      }
      if (spec.finishCheck && !lookedOver && !cut && !reason) {
        const worked =
          rounds > 0 ||
          items
            .slice(items.findLastIndex(isPersonMessage) + 1)
            .some((item) => isRecord(item) && item.type === 'function_call_output')
        if (worked) {
          lookedOver = true
          items = [...items, harnessNote(spec.finishCheck)]
          await save({ messages: items })
          landed = await land(await send({ final: false, previous: [] }), [])
          continue
        }
      }
      if (spec.verdict && lookedOver && !cut && !reason && sentBack < SEND_BACKS && used() < 0.8) {
        // Asking takes time: a run that ended or was stopped meanwhile keeps its report.
        const back = await unfinished(spec.verdict.request)
        if (back && !spec.signal.aborted && !stopReason() && used() < 0.8) {
          sentBack += 1
          const left =
            deadlineMs() === undefined ? '' : ` ${minutesLeft((deadlineMs() as number) - now())}`
          log.info({ sentBack }, 'agent judged its report unfinished; sent back to work')
          items = [...items, harnessNote(`${spec.verdict.sendBack}${left}`)]
          await save({ messages: items })
          landed = await land(await send({ final: false, previous: [] }), [])
          continue
        }
      }
      return finish(cut ? (reason ?? 'output_cap') : 'reply', response, false)
    }
    // Only a response whose every call was cut counts: one with whole calls still did work.
    if (cut) cutOffs = calls.every((call) => call.cut) ? cutOffs + 1 : 0

    // 4. The stop, decided once per response with calls, before any of them is checked or run.
    if (doomStop) {
      // A stop armed by this response's text or server items: none of its calls runs.
      const verdict: DoomVerdict = doomStop
      for (const call of calls) call.plan = blocked(doomHaltOutput(verdict), HALTED_SUMMARY)
      await announce(calls)
      items = [
        ...items,
        ...calls.map((call) =>
          outputItem(unsentOf(call, (call.plan as { end: ToolEnd }).end, doomHaltOutput(verdict))),
        ),
      ]
      await save({ messages: items, unsentToolResults: undefined })
      if (!spec.finalAnswer) {
        await save({ status: 'complete' })
        return end({ status: 'done', reason: 'doom_loop' })
      }
      const final = await land(
        await send({ final: true, previous: calls }, [
          { role: 'user', content: DEFAULT_FINAL_RESPONSE_DIRECTIVE },
        ]),
        [],
      )
      return finish('doom_loop', final.response, true)
    }
    // A third cut in a row stops, as a cut reply does: a call cut each time cannot fit the limit.
    const halt = stopReason() ?? (cutOffs > CUT_OFFS_IN_A_ROW ? 'output_cap' : null)
    if (halt && !spec.finalAnswer) {
      await save({ status: 'complete' })
      return end({ status: 'done', reason: halt })
    }

    // 5. The checks.
    await check(calls)

    // 6. A pause for the person.
    const held = calls.filter((call) => call.plan && 'ask' in call.plan)
    if (held.length > 0) {
      for (const call of calls) {
        if (call.plan && 'run' in call.plan && call.tool?.function.lifecycle === 'deferred') {
          call.plan = blocked(deferWaitsOutput(call.name), NOT_STARTED_SUMMARY)
        }
      }
      const rest = calls.filter((call) => !held.includes(call))
      await announce(rest)
      const { unsent, async, thrown } = await execute(rest)
      await save((state) => ({
        status: 'awaiting_approval',
        pendingToolCalls: held.map((call) => ({
          id: call.callId,
          name: call.name,
          arguments: call.args,
        })),
        unsentToolResults: unsent.length > 0 ? unsent : undefined,
        pendingAsyncTools: mergeAsync(state.pendingAsyncTools, async),
      }))
      if (spec.signal.aborted) return end({ status: 'cancelled' })
      if (thrown) throw thrown.error
      return end({ status: 'waiting_approval' })
    }

    // 7. The round.
    await announce(calls)
    const { unsent, async, thrown } = await execute(calls)
    rounds += 1
    items = [...items, ...unsent.map(outputItem)]
    const stubbed = stubOldImages(items)
    if (stubbed !== items) {
      log.info('older pictures left out of the conversation')
      items = [...stubbed]
    }
    const deferred = async.length > 0
    const reason: StopReason | null = doomStop ? 'doom_loop' : halt
    // A note is written only when a request follows it.
    if (!spec.signal.aborted && !thrown && !deferred && (spec.finalAnswer || !reason)) {
      if (cutNames[0]) items = [...items, harnessNote(CUT_OFF.tool(cutNames[0]))]
      if (spec.wrapUpNote && !wrapped && !halt && used() >= 0.8) {
        items = [...items, harnessNote(spec.wrapUpNote)]
        wrapped = true
      }
      // A stop's final answer takes no steer: the run is ending, so it waits for the next turn.
      if (!reason) {
        for (const text of spec.steer?.() ?? []) {
          if (!text.trim()) continue
          items = [...items, { role: 'user', content: text }]
          doom.heard()
        }
      }
    }
    await save((state) => ({
      messages: items,
      unsentToolResults: undefined,
      pendingAsyncTools: mergeAsync(state.pendingAsyncTools, async),
      status: deferred ? 'awaiting_async_tools' : 'in_progress',
    }))
    if (spec.signal.aborted) return end({ status: 'cancelled' })
    if (thrown) throw thrown.error
    if (deferred) return end({ status: 'waiting_children' })

    if (reason) {
      if (!spec.finalAnswer) {
        await save({ status: 'complete' })
        return end({ status: 'done', reason })
      }
      // 9. The final answer: tools kept, none callable, the directive never saved.
      const final = await land(
        await send({ final: true, previous: calls }, [
          { role: 'user', content: DEFAULT_FINAL_RESPONSE_DIRECTIVE },
        ]),
        [],
      )
      return finish(reason, final.response, true)
    }
    // A run that owes no final answer and reached its stop while the round ran (a long render, a
    // paid review) ends here: the next answer's calls would not run, so it is not asked for.
    const spent = spec.finalAnswer ? null : stopReason()
    if (spent) {
      await save({ status: 'complete' })
      return end({ status: 'done', reason: spent })
    }
    await compactRound(calls)
    landed = await land(await send({ final: false, previous: calls }), [])
  }
}

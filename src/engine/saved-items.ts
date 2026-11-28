import { CUT_OFF, harnessNote, isHarnessNote, isTaskResultEnvelope } from './context.js'
import { shellResults } from './shell-items.js'
import type { SavedState } from './state.js'

/**
 * Saved output items a later request can carry. The SDK keeps every item of a response in a
 * thread's saved state and puts the whole state back in front of the next request, which it
 * validates before it sends it. An item type the installed SDK does not know, such as
 * `openrouter:shell`, is saved as `{ type: 'UNKNOWN', isUnknown: true, raw }`, and no input
 * schema takes that: the request failed with "Input validation failed" and the run ended
 * `model_failed`, on the second message of a thread whose first ran a shell command. The same
 * happens to a known type whose shape drifted from the SDK's schema (a web search item with no
 * status). Even the shell item unwrapped is no input: `openrouter:shell` is in no input schema.
 * `replayable` puts each such item into a shape the SDK accepts as input, the state accessor
 * applying it on every load (rows saved before it) and every save.
 */

/** The most of one command's stdout, and of its stderr, a later request carries. */
export const REPLAY_OUTPUT_MAX = 8000

/** How long a summary of a step the SDK could not carry may be. */
const NOTE_MAX = 4000

/**
 * The id prefix of a summary item. Our own: the thread's reply is read from the assistant
 * messages of a state (`replyFromState`), and a summary is not something the agent said.
 */
export const NOTE_ID_PREFIX = 'msg_misixnote_'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {})

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/**
 * What the model reads for a tool call left without a result: a crash or a deploy cut it short
 * (it may have done its work), or a new message overtook it while it was held.
 */
export const LOST_TOOL_ERROR =
  'This call has no result: the run stopped before it finished. If it changes something (sends, posts, pays, writes), it may already have happened; check before calling it again, and tell the person.'
export const LOST_TOOL_OUTPUT = JSON.stringify({ error: LOST_TOOL_ERROR })

/** A stable string for comparing argument objects whatever their key order. */
export function canonical(value: unknown): string {
  if (typeof value === 'string') {
    try {
      return canonical(JSON.parse(value))
    } catch {
      return JSON.stringify(value)
    }
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`
}

export interface FunctionCall {
  callId: string
  name: string
  args: string
}

/** A `function_call` item as the SDK keeps it in state or streams it. */
export function asFunctionCall(item: unknown): FunctionCall | null {
  const record = asRecord(item)
  if (record.type !== 'function_call') return null
  const callId = record.callId ?? record.call_id
  if (typeof callId !== 'string' || typeof record.name !== 'string') return null
  return { callId, name: record.name, args: canonical(record.arguments ?? {}) }
}

export function outputCallId(item: unknown): string | null {
  const record = asRecord(item)
  if (record.type !== 'function_call_output') return null
  const callId = record.callId ?? record.call_id
  return typeof callId === 'string' ? callId : null
}

/** Calls in `messages` that have no output yet. */
export function danglingCalls(messages: unknown): FunctionCall[] {
  if (!Array.isArray(messages)) return []
  const answered = new Set(messages.map(outputCallId).filter((id): id is string => id !== null))
  return messages
    .map(asFunctionCall)
    .filter((call): call is FunctionCall => call !== null && !answered.has(call.callId))
}

/**
 * Whether the state already ends in a reply: complete, or saved with the reply but stopped before
 * the SDK marked it complete. Reasoning items after the reply do not count.
 */
export function endsInReply(state: SavedState): boolean {
  if (state.status === 'complete') return true
  if (state.status !== 'in_progress' || danglingCalls(state.messages).length > 0) return false
  const messages = Array.isArray(state.messages) ? (state.messages as unknown[]) : []
  // A settled deferred tool's envelope after the reply is news the model has not read, so it is the last
  // item and the run is not finished; it is a user-role item that is not the person's message.
  const last = messages.map(asRecord).findLast((item) => item.type !== 'reasoning' && !isNote(item))
  return last?.type === 'message' && last.role === 'assistant'
}

/** Adds one message's text to a reply as the stream writes it: a second message, new paragraph. */
function joinMessage(reply: string, message: string): string {
  return reply === '' || /\s$/.test(reply) ? reply + message : `${reply}\n\n${message}`
}

/** The note our loop writes after a reply cut off mid-text, before its continuation. */
const CUT_TEXT_NOTE = harnessNote(CUT_OFF.text).content

/**
 * The assistant text after the last user message: a finished run's reply. A message that goes on
 * from a reply the output limit cut mid-text joins it with no break, as the stream wrote it.
 */
export function replyFromState(state: { messages?: unknown }): string {
  const messages = Array.isArray(state.messages) ? (state.messages as unknown[]) : []
  let lastUser = -1
  messages.forEach((item, index) => {
    // A settled deferred tool's envelope (tool output) and a harness note (the loop's) are not what was asked.
    const asked = !isTaskResultEnvelope(item) && !isHarnessNote(item)
    if (asRecord(item).role === 'user' && asked) lastUser = index
  })
  let reply = ''
  let join = false
  for (const item of messages.slice(lastUser + 1)) {
    const record = asRecord(item)
    if (record.role === 'user') join = record.content === CUT_TEXT_NOTE
    if (record.type !== 'message' || record.role !== 'assistant' || isNote(record)) continue
    const text =
      typeof record.content === 'string'
        ? record.content
        : Array.isArray(record.content)
          ? record.content
              .map(asRecord)
              .filter((part) => part.type === 'output_text' && typeof part.text === 'string')
              .map((part) => part.text as string)
              .join('')
          : ''
    if (text === '') continue
    reply = join ? reply + text : joinMessage(reply, text)
    join = false
  }
  return reply
}

/** Whether the item is a summary `replayable` wrote, not something the agent said. */
export function isNote(item: unknown): boolean {
  const id = asRecord(item).id
  return typeof id === 'string' && id.startsWith(NOTE_ID_PREFIX)
}

/** Whether the item is one the SDK did not know (its own wrapper, or the wire item itself). */
export function isUnknownItem(item: unknown): boolean {
  const record = asRecord(item)
  return (
    record.isUnknown === true || record.type === 'UNKNOWN' || record.type === 'openrouter:shell'
  )
}

/** The item as OpenRouter sent it: what the SDK wrapped as unknown holds it in `raw`. */
const wireItem = (item: unknown): Record<string, unknown> => {
  const record = asRecord(item)
  return record.isUnknown === true || record.type === 'UNKNOWN' ? asRecord(record.raw) : record
}

/** `value` cut to `max` characters, the middle left out: a command's end is where its error is. */
function clip(value: string, max: number): string {
  if (value.length <= max) return value
  const keep = Math.floor(max / 2)
  return `${value.slice(0, keep)}\n[... ${value.length - 2 * keep} characters left out ...]\n${value.slice(-keep)}`
}

/** An assistant message holding `body`, which is how a step that cannot be carried is kept. */
function note(id: string, body: string): Record<string, unknown> {
  return {
    type: 'message',
    role: 'assistant',
    id: `${NOTE_ID_PREFIX}${id}`,
    status: 'completed',
    content: [{ type: 'output_text', text: clip(body, NOTE_MAX), annotations: [] }],
  }
}

/** The error a failed shell item reports, if it does. */
function errorOf(raw: Record<string, unknown>): string {
  const error = raw.error
  return typeof error === 'string' ? error : text(asRecord(error).message)
}

/**
 * A shell item as the SDK takes it back: a `shell_call` and its `shell_call_output`, which are
 * the Responses API's own items for a command and its result. The output's entries carry what
 * OpenRouter sent (`stdout`, `stderr`, `outcome`) and the `type` and `exit_code` the SDK's schema
 * asks of every entry; they go out as `additionalProperties`, which the SDK sends as they are.
 * Null when the item cannot be put so: it has no call id, or no command that ran and left an
 * outcome (a failed item).
 */
function shellItems(raw: Record<string, unknown>): Record<string, unknown>[] | null {
  const callId = text(raw.call_id ?? raw.callId) || text(raw.id)
  const ran = shellResults(raw).filter((result) => result.exitCode !== null || result.timedOut)
  if (callId === '' || ran.length === 0 || ran.some((result) => result.command === '')) return null
  const status = raw.status === 'completed' ? 'completed' : 'incomplete'
  return [
    {
      type: 'shell_call',
      callId,
      status,
      action: { commands: ran.map((result) => result.command) },
    },
    {
      type: 'shell_call_output',
      callId,
      status,
      output: ran.map((result) => ({
        type: result.timedOut ? 'timeout' : 'exit',
        ...(result.exitCode !== null && { exitCode: result.exitCode }),
        additionalProperties: {
          stdout: clip(result.stdout, REPLAY_OUTPUT_MAX),
          stderr: clip(result.stderr, REPLAY_OUTPUT_MAX),
          outcome: result.timedOut
            ? { type: 'timeout' }
            : { type: 'exit', exit_code: result.exitCode },
        },
      })),
    },
  ]
}

/** What a shell item said, as text for the model: each command, how it ended and its output. */
function shellSummary(raw: Record<string, unknown>): string {
  const results = shellResults(raw)
  const lines = ['Earlier in this conversation the sandbox ran:']
  for (const result of results) {
    lines.push(`$ ${result.command}`)
    if (result.timedOut) lines.push('(timed out)')
    else if (result.exitCode !== null) lines.push(`(exit code ${result.exitCode})`)
    for (const [label, output] of [
      ['', result.stdout],
      ['stderr: ', result.stderr],
    ] as const) {
      if (output !== '') lines.push(`${label}${clip(output, REPLAY_OUTPUT_MAX)}`)
    }
  }
  const error = errorOf(raw)
  if (error !== '') lines.push(`The command could not run: ${error}`)
  else if (raw.status === 'failed' && results.every((result) => result.exitCode === null)) {
    lines.push('The command could not run.')
  }
  return lines.join('\n')
}

/** What any other step the SDK did not know said, as text for the model. */
function stepSummary(raw: Record<string, unknown>): string | null {
  switch (raw.type) {
    case 'openrouter:web_search': {
      const action = asRecord(raw.action)
      const query = text(action.query)
      const sources = (Array.isArray(action.sources) ? action.sources : [])
        .map((source) => text(asRecord(source).url))
        .filter((url) => url !== '')
      const asked =
        query === ''
          ? 'Earlier you searched the web.'
          : `Earlier you searched the web for "${query}".`
      return sources.length === 0 ? asked : `${asked} Sources: ${sources.join(', ')}`
    }
    case 'openrouter:web_fetch': {
      const page = text(raw.title) || text(raw.url) || 'a page'
      const failed = text(raw.error)
      const body = text(raw.content)
      if (failed !== '') return `Earlier you could not read ${page}: ${failed}`
      return body === '' ? `Earlier you read ${page}.` : `Earlier you read ${page}:\n${body}`
    }
    case 'openrouter:datetime': {
      const now = `${text(raw.datetime)} ${text(raw.timezone)}`.trim()
      return now === '' ? null : `Earlier you checked the date and time: ${now}`
    }
    default:
      return typeof raw.type === 'string' && raw.type !== 'UNKNOWN'
        ? `Earlier a ${raw.type} step ran; its details are not kept.`
        : null
  }
}

/** The items that take an unknown item's place: its carried form, a summary, or nothing. */
function replacement(item: unknown, index: number): unknown[] {
  const raw = wireItem(item)
  if (raw.type === 'openrouter:shell') {
    const items = shellItems(raw)
    if (items) return items
    return [note(`${text(raw.call_id ?? raw.id) || index}`, shellSummary(raw))]
  }
  const summary = stepSummary(raw)
  return summary === null ? [] : [note(`${text(raw.id) || index}`, summary)]
}

/**
 * `messages` with every item the SDK would not take as input put in a shape it does: a shell item
 * as a `shell_call` with its `shell_call_output`, any other unknown item as an assistant message
 * that tells what it said, or, with nothing to tell, gone. Idempotent; `messages` itself when no
 * item is unknown.
 */
export function replayable(messages: readonly unknown[]): readonly unknown[] {
  if (!messages.some(isUnknownItem)) return messages
  return messages.flatMap((item, index) =>
    isUnknownItem(item) ? replacement(item, index) : [item],
  )
}

/**
 * Makes the responses of one `callModel` result carry only items a later request can take. The
 * SDK builds the next request of a tool loop from the response it just read, before it saves
 * anything, so an unknown item there (a shell command and a function call in one response) fails
 * the follow-up on the first message of a thread too, which no state accessor can reach. Both
 * methods that hand the loop a response (`getInitialResponse` for the first, `materializeResponse`
 * for every later one, in 0.11.0) return it with `replayable` output. The stream the runner reads
 * is another object and keeps OpenRouter's items as they came. A moved method means the shell
 * test with a function call in the same response fails.
 */
export function replayResponses(result: object): void {
  const target = result as Record<string, unknown>
  for (const name of ['getInitialResponse', 'materializeResponse']) {
    const original = target[name]
    if (typeof original !== 'function') continue
    target[name] = async function (this: unknown, ...args: unknown[]) {
      const response: unknown = await original.apply(this, args)
      const record = asRecord(response)
      if (!Array.isArray(record.output)) return response
      const output = replayable(record.output)
      return output === record.output ? response : { ...record, output }
    }
  }
}

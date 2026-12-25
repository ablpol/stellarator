import { ContextStopError, IMAGE_STUB, isHarnessNote, ResponsesError } from '../engine/index.js'
import { call, printable } from '../polytrope/api.js'
import { type Funding, isRecord, refusalOf, type Send } from './shared.js'

/**
 * Polytrope's gateway: the loop's OpenRouter Responses request, sent as it is to
 * `<server>/v1/gateway/responses` with the device token, and its stream read back unchanged. It
 * runs on the person's Polytrope balance; the gateway reports each call's `usage.cost`.
 */

/** A model in Polytrope's list, as far as the terminal reads it. */
export interface Model {
  id: string
  name: string
  /** Its context window in tokens; null when the list does not know it. */
  contextLength?: number | null
  pricing: { promptPerMillion: number | null; completionPerMillion: number | null }
}

/** The line a gateway call cut off mid-stream ends the run with. */
export const CUT_OFF =
  "The model's answer was cut off. Polytrope bills it at what the provider charged (its Usage page shows an upper bound until that is known, usually within minutes), which this command cannot count."
/** The line a run ends with when a gateway call that had begun went quiet too long and was stopped. */
export const TIMED_OUT =
  'The model sent nothing in time, so the call was stopped. Polytrope bills it at what the provider charged (its Usage page shows an upper bound until that is known, usually within minutes), which this command cannot count.'
/** The line a run ends with when a gateway call that had begun ran past the whole request's cap. */
export const OVER_LIMIT =
  'The call ran past its 6-minute limit and was stopped. Polytrope bills it at what the provider charged (its Usage page shows an upper bound until that is known, usually within minutes), which this command cannot count.'
/** The line a run ends with when either timer stopped a call before Polytrope answered it. */
export const NO_ANSWER = 'Polytrope did not answer in time, so the call was stopped.'
/** The engine's silence timer's message; its whole-request cap is `AbortSignal.timeout`'s own. */
const SILENCE = 'The model API sent no data in time'
/** What follows the provider's own words when a call fails mid-stream. */
export const FAILED =
  'Polytrope bills a call that fails mid-stream at what the provider charged, which this command cannot count.'
/** The line of a `502 upstream_failed_billed`: the gateway's two sentences as one, with the count. */
export const BILLED_502 =
  'The model provider stopped before its answer reached you; Polytrope bills what it wrote, which this command cannot count.'
/** The longest stretch of a provider's failure message that is kept. */
const MAX_FAILURE = 200
/** The line a run ends with when Polytrope restarts during a call it does not ask again. */
export const RESTARTED =
  'Polytrope restarted during a model call; it bills the call at what the provider charged, which this command cannot count.'

/**
 * A gateway call Polytrope bills that no `usage.cost` reports: cut off, failed mid-stream, stopped
 * by a timer once it was answered, or ended by a restart that is not asked again. Its message is
 * the one line the run ends with. It is a `ContextStopError` so that a compaction's summary call,
 * whose other failures are dropped and asked again later, ends the run with it too, as a round's
 * call does (its `code` is not read here).
 */
export class BilledCutError extends ContextStopError {
  constructor(line: string) {
    super('context_too_long')
    this.name = 'BilledCutError'
    this.message = line
  }
}

/**
 * The frame the gateway ends a stream with when its server shuts down for a deploy:
 * `{"type":"error","code":"restarting",...}`, as the API contract names it. This is the one place
 * that reads it.
 */
const isRestart = (frame: unknown) =>
  isRecord(frame) && frame.type === 'error' && frame.code === 'restarting'
/** The frames that end an answer, as the loop reads them. */
const ENDS = new Set(['response.completed', 'response.incomplete', 'response.failed', 'error'])
/**
 * The line of an `error` or `response.failed` frame on the gateway's 200 stream, which Polytrope
 * bills and no `usage.cost` reports: the first line of the provider's own words, the device token
 * masked, escaped and cut to `MAX_FAILURE`, then `FAILED`. Undefined for any other frame.
 */
const failedLine = (frame: unknown, token: string): string | undefined => {
  if (!isRecord(frame) || (frame.type !== 'error' && frame.type !== 'response.failed')) return
  const error =
    frame.type === 'error' ? frame : isRecord(frame.response) ? frame.response.error : undefined
  const failure = isRecord(error) ? error : {}
  const first =
    (typeof failure.message === 'string' ? failure.message.trim().split('\n')[0] : '') ||
    'The model request failed.'
  // The device token is masked before the cut, so not even part of it is shown.
  const chars = Array.from(printable(token ? first.split(token).join('****') : first))
  const said =
    chars.length <= MAX_FAILURE ? chars.join('') : `${chars.slice(0, MAX_FAILURE - 1).join('')}…`
  return `${said} ${FAILED}`
}

/**
 * The gateway's stream, line for line as it came, until a call Polytrope bills without a
 * `usage.cost` ends it with a `BilledCutError`, after the lines before it: one that ends without
 * one of `ENDS` (a dropped connection, the server's idle cut, `[DONE]` too early) with `CUT_OFF`,
 * a failure frame with `failedLine`, a restart frame (`isRestart`) that `restart` does not turn
 * into a frame the loop asks again with `RESTARTED`, and a timer of the loop's that stops it with
 * `TIMED_OUT` (silence) or `OVER_LIMIT` (the whole request's cap). A whole last frame without its
 * newline is judged like any other; a half one left at the cut is dropped. An abort (^C) cancels
 * the gateway's stream and ends this one with the abort's reason.
 */
function endingStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  restart: (billed: boolean) => Uint8Array | undefined,
  token: string,
) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let ended = false
  let held = new Uint8Array(0)
  /** Set once the call is known to be billed; thrown once the lines before it are read. */
  let billed: BilledCutError | undefined
  let queued = 0
  // A pending read settles at once (done) when the run stops; the pull then throws its reason.
  const stop = () => {
    reader.cancel(signal.reason).catch(() => {})
  }
  signal.addEventListener('abort', stop, { once: true })
  /** The abort's reason, or the billed line of a timer that stopped the call. */
  const halt = () => {
    if (!signal.aborted) return
    const reason: unknown = signal.reason
    if (reason instanceof Error && reason.name === 'TimeoutError')
      throw new BilledCutError(reason.message === SILENCE ? TIMED_OUT : OVER_LIMIT)
    throw reason
  }
  const put = (c: ReadableStreamDefaultController<Uint8Array>, bytes: Uint8Array) => {
    c.enqueue(bytes)
    queued += 1
  }
  /** Forwards one whole line (with its newline), noting an end frame or `[DONE]` before one. */
  const pass = (c: ReadableStreamDefaultController<Uint8Array>, line: Uint8Array) => {
    const text = decoder.decode(line).trim()
    if (!ended && text.startsWith('data:')) {
      const data = text.slice(5).trim()
      if (data === '[DONE]') {
        billed = new BilledCutError(CUT_OFF)
        return
      }
      try {
        const frame: unknown = JSON.parse(data)
        ended = isRecord(frame) && ENDS.has(String(frame.type))
        if (isRestart(frame)) {
          const again = restart(isRecord(frame) && frame.billed === true)
          if (again) return put(c, again)
          billed = new BilledCutError(RESTARTED)
          return
        }
        const failed = failedLine(frame, token)
        if (failed) {
          billed = new BilledCutError(failed)
          return
        }
      } catch {}
    }
    put(c, line)
  }
  /** At the end of the gateway's stream: a last line without its newline, then the close. */
  const finish = (c: ReadableStreamDefaultController<Uint8Array>) => {
    signal.removeEventListener('abort', stop)
    // A whole frame is judged and passed on, ended by a newline.
    if (held.length > 0) {
      const line = new Uint8Array(held.length + 1)
      line.set(held)
      line[held.length] = 10
      held = new Uint8Array(0)
      const text = decoder.decode(line).trim()
      if (!text.startsWith('data:') || text.slice(5).trim() === '[DONE]') pass(c, line)
      else
        try {
          JSON.parse(text.slice(5).trim())
          pass(c, line)
        } catch {}
    }
    if (!ended) billed ??= new BilledCutError(CUT_OFF)
    if (!billed) c.close()
  }
  return new ReadableStream<Uint8Array>({
    // Reads on until at least one whole line is passed on: a pull that enqueues nothing is not
    // called again, so returning after a chunk with no newline would stall the run. A billed end
    // is thrown by the pull after the one that passed the lines before it.
    async pull(c) {
      if (billed) throw billed
      const before = queued
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>
        try {
          chunk = await reader.read()
        } catch {
          halt()
          chunk = { done: true, value: undefined }
        }
        halt()
        if (chunk.done) finish(c)
        else {
          const bytes = new Uint8Array(held.length + chunk.value.length)
          bytes.set(held)
          bytes.set(chunk.value, held.length)
          let start = 0
          for (let i = bytes.indexOf(10); i !== -1 && !billed; i = bytes.indexOf(10, start)) {
            pass(c, bytes.subarray(start, i + 1))
            start = i + 1
          }
          held = bytes.slice(start)
        }
        if (billed) {
          signal.removeEventListener('abort', stop)
          reader.cancel().catch(() => {})
          if (queued > before) return
          throw billed
        }
        if (chunk.done || queued > before) return
      }
    },
    cancel(reason) {
      signal.removeEventListener('abort', stop)
      return reader.cancel(reason)
    },
  })
}

/** The largest request body the gateway (and the edge before it) takes: 10 MiB. */
export const GATEWAY_BODY_LIMIT_BYTES = 10 * 1024 * 1024
/** The line a call ends with when its body is over the limit even with every picture left out. */
export const TOO_LARGE =
  "This conversation is over Polytrope's 10 MiB request limit even without its pictures. /rewind or a new session makes room."

/** What a picture of this turn reads when `fitBody` leaves it out: it cannot be looked at again. */
export const NEW_PICTURE_STUB =
  "[A picture sent in this turn was left out: with the rest it was over Polytrope's 10 MiB request limit.]"

/**
 * How many pictures `fitBody` left out: from before this turn, read by the agent in this turn
 * (it can read them again), and sent in the person's own newest message.
 */
export interface Shrunk {
  older: number
  read: number
  newest: number
}

/** What the person is told once a turn's requests had pictures left out by `fitBody`. */
export const shrunkLine = ({ older, read, newest }: Shrunk) =>
  [
    older > 0 &&
      `${older} older ${older === 1 ? 'picture was' : 'pictures were'} left out of this turn's requests to fit Polytrope's 10 MiB limit; /rewind or a new session makes room.`,
    read > 0 &&
      `${read} ${read === 1 ? 'picture the agent read in this turn was' : 'pictures the agent read in this turn were'} left out to fit Polytrope's 10 MiB limit; the agent can read ${read === 1 ? 'it' : 'them'} again.`,
    newest > 0 &&
      `${newest} ${newest === 1 ? 'picture sent in this turn was' : 'pictures sent in this turn were'} left out: with the rest ${newest === 1 ? 'it is' : 'they are'} over Polytrope's 10 MiB request limit. Send fewer or smaller pictures.`,
  ]
    .filter(Boolean)
    .join(' ')

/**
 * `body` (the loop's JSON) within `GATEWAY_BODY_LIMIT_BYTES`: its pictures (`input_image` parts of
 * `input`'s messages and tool outputs) become stub text until it fits, oldest first in each kind:
 * those from before the person's newest message, then those the agent read since (both the
 * engine's `IMAGE_STUB`: it can read them again), and only then the person's own newest ones, as
 * `NEW_PICTURE_STUB` (one just sent cannot be looked at again); the rest unchanged. Undefined
 * when it cannot fit.
 */
/**
 * The person's message a turn starts from, as JSON: in the turn's first request, the last user
 * item that is not a harness note (one comes right after it in plan mode or with --time). Later
 * requests add steers and notes, also user items, after it.
 */
function personOf(input: unknown[]): string | undefined {
  const at = input.findLastIndex(
    (item) => isRecord(item) && item.role === 'user' && !isHarnessNote(item),
  )
  return at === -1 ? undefined : JSON.stringify(input[at])
}

function fitBody(body: string, person?: string): { body: string; left: Shrunk } | undefined {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    return
  }
  const input = isRecord(json) && Array.isArray(json.input) ? json.input : []
  const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
  // The person's message this turn started from, as the turn's first request named it; else (a
  // compaction rewrote it) the last user item that is not a harness note.
  const named =
    person === undefined ? -1 : input.findLastIndex((item) => JSON.stringify(item) === person)
  const turn =
    named !== -1
      ? named
      : input.findLastIndex(
          (item) => isRecord(item) && item.role === 'user' && !isHarnessNote(item),
        )
  let size = Buffer.byteLength(body)
  const left: Shrunk = { older: 0, read: 0, newest: 0 }
  const cut = (from: number, to: number, text: string, count: keyof Shrunk) => {
    for (const item of input.slice(from, to)) {
      const parts = !isRecord(item)
        ? null
        : Array.isArray(item.output)
          ? item.output
          : Array.isArray(item.content)
            ? item.content
            : null
      for (let at = 0; parts && at < parts.length && size > GATEWAY_BODY_LIMIT_BYTES; at++) {
        const part: unknown = parts[at]
        if (!isRecord(part) || part.type !== 'input_image') continue
        const stub = { type: 'input_text', text }
        size -= bytes(part) - bytes(stub)
        parts[at] = stub
        left[count] += 1
      }
    }
  }
  const start = Math.max(0, turn)
  cut(0, start, IMAGE_STUB, 'older')
  cut(start + 1, input.length, IMAGE_STUB, 'read')
  cut(start, start + 1, NEW_PICTURE_STUB, 'newest')
  const fitted = JSON.stringify(json)
  return Buffer.byteLength(fitted) <= GATEWAY_BODY_LIMIT_BYTES ? { body: fitted, left } : undefined
}

/**
 * Each loop request to the gateway, with only the device token and the body's type: none of the
 * loop's own headers (its empty key, OpenRouter's attribution) go along, and no redirect is
 * followed (it would carry the token elsewhere). A 429 is not waited out: too many open calls, a
 * spent plan and a busy provider share it, and each ends the run. A stream that ends without its
 * end frame ends the run with `CUT_OFF` (`endingStream`). The body goes as text, never a stream,
 * so it carries its Content-Length: the gateway refuses a chunked body with `411 length_required`.
 * A body over the gateway's 10 MiB is made to fit by `fitBody`, or answered 413 `TOO_LARGE` here.
 *
 * When Polytrope restarts mid-stream, the first time in this send's run with `retryRestart`, and
 * only for a frame without `billed`, the frame goes on as a 503, which the loop asks again while
 * the call has written no text, and `onRestart` is told. A billed frame, a restart under
 * `--budget` (no `retryRestart`), or a second one ends the run with `RESTARTED`: the cut call is
 * billed at what the provider charged, which no cost reports. (A restart before any output may
 * still charge the call's input; the server's own limit, which the retry pays for again.)
 */
export function polytropeSend(o: {
  server: string
  token: string
  retryRestart?: boolean
  onRestart?: () => void
  /** Told, and waited for, when the gateway answers its own 401: the device token is gone. */
  onSignedOut?: () => Promise<void>
  /** Told who pays each call the gateway streams, from its `X-Polytrope-Funding`. */
  onFunding?: (funding: Funding) => void
  /** Told when a body had pictures left out to fit the gateway's limit: once a kind of picture. */
  onShrunk?: (left: Shrunk) => void
}): Send {
  let restarts = 0
  let failures = 0
  /** The kinds of picture `onShrunk` was told of in this send's run. */
  const told = new Set<keyof Shrunk>()
  /**
   * A restart frame: the first in a run with `retryRestart`, and only one without `billed` (no
   * output reached the terminal), goes on as a 503 the loop asks again; `onRestart` is told of it
   * and of a billed one, which ends the call as billed.
   */
  const restart = (billed: boolean) => {
    const again = !billed && o.retryRestart === true && restarts === 0
    if (again || billed) {
      restarts += 1
      o.onRestart?.()
    }
    if (!again) return
    const frame = { type: 'error', code: 503, message: RESTARTED }
    return new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)
  }
  /** The person's message this send's turn started from (`personOf`), named by its first request. */
  let person: string | undefined
  let first = true
  return async (request) => {
    let body = await request.text()
    if (first) {
      first = false
      try {
        const json: unknown = JSON.parse(body)
        if (isRecord(json) && Array.isArray(json.input)) person = personOf(json.input)
      } catch {}
    }
    // A body the gateway would refuse with 413 is never sent: every call after it would be too.
    if (Buffer.byteLength(body) > GATEWAY_BODY_LIMIT_BYTES) {
      const fitted = fitBody(body, person)
      if (!fitted)
        return Response.json(
          { error: { code: 'payload_too_large', message: TOO_LARGE } },
          { status: 413 },
        )
      body = fitted.body
      // Told the first time, and again when a later call loses a kind of picture it had not.
      const kinds = (Object.keys(fitted.left) as (keyof Shrunk)[]).filter((k) => fitted.left[k] > 0)
      if (kinds.some((k) => !told.has(k))) o.onShrunk?.(fitted.left)
      for (const k of kinds) told.add(k)
    }
    const sent = new Request(`${o.server}/v1/gateway/responses`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${o.token}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body,
      signal: request.signal,
      redirect: 'error',
    })
    // Node's Request follows `request.signal` only while it is itself alive (see `postResponse`), and nothing
    // else keeps this one: the call in flight keeps its signal, whose listener keeps the Request.
    sent.signal.addEventListener('abort', () => sent)
    const response = await fetch(sent)
    if (response.status === 401 && o.onSignedOut) {
      const body = await response
        .clone()
        .text()
        .catch(() => '')
      if (refusalOf(new ResponsesError('', 401, body))?.code === 'unauthenticated')
        await o.onSignedOut()
    }
    // A 502 `upstream_failed_billed` was billed (contract section 5): it is never asked again and
    // ends as a billed call. A 502 `upstream_failed` billed nothing: the loop asks it again once,
    // never under --budget (no `retryRestart`); after that it is a 400 the loop leaves.
    if (response.status === 502) {
      const body = await response
        .clone()
        .text()
        .catch(() => '')
      const inner = refusalOf(new ResponsesError('', 502, body))
      const said = inner?.message.trim().split('\n')[0] ?? ''
      if (inner?.code === 'upstream_failed_billed') throw new BilledCutError(BILLED_502)
      if (inner?.code === 'upstream_failed' && !(o.retryRestart === true && failures++ === 0))
        return Response.json({ error: { code: 'upstream_failed', message: said } }, { status: 400 })
    }
    if (!response.ok || !response.body) return response
    if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) return response
    const funding = response.headers.get('x-polytrope-funding')
    if (funding === 'plan' || funding === 'balance' || funding === 'owner') o.onFunding?.(funding)
    // From here the gateway streams the call: a timer that stops it now stops a billed call.
    return new Response(endingStream(response.body, request.signal, restart, o.token), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
}

/**
 * A gateway refusal as the one line the command shows: its message's first line, with what to do
 * for `unauthenticated`; a billed call's own line (`BilledCutError`, or `RESTARTED` as a 503 the
 * loop did not ask again); or `NO_ANSWER` for a call a timer stopped before the gateway answered
 * (once it had, the stream ends it as billed). A spent plan's message already names its refill
 * time in the person's timezone, so it is shown as it is. Undefined for any other error.
 */
export function refusalLine(error: unknown): string | undefined {
  if (error instanceof BilledCutError) return error.message
  // A restart the loop could not ask again, as the call had written text.
  if (error instanceof ResponsesError && error.message === RESTARTED) return error.message
  if (error instanceof Error && error.name === 'TimeoutError') return NO_ANSWER
  const inner = refusalOf(error)
  if (typeof inner?.code !== 'string') return
  let line = inner.message.trim().split('\n')[0] ?? ''
  if (inner.code === 'unauthenticated' && !line.includes('Run stellarator login.'))
    line += ' Run stellarator login.'
  return line
}

/** Where a Polytrope account adds to its balance. */
export const TOP_UP = 'https://polytrope.ai/receipts?add=credits'
/** The gateway's 402s: a balance that is spent, or the account's monthly cap reached. */
export const SPENT = new Set(['balance_empty', 'spend_cap_reached'])

/**
 * What the credits pay over the provider's price: Polytrope's pay-as-you-go markup (`PAYG_MARKUP`
 * in its shared billing constants). The server does not report the markup a balance was bought at.
 */
export const PAYG_MARKUP = 1.1

/** What a run's cost on Polytrope counts. */
export const COST_IS = "the provider's price, before Polytrope's markup"

/**
 * The notes a receipt of a run on Polytrope ends with: what its cost counts, when it is known, and
 * the calls a Polytrope restart cut off.
 */
export function receiptNotes(r: { costUsd: number | null }, restarted: number): string {
  const markup =
    r.costUsd !== null
      ? ` · cost is ${COST_IS}; a call cut off mid-stream is billed by Polytrope at what the provider charged and is not counted here`
      : ''
  const cut =
    restarted > 0 ? ` · ${restarted} call cut off by a Polytrope restart, billed separately` : ''
  return markup + cut
}

/** The models this account may call through the gateway, decided by the same check as a call. */
export async function accountModels(server: string, token: string): Promise<Model[]> {
  return (await call<{ models: Model[] }>(server, '/v1/gateway/models', { token })).models
}

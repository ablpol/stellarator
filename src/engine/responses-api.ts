import { z } from 'zod'
import { readSseData } from './sse.js'

/**
 * OpenRouter's `POST /responses` without the SDK: the request with its retries, the answer as a
 * stream of events or as JSON, and the conversion between the saved form of an item (the SDK's
 * version-1 camelCase, which `conversation_states` rows keep) and the wire form.
 */

/**
 * The SDK's backoff (@openrouter/sdk lib/retries.js). Before try n+1 (n = 0, 1, …) the request
 * waits min(maxMs, the answer's retry-after-ms or retry-after, else initialMs · n^exponent +
 * random() · jitterMs), and starts no new try once totalMs has passed since the first.
 */
export const RETRY = {
  initialMs: 500,
  exponent: 1.5,
  maxMs: 4_000,
  totalMs: 15_000,
  jitterMs: 1_000,
} as const

/**
 * OpenRouter's app attribution: the site and name OpenRouter credits a request's tokens
 * to in its app rankings. Every model call a person's key makes carries them; the agent runner sends
 * the same through the SDK's `httpReferer` and `appTitle`.
 */
export const ATTRIBUTION_HEADERS = {
  'http-referer': 'https://polytrope.ai',
  'x-openrouter-title': 'Polytrope',
} as const

/** One model call's tokens and cost, as the SDK's `PostModelCall` hook reports them. */
export interface ModelCallUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cachedTokens: number
  reasoningTokens: number
  cost?: number
}

export interface WireUsage {
  input_tokens?: number
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number }
  output_tokens?: number
  output_tokens_details?: { reasoning_tokens?: number }
  total_tokens?: number
  cost?: number | null
  cost_details?: Record<string, number>
  server_tool_use_details?: Record<string, number>
}

export interface WireResponse {
  id: string
  model?: string
  status: 'completed' | 'incomplete'
  output: Record<string, unknown>[]
  usage?: WireUsage
  incomplete_details?: { reason?: string } | null
  output_text?: string
  /** Thinking blocks a provider left out of the request it answered, when it says (an adapter's). */
  thinking_dropped?: number
}

/** One SSE data frame, snake_case as sent. */
export interface ResponseEvent {
  type: string
  [key: string]: unknown
}

/**
 * A request OpenRouter refused or an answer that cannot be used: a non-2xx answer (`statusCode`
 * and the `body` it sent, which the runner's balance and key-limit readings need), a
 * `response.failed` or `error` event, a stream with no terminal event, a 200 that is neither, or
 * an empty final answer. Log the status, never the body: it can quote the prompt.
 */
export class ResponsesError extends Error {
  readonly statusCode?: number
  readonly body?: string

  constructor(message: string, statusCode?: number, body?: string) {
    super(message)
    this.name = 'ResponsesError'
    if (statusCode !== undefined) this.statusCode = statusCode
    if (body !== undefined) this.body = body
  }
}

/** Each output token the request may write adds this much to its limit: 40 tokens a second. */
const TOKEN_MS = 25
/** The most a long reply adds up to: 360 s still covers 20k tokens at 60 tokens a second. */
const REQUEST_LIMIT_MS = 360_000

/**
 * How long one request may take in all, every try included: `timeoutMs`, plus `TOKEN_MS` for each
 * output token it may write, up to `mostMs`; never less than `timeoutMs` itself.
 */
export const requestLimitMs = (
  timeoutMs: number,
  maxOutputTokens: number,
  mostMs = REQUEST_LIMIT_MS,
) => Math.max(timeoutMs, Math.min(timeoutMs + maxOutputTokens * TOKEN_MS, mostMs))

export interface PostOptions {
  baseUrl: string
  apiKey: string
  body: Record<string, unknown>
  /** The transport's `request` (chat, motion); `fetch` in tests. */
  send(request: Request): Promise<Response>
  signal: AbortSignal
  /**
   * How long the request may go without a data frame, the wait for the first included; the whole
   * request, every try included, ends at `requestLimitMs` of it and the body's `max_output_tokens`.
   */
  timeoutMs: number
  /** The whole request's limit, when the caller sets its own in place of that. */
  limitMs?: number
  /** Every frame as sent, awaited in order. */
  onEvent(event: ResponseEvent): Promise<void>
  sleep?(ms: number): Promise<void>
  random?(): number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * The codes Bun's fetch puts on the TypeError of a connection that failed, where Node's says
 * `fetch failed`: refused, reset or closed, timed out, a broken pipe, a name that did not resolve
 * (Node retries that one too), and the names older Bun gave the first two.
 */
const BUN_CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'ConnectionRefused',
  'ConnectionClosed',
])

/** The SDK's `isConnectionError`, and Bun's shape of one: the only throws worth a second try. */
function isConnectionError(error: unknown): boolean {
  const message = error instanceof TypeError ? error.message.toLowerCase() : ''
  const code = (error as { code?: unknown } | null)?.code
  return (
    message.startsWith('fetch failed') ||
    message.startsWith('failed to fetch') ||
    (typeof code === 'string' && code.toLowerCase() === 'econnreset') ||
    (error instanceof TypeError && typeof code === 'string' && BUN_CONNECTION_CODES.has(code))
  )
}

/** The wait an answer asks for (`retry-after-ms`, or `retry-after` in seconds or as a date), or 0. */
function retryAfterMs(response: Response): number {
  const ms = Number(response.headers.get('retry-after-ms') ?? '')
  if (response.headers.has('retry-after-ms') && Number.isFinite(ms) && ms >= 0) return ms
  const value = response.headers.get('retry-after') ?? ''
  if (value === '') return 0
  const seconds = Number(value)
  if (Number.isInteger(seconds)) return seconds * 1000
  const at = Date.parse(value)
  return Number.isInteger(at) ? Math.max(0, Math.ceil(at - Date.now())) : 0
}

/** Why an error frame or a failed response says the request failed, and its code when numeric. */
function failureOf(error: unknown): { message: string; code?: number } {
  const record = isRecord(error) ? error : {}
  const message = typeof record.message === 'string' ? record.message : 'The model request failed'
  return typeof record.code === 'number' ? { message, code: record.code } : { message }
}

/** `data:` frames of an event stream, parsed; `:` comments skipped; the stream ends at `[DONE]`. */
export async function* sseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<ResponseEvent> {
  for await (const data of readSseData(body)) yield JSON.parse(data) as ResponseEvent
}

/**
 * The terminal response of an answer: its events go to `onEvent`, each one restarting `idle`, or
 * it is JSON with `output`.
 */
async function readAnswer(
  response: Response,
  options: PostOptions,
  idle: NodeJS.Timeout,
): Promise<WireResponse> {
  const type = response.headers.get('content-type') ?? ''
  if (type.includes('application/json')) {
    const text = await response.text()
    const json: unknown = JSON.parse(text)
    if (isRecord(json) && Array.isArray(json.output)) return json as unknown as WireResponse
    const failure = failureOf(isRecord(json) ? json.error : undefined)
    throw new ResponsesError(failure.message, failure.code, text)
  }
  if (!type.includes('text/event-stream') || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw new ResponsesError('Unexpected response type from the model API')
  }
  for await (const event of sseFrames(response.body)) {
    idle.refresh()
    await options.onEvent(event)
    // The answer is whole here; a connection that drops before [DONE] must not lose it.
    if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      return event.response as WireResponse
    }
    if (event.type === 'response.failed' || event.type === 'error') {
      const failure = failureOf(
        event.type === 'error'
          ? event
          : isRecord(event.response)
            ? event.response.error
            : undefined,
      )
      throw new ResponsesError(failure.message, failure.code, JSON.stringify(event))
    }
  }
  throw new ResponsesError('Stream ended without completion event')
}

/**
 * `POST {baseUrl}/responses`. A 5xx answer or a connection error is tried again with the SDK's
 * backoff (`RETRY`), before any byte of the answer is read; an aborted signal, any other throw
 * (the transport's `ContextStopError` too) and every 4xx are not. A 200 is either an event stream,
 * whose frames go to `onEvent` and whose `response.completed` or `response.incomplete` is the
 * answer, or JSON with `output`. A request that hears no data frame for `timeoutMs`, or runs past
 * its `requestLimitMs`, ends with a `TimeoutError`.
 */
export async function postResponse(options: PostOptions): Promise<WireResponse> {
  const tokens = options.body.max_output_tokens
  const limitMs =
    options.limitMs ?? requestLimitMs(options.timeoutMs, typeof tokens === 'number' ? tokens : 0)
  // Only a data frame restarts it: OpenRouter's keep-alive comments go on while a provider hangs.
  const silence = new AbortController()
  const idle = setTimeout(
    () => silence.abort(new DOMException('The model API sent no data in time', 'TimeoutError')),
    options.timeoutMs,
  )
  const signal = AbortSignal.any([options.signal, silence.signal, AbortSignal.timeout(limitMs)])
  // Node's Request follows `signal` only while the Request itself is alive (undici holds that link weakly), and
  // a provider keeps `request.signal`, not the Request: once it is collected, an interrupt or a timeout would
  // never reach the call. A listener on `signal`, which Node keeps while it can still abort, holds every Request
  // until the answer is read. (Bun keeps the link.)
  const held: Request[] = []
  const hold = () => held
  signal.addEventListener('abort', hold)
  try {
    const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)))
    const random = options.random ?? Math.random
    const started = Date.now()
    const body = JSON.stringify(options.body)
    for (let attempt = 0; ; attempt++) {
      let response: Response | undefined
      try {
        const request = new Request(`${options.baseUrl}/responses`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': 'application/json',
            accept: 'text/event-stream',
            ...ATTRIBUTION_HEADERS,
          },
          body,
          signal,
        })
        held.push(request)
        response = await options.send(request)
      } catch (error) {
        if (signal.aborted || !isConnectionError(error)) throw error
        if (Date.now() - started > RETRY.totalMs) throw error
      }
      if (response && response.status < 500) {
        if (response.ok) return await readAnswer(response, options, idle)
        const text = await response.text()
        throw new ResponsesError(`The model API answered ${response.status}`, response.status, text)
      }
      if (response && (signal.aborted || Date.now() - started > RETRY.totalMs)) {
        const text = await response.text()
        throw new ResponsesError(`The model API answered ${response.status}`, response.status, text)
      }
      const asked = response ? retryAfterMs(response) : 0
      await response?.body?.cancel().catch(() => {})
      const backoff = RETRY.initialMs * attempt ** RETRY.exponent + random() * RETRY.jitterMs
      await sleep(Math.min(asked > 0 ? asked : backoff, RETRY.maxMs))
      signal.throwIfAborted()
    }
  } finally {
    clearTimeout(idle)
    signal.removeEventListener('abort', hold)
  }
}

/** Keys OpenRouter itself spells in camelCase, which the SDK sends as they are. */
const WIRE_CAMEL = new Set(['httpStatus'])

const snake = (key: string) =>
  WIRE_CAMEL.has(key) ? key : key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)

/**
 * The saved form as the wire wants it, for saved items and the request's routing fields: keys
 * camel → snake at every depth (values as they are), an item the SDK could not parse
 * (`{isUnknown, raw}`) as it came, and a `shell_call_output` entry's `additionalProperties` (the
 * SDK schema's catch-all) spread onto the entry.
 */
export function toWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toWire)
  if (!isRecord(value)) return value
  if (value.isUnknown === true && 'raw' in value) return value.raw
  const shellOutput = value.type === 'shell_call_output'
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    out[snake(key)] =
      shellOutput && key === 'output' && Array.isArray(entry)
        ? entry.map((result) => {
            if (!isRecord(result) || !isRecord(result.additionalProperties)) return toWire(result)
            const { additionalProperties, ...rest } = result
            return { ...additionalProperties, ...(toWire(rest) as Record<string, unknown>) }
          })
        : toWire(entry)
  }
  return out
}

// The inbound schemas of the six item types the loop receives, copied from @openrouter/sdk 0.13.67's
// generated models (field names, required fields, unions); wire-items.test.ts holds them to it.

/** A key's saved spelling: the SDK renames each snake_case wire field of these types to camelCase. */
const camel = (record: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [
      key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()),
      entry,
    ]),
  )

/**
 * The SDK's forward-compatible union: a value whose discriminator it does not know, or whose shape
 * fails, is kept as `{ raw, type: 'UNKNOWN', isUnknown: true }` instead of failing the parse.
 */
function unionOf(options: Record<string, z.ZodType>) {
  return z.unknown().transform((input): unknown => {
    const fallback = { raw: input, type: 'UNKNOWN', isUnknown: true }
    if (!isRecord(input) || typeof input.type !== 'string') return fallback
    const schema = Object.hasOwn(options, input.type) ? options[input.type] : undefined
    const parsed = schema?.safeParse(input)
    return parsed?.success ? parsed.data : fallback
  })
}

const STATUS = z.enum(['completed', 'incomplete', 'in_progress'])
/** An open enum: the SDK takes any string beside the values it lists. */
const OPEN = z.string()

const annotation = unionOf({
  file_citation: z
    .object({
      file_id: z.string(),
      filename: z.string(),
      index: z.int(),
      type: z.literal('file_citation'),
    })
    .transform(camel),
  url_citation: z
    .object({
      content: z.string().optional(),
      end_index: z.int(),
      start_index: z.int(),
      title: z.string(),
      type: z.literal('url_citation'),
      url: z.string(),
    })
    .transform(camel),
  file_path: z
    .object({ file_id: z.string(), index: z.int(), type: z.literal('file_path') })
    .transform(camel),
})

const topLogprob = z.object({ bytes: z.array(z.int()), logprob: z.number(), token: z.string() })

const messagePart = unionOf({
  output_text: z.object({
    annotations: z.array(annotation).optional(),
    logprobs: z
      .array(topLogprob.extend({ top_logprobs: z.array(topLogprob) }).transform(camel))
      .optional(),
    text: z.string(),
    type: z.literal('output_text'),
  }),
  refusal: z.object({ refusal: z.string(), type: z.literal('refusal') }),
})

const outputItem = unionOf({
  message: z.object({
    content: z.array(messagePart),
    id: z.string(),
    phase: z.enum(['commentary', 'final_answer']).nullable().optional(),
    role: z.literal('assistant'),
    status: STATUS.optional(),
    type: z.literal('message'),
  }),
  reasoning: z
    .object({
      content: z
        .array(z.object({ text: z.string(), type: z.literal('reasoning_text') }))
        .nullable()
        .optional(),
      encrypted_content: z.string().nullable().optional(),
      id: z.string(),
      status: STATUS.optional(),
      summary: z.array(z.object({ text: z.string(), type: z.literal('summary_text') })),
      type: z.literal('reasoning'),
      format: OPEN.nullable().optional(),
      signature: z.string().nullable().optional(),
    })
    .transform(camel),
  function_call: z
    .object({
      arguments: z.string(),
      call_id: z.string(),
      id: z.string().optional(),
      name: z.string(),
      namespace: z.string().optional(),
      status: STATUS.optional(),
      type: z.literal('function_call'),
    })
    .transform(camel),
  'openrouter:web_search': z.object({
    action: z
      .object({
        query: z.string(),
        sources: z.array(z.object({ type: z.literal('url'), url: z.string() })).optional(),
        type: z.literal('search'),
      })
      .optional(),
    id: z.string().optional(),
    status: OPEN,
    type: z.literal('openrouter:web_search'),
  }),
  'openrouter:web_fetch': z.object({
    content: z.string().optional(),
    error: z.string().optional(),
    httpStatus: z.int().optional(),
    id: z.string().optional(),
    status: OPEN,
    title: z.string().optional(),
    type: z.literal('openrouter:web_fetch'),
    url: z.string().optional(),
  }),
  'openrouter:datetime': z.object({
    datetime: z.string(),
    id: z.string().optional(),
    status: OPEN,
    timezone: z.string(),
    type: z.literal('openrouter:datetime'),
  }),
})

/**
 * A response's output item as the SDK's inbound parse leaves it, which is the form rows save:
 * unknown keys dropped, snake_case renamed, and an item, part or annotation that fails its schema
 * kept as `{ type: 'UNKNOWN', isUnknown: true, raw }` where the SDK keeps it. Any other item type
 * (`openrouter:shell`) is kept so too; `replayable` turns it into something a request can carry.
 */
export function fromWire(item: Record<string, unknown>): Record<string, unknown> {
  return outputItem.parse(item) as Record<string, unknown>
}

/** A response's usage as the SDK's `PostModelCall` hook reports it. */
export function usageOf(usage: WireUsage | undefined): ModelCallUsage {
  return {
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
    totalTokens: usage?.total_tokens ?? 0,
    cachedTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
    reasoningTokens: usage?.output_tokens_details?.reasoning_tokens ?? 0,
    ...(typeof usage?.cost === 'number' && { cost: usage.cost }),
  }
}

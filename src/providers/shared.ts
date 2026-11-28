import { type ResponseEvent, ResponsesError } from '../engine/responses-api.js'

export type Row = Record<string, unknown>

/** A model provider as the loop sees it: an OpenRouter Responses request in, its answer out. */
export type Send = (request: Request) => Promise<Response>

export const isRecord = (value: unknown): value is Row =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * A provider's own words for its refusal: the `error` object of its JSON answer
 * (`{error:{message,...}}`) when it carries a message, never the request. Undefined for anything else.
 */
export function refusalOf(error: unknown): (Row & { message: string }) | undefined {
  if (!(error instanceof ResponsesError) || error.statusCode === undefined || !error.body) return
  let inner: unknown
  try {
    inner = (JSON.parse(error.body) as { error?: unknown } | null)?.error
  } catch {
    return
  }
  if (isRecord(inner) && typeof inner.message === 'string')
    return inner as Row & { message: string }
}

/**
 * A tool's output as the model reads it. The loop JSON-encodes every output, which suits the
 * product's tools that return objects; a string output (a command's output, a file's lines) would
 * then reach the model quoted, its line breaks and quotes escaped. An output that is a JSON string
 * goes as its text; anything else (an object or an array, an error envelope, a number, text that is
 * not JSON at all) goes as it came.
 */
export function plainText(output: string): string {
  try {
    const value: unknown = JSON.parse(output)
    return typeof value === 'string' ? value : output
  } catch {
    return output
  }
}

/** A rate limit, a provider overloaded or unavailable: worth waiting out rather than ending a run. */
const BUSY = new Set([429, 503, 529])
const MORE_TRIES = 6
const ASKED_CAP_MS = 60_000
const FIRST_WAIT_MS = 2_000
const WAIT_CAP_MS = 15_000

/** The wait an answer asks for: `retry-after-ms`, or `retry-after` in seconds or as a date. */
function askedMs(response: Response): number | undefined {
  const asked = Number(response.headers.get('retry-after-ms') ?? '')
  if (response.headers.has('retry-after-ms') && Number.isFinite(asked) && asked > 0) return asked
  const value = response.headers.get('retry-after') ?? ''
  const seconds = value.trim() === '' ? Number.NaN : Number(value)
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()
  return ms > 0 ? ms : undefined
}

/** A wait before asking again: the status that asked for it, how long, which retry of how many. */
export interface Wait {
  status: number
  ms: number
  attempt: number
  of: number
}

/** Who pays a gateway call, as its `X-Polytrope-Funding` header says. */
export type Funding = 'plan' | 'balance' | 'owner'

/** What the interface hears from a provider while a request is under way. */
export interface SendHooks {
  /** Polytrope: who pays the call, from its 200's `X-Polytrope-Funding`. */
  onFunding?(funding: Funding): void
  onWait?(wait: Wait): void
  /** Polytrope: whether a call its restart cut off is asked again; not under a budget. */
  retryRestart?: boolean
  /** Polytrope: a call its restart cut off is asked again. */
  onRestart?(): void
  /** Polytrope: pictures were left out to fit its 10 MiB limit, once a kind in the turn. */
  onShrunk?(left: { older: number; read: number; newest: number }): void
}

/**
 * `ask` again while it answers 429, 503 or 529, before any of the body is read: up to six more
 * tries, waiting what the answer asks (at most 60 s), else 2 s doubling to 15 s. The last answer is
 * returned as it came; a throw from `ask` is not caught. `signal` ends a wait at once with its
 * reason. `sleep` is the wait, a timer unless a test gives one; `onWait` is told of each wait before
 * it starts, so the interface can say why nothing is happening. These waits do not restart
 * `postResponse`'s idle timer, which only data frames do, so the loop's `requestTimeoutMs` must
 * leave room for them (the command sets 180 s).
 */
export async function askWhileBusy(
  ask: () => Promise<Response>,
  signal: AbortSignal,
  sleep?: (ms: number) => Promise<void>,
  onWait?: (wait: Wait) => void,
): Promise<Response> {
  for (let retry = 0; ; retry++) {
    const response = await ask()
    if (!BUSY.has(response.status) || retry === MORE_TRIES) return response
    const asked = askedMs(response)
    await response.body?.cancel().catch(() => {})
    const ms = asked
      ? Math.min(asked, ASKED_CAP_MS)
      : Math.min(FIRST_WAIT_MS * 2 ** retry, WAIT_CAP_MS)
    signal.throwIfAborted()
    onWait?.({ status: response.status, ms, attempt: retry + 1, of: MORE_TRIES })
    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const abort = () => {
        clearTimeout(timer)
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
      const done = () => {
        signal.removeEventListener('abort', abort)
        resolve()
      }
      if (sleep) sleep(ms).then(done, reject)
      else timer = setTimeout(done, ms)
    })
  }
}

/** Responses frames as the `text/event-stream` answer `postResponse` reads. */
export function eventStreamResponse(stream: AsyncGenerator<ResponseEvent>): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await stream.next()
      if (next.done) controller.close()
      else controller.enqueue(encoder.encode(`data: ${JSON.stringify(next.value)}\n\n`))
    },
    async cancel() {
      await stream.return(undefined)
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

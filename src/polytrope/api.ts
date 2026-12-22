/** The address of Polytrope's API when nothing overrides it. */
export const DEFAULT_SERVER = 'https://api.polytrope.ai'

/** An answer from Polytrope that is not a success, or a failure to reach it (status 0). */
export class PolytropeError extends Error {
  status: number
  code: string
  /** The whole `error` object of the answer, for fields such as `windowEndsAt`. */
  body?: Record<string, unknown>
  /** The answer's `Retry-After` in whole seconds, when it is a whole number above 0. */
  readonly retryAfterS?: number
  constructor(
    status: number,
    code: string,
    message: string,
    body?: Record<string, unknown>,
    retryAfterS?: number,
  ) {
    super(message)
    this.name = 'PolytropeError'
    this.status = status
    this.code = code
    this.body = body
    this.retryAfterS = retryAfterS
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The server to talk to: `STELLARATOR_POLYTROPE_URL` or the default, as its origin. Only https is
 * accepted, or http on this machine, and nothing but the scheme, host and port: a user part
 * (`https://api.polytrope.ai@evil.example`), a path, a query or a fragment is refused.
 */
export function polytropeServer(env: Record<string, string | undefined> = process.env): string {
  let url: URL | undefined
  try {
    url = new URL(env.STELLARATOR_POLYTROPE_URL || DEFAULT_SERVER)
  } catch {}
  if (
    !url ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname))) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new PolytropeError(
      0,
      'bad_server',
      'STELLARATOR_POLYTROPE_URL must be an https address, or http on this machine, with nothing after the host.',
    )
  return url.origin
}

/** The most a JSON answer from Polytrope may hold, and one line of an event stream. */
const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_LINE = 1024 * 1024
const CALL_TIMEOUT_MS = 30_000

/** A body's text, refused once it passes `MAX_BODY_BYTES` rather than read on without end. */
async function cappedText(res: Response): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY_BYTES)
        throw new PolytropeError(res.status, 'too_large', 'Polytrope answered with too much.')
      chunks.push(value)
    }
  } finally {
    reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function send(
  server: string,
  path: string,
  o: { token?: string; method?: string; body?: unknown; signal?: AbortSignal; accept?: string },
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (o.token) headers.authorization = `Bearer ${o.token}`
  if (o.body !== undefined) headers['content-type'] = 'application/json'
  if (o.accept) headers.accept = o.accept
  let res: Response
  try {
    res = await fetch(server + path, {
      method: o.method ?? 'GET',
      headers,
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
      signal: o.signal,
      // A redirect would carry the token and the body (a poll token, a decision) to another address.
      redirect: 'error',
    })
  } catch (e) {
    if (o.signal?.aborted) throw e
    throw new PolytropeError(0, 'unreachable', `Polytrope could not be reached at ${server}.`)
  }
  if (res.ok) return res
  const header = res.headers.get('retry-after') ?? ''
  const retryAfterS = /^[0-9]{1,9}$/.test(header) && Number(header) > 0 ? Number(header) : undefined
  let error: Record<string, unknown> | undefined
  try {
    error = (JSON.parse(await cappedText(res)) as { error?: Record<string, unknown> }).error
  } catch {}
  if (error && typeof error.code === 'string' && typeof error.message === 'string')
    throw new PolytropeError(res.status, error.code, error.message, error, retryAfterS)
  throw new PolytropeError(
    res.status,
    'http_error',
    `Polytrope answered ${res.status}.`,
    undefined,
    retryAfterS,
  )
}

/**
 * One JSON call, given 30 s to answer whole. A 204 answers `undefined`; any failure throws a
 * `PolytropeError`, no answer in time `unreachable` and an answer over 4 MB `too_large`.
 */
export async function call<T>(
  server: string,
  path: string,
  o: {
    token?: string
    method?: 'GET' | 'POST' | 'DELETE'
    body?: unknown
    signal?: AbortSignal
  } = {},
): Promise<T> {
  const timeout = new AbortController()
  const timer = setTimeout(
    () => timeout.abort(new DOMException('Polytrope did not answer in time.', 'TimeoutError')),
    CALL_TIMEOUT_MS,
  )
  const signal = o.signal ? AbortSignal.any([o.signal, timeout.signal]) : timeout.signal
  try {
    const res = await send(server, path, { ...o, signal })
    if (res.status === 204) return undefined as T
    const text = await cappedText(res)
    try {
      return JSON.parse(text) as T
    } catch {
      throw new PolytropeError(res.status, 'http_error', `Polytrope answered ${res.status}.`)
    }
  } catch (e) {
    if (timeout.signal.aborted && !o.signal?.aborted)
      throw new PolytropeError(0, 'unreachable', `Polytrope did not answer in time at ${server}.`)
    throw e
  } finally {
    clearTimeout(timer)
  }
}

/** An authed event-stream GET. Answers the body, or `null` when there is none (204). */
export async function openStream(
  server: string,
  path: string,
  o: { token: string; signal?: AbortSignal },
): Promise<ReadableStream<Uint8Array> | null> {
  const res = await send(server, path, { ...o, accept: 'text/event-stream' })
  return res.status === 204 ? null : res.body
}

/**
 * The frames of a `text/event-stream` body. Comment lines are skipped (with `pings`, each is
 * yielded as `{ ping: true }`), `data:` lines of one frame are joined with a newline, and a frame
 * ends on a blank line.
 */
export async function* sseEvents(
  body: ReadableStream<Uint8Array>,
  o: { pings?: boolean } = {},
): AsyncGenerator<{ id?: string; event?: string; data: string; ping?: true }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let id: string | undefined
  let event: string | undefined
  let data: string[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r\n|\n|\r(?!$)/)
      buffer = done ? '' : (lines.pop() ?? '')
      if (buffer.length > MAX_LINE || lines.some((l) => l.length > MAX_LINE))
        throw new PolytropeError(0, 'too_large', "A line of the run's events was too long.")
      if (done && lines.at(-1) === '') lines.pop()
      for (const line of lines) {
        if (line === '') {
          if (data.length > 0) yield { id, event, data: data.join('\n') }
          id = event = undefined
          data = []
        } else if (line.startsWith(':')) {
          if (o.pings) yield { data: '', ping: true }
        } else {
          const i = line.indexOf(':')
          const field = i === -1 ? line : line.slice(0, i)
          let v = i === -1 ? '' : line.slice(i + 1)
          if (v.startsWith(' ')) v = v.slice(1)
          if (field === 'data') data.push(v)
          else if (field === 'id') id = v
          else if (field === 'event') event = v
        }
      }
      if (done) return
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

const UNPRINTABLE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: finding them is the point.
  /[\0-\x08\n-\x1f\x7f-\x9f\p{Cf}\u2028\u2029\u115f\u1160\u3164\uffa0\u2800\u3000\u2000-\u200a\u17b4\u17b5]|\u034f/gu

/**
 * Text from Polytrope as the terminal may show it: control characters (C0 but tab, DEL, C1),
 * format characters such as bidi overrides, the line and paragraph separators and the characters that
 * render blank or nearly (U+115F, U+1160, U+3164, U+FFA0, U+2800, U+3000, U+2000-U+200A, U+034F,
 * U+17B4, U+17B5) are written as visible escapes (`\x1b`, `\u202e`), so
 * the server's words cannot move the cursor, erase a line or set the clipboard. With
 * `keepNewlines` (a reply) a newline and the spaces U+3000 and U+2000-U+200A are kept and a carriage return dropped (a reply's CRLF may arrive split
 * between two deltas); the joiner inside an emoji is always kept.
 */
export function printable(text: string, keepNewlines = false): string {
  return text.replace(UNPRINTABLE, (c) => {
    if (keepNewlines && c === '\r') return ''
    // In a reply these are ordinary spaces (Japanese, Chinese, French text); elsewhere they hide words.
    if (keepNewlines && (c === '\u3000' || (c >= '\u2000' && c <= '\u200a'))) return c
    if ((c === '\n' && keepNewlines) || c === '\u200d') return c
    const code = c.codePointAt(0) ?? 0
    const hex = code.toString(16)
    return code <= 0xff
      ? `\\x${hex.padStart(2, '0')}`
      : code <= 0xffff
        ? `\\u${hex.padStart(4, '0')}`
        : `\\u{${hex}}`
  })
}

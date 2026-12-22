import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  call,
  openStream,
  PolytropeError,
  polytropeServer,
  printable,
  sseEvents,
} from '../../src/polytrope/api'

const S = 'http://127.0.0.1:9'
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const stream = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const x of chunks) c.enqueue(new TextEncoder().encode(x))
      c.close()
    },
  })
const rejection = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as PolytropeError
  }
  throw new Error('did not reject')
}

afterEach(() => vi.unstubAllGlobals())

describe('polytropeServer', () => {
  it('defaults, trims and validates', () => {
    expect(polytropeServer({})).toBe('https://api.polytrope.ai')
    expect(polytropeServer({ STELLARATOR_POLYTROPE_URL: 'http://127.0.0.1:9/' })).toBe(S)
    expect(() => polytropeServer({ STELLARATOR_POLYTROPE_URL: 'http://example.com' })).toThrow(
      expect.objectContaining({ code: 'bad_server' }),
    )
    expect(() => polytropeServer({ STELLARATOR_POLYTROPE_URL: 'nonsense' })).toThrow(
      expect.objectContaining({ code: 'bad_server' }),
    )
  })
  it('answers the origin, and refuses a user, a path, a query or a fragment', () => {
    expect(polytropeServer({ STELLARATOR_POLYTROPE_URL: 'HTTPS://API.Polytrope.ai/' })).toBe(
      'https://api.polytrope.ai',
    )
    for (const bad of [
      'https://api.polytrope.ai@evil.example',
      'https://user:pass@api.polytrope.ai',
      'https://api.polytrope.ai/v1',
      'https://api.polytrope.ai/?x=1',
      'https://api.polytrope.ai/#x',
    ])
      expect(() => polytropeServer({ STELLARATOR_POLYTROPE_URL: bad })).toThrow(
        expect.objectContaining({ code: 'bad_server' }),
      )
  })
})

describe('call', () => {
  it('sends the token and a JSON body', async () => {
    const f = vi.fn(async () => json(200, { ok: 1 }))
    vi.stubGlobal('fetch', f)
    expect(await call(S, '/v1/me', { token: 'tok' })).toEqual({ ok: 1 })
    let init = (f.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok')
    await call(S, '/v1/x', { method: 'POST', body: { a: 1 } })
    init = (f.mock.calls[1] as unknown as [string, RequestInit])[1]
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/json')
    expect(init.body).toBe('{"a":1}')
  })
  it('returns undefined on 204', async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 204 }))
    expect(await call(S, '/v1/x', { method: 'DELETE' })).toBeUndefined()
  })
  it('throws the error body', async () => {
    const message = 'Your balance is $0. Top up in Polytrope to keep going.'
    vi.stubGlobal('fetch', async () => json(402, { error: { code: 'balance_empty', message } }))
    const e = await rejection(call(S, '/v1/x'))
    expect(e).toBeInstanceOf(PolytropeError)
    expect([e.status, e.code, e.message]).toEqual([402, 'balance_empty', message])
  })
  it('keeps windowEndsAt on body', async () => {
    const error = { code: 'plan_window_spent', message: 'm', windowEndsAt: '2026-11-20T10:00:00Z' }
    vi.stubGlobal('fetch', async () => json(429, { error }))
    const e = await rejection(call(S, '/v1/x'))
    expect(e.body?.windowEndsAt).toBe('2026-11-20T10:00:00Z')
  })
  it('a 429 carries its Retry-After in seconds', async () => {
    const error = { code: 'rate_limited', message: 'Wait.' }
    const answer = (retry?: string) => async () =>
      new Response(JSON.stringify({ error }), {
        status: 429,
        headers: retry === undefined ? {} : { 'retry-after': retry },
      })
    const wait = async (retry?: string) => {
      vi.stubGlobal('fetch', answer(retry))
      return (await rejection(call(S, '/v1/x'))).retryAfterS
    }
    expect(await wait('7')).toBe(7)
    for (const bad of [undefined, '0', '-3', '1.5', 'soon', '', 'Wed, 21 Oct 2026 07:28:00 GMT'])
      expect(await wait(bad)).toBeUndefined()
  })
  it('maps a 2xx that is not JSON to http_error', async () => {
    vi.stubGlobal('fetch', async () => new Response('<html>', { status: 200 }))
    const e = await rejection(call(S, '/v1/x'))
    expect([e.status, e.code, e.message]).toEqual([200, 'http_error', 'Polytrope answered 200.'])
  })
  it('maps a plain-text error to http_error', async () => {
    vi.stubGlobal('fetch', async () => new Response('too big', { status: 413 }))
    const e = await rejection(call(S, '/v1/x'))
    expect([e.status, e.code, e.message]).toEqual([413, 'http_error', 'Polytrope answered 413.'])
  })
  it('maps a network failure to unreachable', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed')
    })
    const e = await rejection(call(S, '/v1/x'))
    expect([e.status, e.code, e.message]).toEqual([
      0,
      'unreachable',
      `Polytrope could not be reached at ${S}.`,
    ])
  })
  it('passes an abort through', async () => {
    const ac = new AbortController()
    vi.stubGlobal('fetch', async () => {
      throw ac.signal.reason
    })
    ac.abort(new DOMException('stop', 'AbortError'))
    await expect(call(S, '/v1/x', { signal: ac.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
  })
})

describe('call limits', () => {
  afterEach(() => vi.useRealTimers())
  it('never follows a redirect', async () => {
    const f = vi.fn(async () => json(200, {}))
    vi.stubGlobal('fetch', f)
    await call(S, '/v1/x', { method: 'POST', body: { a: 1 } })
    await openStream(S, '/v1/s', { token: 't' })
    for (const c of f.mock.calls as unknown as [string, RequestInit][])
      expect(c[1].redirect).toBe('error')
  })
  it('gives up after 30 s with no answer, as unreachable', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
        ),
    )
    const pending = rejection(call(S, '/v1/x'))
    await vi.advanceTimersByTimeAsync(30_000)
    const e = await pending
    expect([e.status, e.code]).toEqual([0, 'unreachable'])
  })
  it('refuses an answer over 4 MB', async () => {
    vi.stubGlobal('fetch', async () => new Response(`"${'x'.repeat(4 * 1024 * 1024)}"`))
    const e = await rejection(call(S, '/v1/x'))
    expect(e).toBeInstanceOf(PolytropeError)
    expect(e.code).toBe('too_large')
    vi.stubGlobal('fetch', async () =>
      json(500, { error: { code: 'internal', message: 'x'.repeat(4 * 1024 * 1024) } }),
    )
    expect((await rejection(call(S, '/v1/x'))).code).toBe('http_error')
  })
})

describe('openStream', () => {
  it('returns the body, null on 204, throws on 401', async () => {
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    f.mockResolvedValueOnce(new Response(stream('x'), { status: 200 }))
    expect(await openStream(S, '/v1/s', { token: 't' })).toBeInstanceOf(ReadableStream)
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect((init.headers as Record<string, string>).accept).toBe('text/event-stream')
    f.mockResolvedValueOnce(new Response(null, { status: 204 }))
    expect(await openStream(S, '/v1/s', { token: 't' })).toBeNull()
    f.mockResolvedValueOnce(json(401, { error: { code: 'unauthenticated', message: 'No.' } }))
    const e = await rejection(openStream(S, '/v1/s', { token: 't' }))
    expect([e.status, e.code, e.message]).toEqual([401, 'unauthenticated', 'No.'])
  })
})

describe('sseEvents', () => {
  const collect = async (b: ReadableStream<Uint8Array>) => {
    const out = []
    for await (const f of sseEvents(b)) out.push(f)
    return out
  }
  const frame = { id: '3', event: 'text.delta', data: '{"delta":"hi"}' }
  it('skips comments and yields a frame', async () => {
    expect(
      await collect(stream(': ping\n\nid: 3\nevent: text.delta\ndata: {"delta":"hi"}\n\n')),
    ).toEqual([frame])
  })
  it('parses across chunk boundaries and CRLF, joins data lines', async () => {
    const text = 'id: 3\r\nevent: text.delta\r\ndata: {"delta":"hi"}\r\n\r\ndata: a\ndata: b\n\n'
    for (const n of [1, 3, 7]) {
      const chunks = text.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')) ?? []
      expect(await collect(stream(...chunks))).toEqual([frame, { data: 'a\nb' }])
    }
  })
})

describe('sseEvents line cap', () => {
  it('refuses a line over 1 MB rather than buffering it', async () => {
    const big = 'x'.repeat(1024 * 1024 + 1)
    const it = sseEvents(stream('data: ', big.slice(0, 600_000), big.slice(600_000)))
    await expect(it.next()).rejects.toMatchObject({ code: 'too_large' })
  })
})

describe('printable', () => {
  it('escapes control, DEL, C1 and format characters, keeping tabs', () => {
    expect(printable('x\x1b[2K\rAda asks: ok')).toBe('x\\x1b[2K\\x0dAda asks: ok')
    expect(printable('\x1b]52;c;aGk=\x07')).toBe('\\x1b]52;c;aGk=\\x07')
    expect(printable('a\x7fb\x9bc\td')).toBe('a\\x7fb\\x9bc\td')
    expect(printable('pay \u202eliame\u2066')).toBe('pay \\u202eliame\\u2066')
    expect(printable('\u{e0041}')).toBe('\\u{e0041}')
  })
  it('escapes line and paragraph separators and blank-rendering fillers', () => {
    expect(printable('a\u2028b\u2029c')).toBe('a\\u2028b\\u2029c')
    expect(printable('\u3164\u115f\u1160\uffa0')).toBe('\\u3164\\u115f\\u1160\\uffa0')
    expect(printable('\u2800\u3000\u034f\u17b4\u17b5')).toBe('\\u2800\\u3000\\u034f\\u17b4\\u17b5')
    for (let c = 0x2000; c <= 0x200a; c++)
      expect(printable(`a${String.fromCharCode(c)}b`)).toBe(`a\\u${c.toString(16)}b`)
    expect(printable('a b\u00e9')).toBe('a b\u00e9')
    // In a reply they are ordinary spaces (Japanese, Chinese, French): kept as they are.
    expect(printable('\u3053\u3000\u3093 1\u2009000 \u00ab\u202fx\u202f\u00bb', true)).toBe(
      '\u3053\u3000\u3093 1\u2009000 \u00ab\u202fx\u202f\u00bb',
    )
    for (let c = 0x2000; c <= 0x200a; c++)
      expect(printable(String.fromCharCode(c), true)).toBe(String.fromCharCode(c))
    expect(printable('\u3000\u2800', true)).toBe('\u3000\\u2800')
  })
  it('keeps newlines only when asked, and an emoji joiner', () => {
    expect(printable('a\nb')).toBe('a\\x0ab')
    expect(printable('a\nb\r', true)).toBe('a\nb')
    expect(printable('a\rb')).toBe('a\\x0db')
    expect(printable('\u{1f469}\u200d\u{1f4bb}')).toBe('\u{1f469}\u200d\u{1f4bb}')
  })
})

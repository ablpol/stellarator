import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HARNESS_NOTE_PREFIX, IMAGE_STUB, ResponsesError } from '../../src/engine/index.js'
import {
  accountModels,
  BilledCutError,
  NEW_PICTURE_STUB,
  polytropeSend,
  refusalLine,
  type Shrunk,
  shrunkLine,
} from '../../src/providers/polytrope.js'
import { runTurn } from '../../src/run.js'
import { openSession } from '../../src/session/session.js'

const S = 'http://127.0.0.1:1'
const CUT_OFF =
  "The model's answer was cut off. Polytrope bills it at what the provider charged (its Usage page shows an upper bound until that is known, usually within minutes), which this command cannot count."

const err = (status: number, code: string, message: string, extra = {}) =>
  new ResponsesError(
    `The model API answered ${status}`,
    status,
    JSON.stringify({ error: { code, message, ...extra } }),
  )

let home: string
let work: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'stl-gw-home-'))
  work = await mkdtemp(join(tmpdir(), 'stl-gw-work-'))
  vi.stubEnv('STELLARATOR_HOME', home)
  // The shell tool marks each command's own environment; this keeps the test's clear.
  vi.stubEnv('STELLARATOR_SESSION', undefined)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await rm(home, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
})

/** A fetch stub keeping every request, answering each with `answer`. */
const stubFetch = (answer: (request: Request) => Response) => {
  const seen: { request: Request; body: string }[] = []
  vi.stubGlobal('fetch', async (input: Request | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    seen.push({ request, body: await request.clone().text() })
    return answer(request)
  })
  return seen
}

/** The gateway's stream: one reply, then `response.completed` with this usage. */
const gatewayStream = (usage: Record<string, unknown>) => {
  const response = {
    id: 'gen-1',
    status: 'completed',
    output: [
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Hello.', annotations: [] }],
      },
    ],
    usage,
  }
  const frames = [
    { type: 'response.output_text.delta', delta: 'Hello.' },
    { type: 'response.completed', response },
  ]
  return new Response(
    `: keep-alive\n\n${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

const turn = async (budgetUsd?: number, send = polytropeSend({ server: S, token: 'tok' })) =>
  runTurn({
    prompt: 'hi',
    model: 'anthropic/claude-haiku-5-5',
    send,
    session: await openSession({ home, cwd: work }),
    home,
    cwd: work,
    budgetUsd,
    signal: new AbortController().signal,
  })

const FAILED =
  'Polytrope bills a call that fails mid-stream at what the provider charged, which this command cannot count.'
const RESTARTED =
  'Polytrope restarted during a model call; it bills the call at what the provider charged, which this command cannot count.'
/** A stream the gateway's server cut on its way down, after `before` (frames as text). */
const restarting = (before = '') =>
  new Response(
    `: keep-alive\n\n${before}data: ${JSON.stringify({ type: 'error', code: 'restarting', message: 'Polytrope is restarting.' })}\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  )

describe('a Polytrope restart mid-stream', () => {
  const answers = (...list: (() => Response)[]) => {
    let n = 0
    return stubFetch(() => {
      const next = list[Math.min(n++, list.length - 1)]
      if (!next) throw new Error('no answer')
      return next()
    })
  }
  const counted = (retryRestart: boolean) => {
    let restarts = 0
    const send = polytropeSend({
      server: S,
      token: 'tok',
      retryRestart,
      onRestart: () => {
        restarts += 1
      },
    })
    return { send, restarts: () => restarts }
  }

  it('the first one asks again once, and the reply arrives', async () => {
    const seen = answers(restarting, () =>
      gatewayStream({ input_tokens: 12, output_tokens: 3, cost: 0.00004 }),
    )
    const c = counted(true)
    const result = await turn(undefined, c.send)
    expect(result.text).toBe('Hello.')
    expect(seen).toHaveLength(2)
    expect(c.restarts()).toBe(1)
  })

  it('a second one in the same run ends it with one line', async () => {
    const seen = answers(restarting)
    const c = counted(true)
    const error = await turn(undefined, c.send).catch((e: unknown) => e)
    expect(seen).toHaveLength(2)
    expect(error).toBeInstanceOf(BilledCutError)
    expect(refusalLine(error)).toBe(RESTARTED)
  })

  it('a restart frame marked billed is never asked again, and is counted on the receipt', async () => {
    const delta = `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hel' })}\n\n`
    const billed = () =>
      new Response(
        `${delta}data: ${JSON.stringify({ type: 'error', code: 'restarting', message: 'Polytrope is restarting.', billed: true })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      )
    const seen = answers(billed, () =>
      gatewayStream({ input_tokens: 12, output_tokens: 3, cost: 0.00004 }),
    )
    const c = counted(true)
    const error = await turn(undefined, c.send).catch((e: unknown) => e)
    expect(seen).toHaveLength(1)
    expect(error).toBeInstanceOf(BilledCutError)
    expect(refusalLine(error)).toBe(RESTARTED)
    expect(c.restarts()).toBe(1)
  })

  it('under --budget it is never asked again', async () => {
    const seen = answers(restarting, () =>
      gatewayStream({ input_tokens: 12, output_tokens: 3, cost: 0.00004 }),
    )
    const c = counted(false)
    const error = await turn(1, c.send).catch((e: unknown) => e)
    expect(seen).toHaveLength(1)
    expect(refusalLine(error)).toBe(RESTARTED)
    expect(c.restarts()).toBe(0)
  })

  it('after the call wrote text, the run ends with the same line', async () => {
    const delta = `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hel' })}\n\n`
    const seen = answers(() => restarting(delta))
    const error = await turn(undefined, counted(true).send).catch((e: unknown) => e)
    expect(seen).toHaveLength(1)
    expect(refusalLine(error)).toBe(RESTARTED)
  })

  it('an error frame ends the run with its own line, billed, never asked again', async () => {
    /** What reading the stream of one error frame throws. */
    const sendOne = async (frame: unknown, token = 'tok') => {
      stubFetch(
        () =>
          new Response(`data: ${JSON.stringify(frame)}\n\n`, {
            headers: { 'content-type': 'text/event-stream' },
          }),
      )
      const response = await polytropeSend({ server: S, token, retryRestart: true })(
        new Request('https://provider.local/responses', { method: 'POST', body: '{}' }),
      )
      const error = await response.text().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(BilledCutError)
      return (error as Error).message
    }
    for (const [frame, said] of [
      [
        { type: 'error', code: 'server_error', message: 'Something\x1b[2K broke.\nmore' },
        'Something\\x1b[2K broke.',
      ],
      [{ type: 'error', code: 503, message: 'Busy.' }, 'Busy.'],
      [{ type: 'error' }, 'The model request failed.'],
      [
        {
          type: 'response.failed',
          response: { error: { code: 'server_error', message: 'Upstream died.' } },
        },
        'Upstream died.',
      ],
      [
        { type: 'response.failed', response: { error: { code: 502, message: 'x'.repeat(500) } } },
        `${'x'.repeat(199)}…`,
      ],
      [{ type: 'error', code: 429, message: 'Too many.' }, 'Too many.'],
      [
        { type: 'response.failed', response: { error: { code: 413, message: 'Too big.' } } },
        'Too big.',
      ],
    ] as const)
      expect(await sendOne(frame)).toBe(`${said} ${FAILED}`)
    // The device token never shows, not even the half of it before the cut.
    const token = 'tok-SECRET-device-token'
    expect(
      await sendOne(
        { type: 'error', code: 'server_error', message: `${'x'.repeat(190)}${token} tail` },
        token,
      ),
    ).toBe(`${'x'.repeat(190)}**** tail ${FAILED}`)
  })
})

describe('a call stopped by a timer', () => {
  const SILENCE = 'The model API sent no data in time'
  /** The gateway's answer to a call stopped with `reason`, after its headers came or before. */
  const stopped = async (reason: DOMException, headers: boolean) => {
    vi.stubGlobal('fetch', async (input: Request) =>
      headers
        ? new Response(new ReadableStream<Uint8Array>({}), {
            headers: { 'content-type': 'text/event-stream' },
          })
        : new Promise<Response>((_, reject) =>
            input.signal.addEventListener('abort', () => reject(input.signal.reason)),
          ),
    )
    const stop = new AbortController()
    const request = new Request('https://provider.local/responses', {
      method: 'POST',
      body: '{}',
      signal: stop.signal,
    })
    const sent = polytropeSend({ server: S, token: 'tok' })(request)
    if (headers) {
      const response = await sent
      stop.abort(reason)
      return response.text().catch((e: unknown) => e)
    }
    setTimeout(() => stop.abort(reason), 10)
    return sent.catch((e: unknown) => e)
  }
  it('the silence timer after the answer began: sent nothing in time, billed at what the provider charged', async () => {
    const error = await stopped(new DOMException(SILENCE, 'TimeoutError'), true)
    expect(error).toBeInstanceOf(BilledCutError)
    expect(refusalLine(error)).toBe(
      'The model sent nothing in time, so the call was stopped. Polytrope bills it at what the provider charged (its Usage page shows an upper bound until that is known, usually within minutes), which this command cannot count.',
    )
  })
  it("the whole request's cap while the model streams: ran past its limit, billed", async () => {
    const reason = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const error = await stopped(reason, true)
    expect(error).toBeInstanceOf(BilledCutError)
    expect(refusalLine(error)).toBe(
      'The call ran past its 6-minute limit and was stopped. Polytrope bills it at what the provider charged (its Usage page shows an upper bound until that is known, usually within minutes), which this command cannot count.',
    )
  })
  it('either timer before Polytrope answered: not said to be billed', async () => {
    for (const message of [SILENCE, 'The operation was aborted due to timeout']) {
      const reason = new DOMException(message, 'TimeoutError')
      expect(await stopped(reason, false)).toBe(reason)
      expect(refusalLine(reason)).toBe('Polytrope did not answer in time, so the call was stopped.')
    }
  })
  it('a 5xx answer the loop asks again does not make a later timer read as billed', async () => {
    // postResponse sends each try as a new Request on one shared signal.
    let n = 0
    vi.stubGlobal('fetch', async (input: Request) =>
      n++ === 0
        ? new Response('{"error":{"message":"Bad gateway"}}', { status: 502 })
        : new Promise<Response>((_, reject) =>
            input.signal.addEventListener('abort', () => reject(input.signal.reason)),
          ),
    )
    const stop = new AbortController()
    const send = polytropeSend({ server: S, token: 'tok' })
    const loop = () =>
      new Request('https://provider.local/responses', {
        method: 'POST',
        body: '{}',
        signal: stop.signal,
      })
    expect((await send(loop())).status).toBe(502)
    const retry = send(loop()).catch((e: unknown) => e)
    const reason = new DOMException(SILENCE, 'TimeoutError')
    setTimeout(() => stop.abort(reason), 10)
    expect(await retry).toBe(reason)
    expect(refusalLine(reason)).toBe('Polytrope did not answer in time, so the call was stopped.')
  })
})

describe('a call that wrote no text before it ended', () => {
  const reasoning =
    `data: ${JSON.stringify({ type: 'response.output_item.added', item: { type: 'reasoning', id: 'rs_1' } })}\n\n` +
    `data: ${JSON.stringify({ type: 'response.reasoning_text.delta', delta: 'Hmm' })}\n\n`
  const failed = `data: ${JSON.stringify({ type: 'response.failed', response: { error: { code: 'server_error', message: 'Upstream died.' } } })}\n\n`
  for (const [what, body, line] of [
    ['keep-alive only, then cut', ': keep-alive\n\n', CUT_OFF],
    ['reasoning only, then cut', `: keep-alive\n\n${reasoning}`, CUT_OFF],
    [
      'keep-alive only, then response.failed',
      `: keep-alive\n\n${failed}`,
      `Upstream died. ${FAILED}`,
    ],
    ['reasoning only, then response.failed', `${reasoning}${failed}`, `Upstream died. ${FAILED}`],
  ] as const)
    it(`${what}: is never asked again`, async () => {
      const seen = stubFetch(
        () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
      )
      const error = await turn().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(BilledCutError)
      expect(refusalLine(error)).toBe(line)
      expect(seen).toHaveLength(1)
    })
})

describe('polytropeSend', () => {
  it('posts the loop body to the gateway with the device token and no attribution', async () => {
    const seen = stubFetch(() => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.1 }))
    const body = JSON.stringify({ model: 'anthropic/claude-haiku-5-5', input: [] })
    const loop = new Request('https://provider.local/responses', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ',
        'content-type': 'application/json',
        'http-referer': 'https://polytrope.ai',
        'x-openrouter-title': 'Polytrope',
      },
      body,
    })
    const response = await polytropeSend({ server: S, token: 'tok' })(loop)
    expect(response.status).toBe(200)
    expect(seen).toHaveLength(1)
    const sent = seen[0]?.request as Request
    expect(sent.url).toBe('http://127.0.0.1:1/v1/gateway/responses')
    expect(sent.method).toBe('POST')
    expect(sent.headers.get('authorization')).toBe('Bearer tok')
    expect(sent.headers.get('content-type')).toBe('application/json')
    expect(sent.headers.get('accept')).toBe('text/event-stream')
    expect(sent.headers.get('http-referer')).toBeNull()
    expect(sent.headers.get('x-openrouter-title')).toBeNull()
    expect(seen[0]?.body).toBe(body)
    expect(sent.redirect).toBe('error')
  })

  const cutOff = (tail: string) => {
    const delta = JSON.stringify({ type: 'response.output_text.delta', delta: 'Hel' })
    return new Response(`: keep-alive\n\ndata: ${delta}\n\n${tail}`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  }

  it('a stream that ends without its completion ends the run with one line, never asked again', async () => {
    for (const tail of ['', 'data: [DONE]\n\n', 'data: {"type":"response.output_text.del']) {
      const seen = stubFetch(() => cutOff(tail))
      await expect(turn()).rejects.toThrow(CUT_OFF)
      expect(seen).toHaveLength(1)
    }
  })

  /** A gateway answer that calls `read` once, its context measured at `inputTokens`. */
  const readCall = (inputTokens: number) => {
    const response = {
      id: 'gen-r',
      status: 'completed',
      output: [
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'read',
          arguments: JSON.stringify({ path: 'x.txt' }),
          status: 'completed',
        },
      ],
      usage: { input_tokens: inputTokens, output_tokens: 3, cost: 0.01 },
    }
    return new Response(
      `data: ${JSON.stringify({ type: 'response.completed', response })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    )
  }

  /** Turns on one session, each with a fresh polytropeSend; `compact` makes it a /compact. */
  const onOneSession = async () => {
    const session = await openSession({ home, cwd: work })
    return (compact?: string) =>
      runTurn({
        prompt: 'hi',
        model: 'anthropic/claude-haiku-5-5',
        send: polytropeSend({ server: S, token: 'tok' }),
        session,
        home,
        cwd: work,
        compact,
        signal: new AbortController().signal,
      })
  }

  it("a compaction's summary call cut off mid-stream ends the run with its line, never asked again", async () => {
    const at = await onOneSession()
    stubFetch(() => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.01 }))
    await at()
    await at()
    // The call measures 200k tokens, past where compaction starts; its summary is cut off.
    const answers = [
      () => readCall(200_000),
      () => cutOff(''),
      () => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.01 }),
    ]
    const seen = stubFetch(() => (answers.shift() as () => Response)())
    const error = await at().catch((e: unknown) => e)
    expect(refusalLine(error)).toBe(CUT_OFF)
    expect(seen).toHaveLength(2)
  })

  it("compacts at 60% of the window the gateway's list gives the model", async () => {
    const session = await openSession({ home, cwd: work })
    const at = (contextLength?: number) =>
      runTurn({
        prompt: 'hi',
        model: 'openai/gpt-4o',
        send: polytropeSend({ server: S, token: 'tok' }),
        session,
        home,
        cwd: work,
        contextLength,
        signal: new AbortController().signal,
      })
    stubFetch(() => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.01 }))
    await at()
    await at()
    // 80k tokens: under the 160k a model with no known window waits for, over 60% of 128k.
    const reply = () => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.01 })
    let answers = [() => readCall(80_000), reply]
    let seen = stubFetch(() => (answers.shift() as () => Response)())
    await at()
    expect(seen).toHaveLength(2)
    answers = [() => readCall(80_000), reply, reply]
    seen = stubFetch(() => (answers.shift() as () => Response)())
    await at(128_000)
    expect(seen).toHaveLength(3)
    expect(seen[1]?.body).toContain('summar')
  })

  it('/compact whose summary call is cut off ends with its line, not as a failed compaction', async () => {
    const at = await onOneSession()
    stubFetch(() => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.01 }))
    await at()
    await at()
    const seen = stubFetch(() => cutOff(''))
    const error = await at('').catch((e: unknown) => e)
    expect(refusalLine(error)).toBe(CUT_OFF)
    expect(seen).toHaveLength(1)
  })

  it('a stream that drops mid-answer ends the same way', async () => {
    const seen = stubFetch(() => {
      let n = 0
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (n++ === 0)
            c.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hel' })}\n\n`,
              ),
            )
          else c.error(new TypeError('terminated'))
        },
      })
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    })
    await expect(turn()).rejects.toThrow(CUT_OFF)
    expect(seen).toHaveLength(1)
  })

  /** A gateway answer of `text`, sent as the given pieces, a little apart. */
  const chunked = (text: string, sizes: number | number[]) => {
    const bytes = new TextEncoder().encode(text)
    const cuts: number[] = []
    if (typeof sizes === 'number') for (let i = sizes; i < bytes.length; i += sizes) cuts.push(i)
    else cuts.push(...sizes)
    const pieces = [0, ...cuts, bytes.length].slice(1).map((end, i, all) => {
      const start = i === 0 ? 0 : (all[i - 1] as number)
      return bytes.slice(start, end)
    })
    let n = 0
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(c) {
          await new Promise((r) => setTimeout(r, 1))
          const next = pieces[n++]
          if (next) c.enqueue(next)
          else c.close()
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  }
  const long = async () => {
    const big = (
      await gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.01 }).text()
    ).replace(/Hello\./g, `Hello.${' '.repeat(40_000)}`)
    return big
  }

  it('reads on until a whole line arrives: a long frame across many chunks does not stall', async () => {
    const text = await long()
    const completed = text.indexOf('data: {"type":"response.completed"')
    for (const sizes of [[completed + 10, completed + 20_000], 100, 4096]) {
      const seen = stubFetch(() => chunked(text, sizes))
      const result = await turn()
      expect(result.text.startsWith('Hello.')).toBe(true)
      expect(result.costUsd).toBe(0.01)
      expect(seen).toHaveLength(1)
    }
  }, 20_000)

  it('judges a last whole frame that has no newline, rather than calling it cut off', async () => {
    const text = (await gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.02 }).text())
      .replace(/\n*data: \[DONE\]\n*$/, '')
      .replace(/\n+$/, '')
    stubFetch(() => chunked(text, 50))
    const result = await turn()
    expect(result.text).toBe('Hello.')
    expect(result.costUsd).toBe(0.02)
  })

  it('ends when the run is stopped (^C), even while the gateway sends nothing', async () => {
    stubFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.de'))
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 50)
    const result = await runTurn({
      prompt: 'hi',
      model: 'anthropic/claude-haiku-5-5',
      send: polytropeSend({ server: S, token: 'tok' }),
      session: await openSession({ home, cwd: work }),
      home,
      cwd: work,
      signal: stop.signal,
    })
    expect(result.status).toBe('cancelled')
  })

  it('passes a whole stream through byte for byte, with nothing added', async () => {
    const whole = gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.1 })
    const text = await whole.clone().text()
    stubFetch(() => whole)
    const response = await polytropeSend({ server: S, token: 'tok' })(
      new Request('https://provider.local/responses', { method: 'POST', body: '{}' }),
    )
    expect(await response.text()).toBe(text)
  })

  it('does not wait out a 429: it answers it as it came', async () => {
    const seen = stubFetch(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'too_many_streams',
              message:
                'Four model calls are already running for this account. Wait for one to finish.',
            },
          }),
          { status: 429, headers: { 'retry-after': '1' } },
        ),
    )
    const response = await polytropeSend({ server: S, token: 'tok' })(
      new Request('https://provider.local/responses', { method: 'POST', body: '{}' }),
    )
    expect(response.status).toBe(429)
    expect(seen).toHaveLength(1)
  })

  it('through runTurn, the cost of a completed call is the one the gateway reports', async () => {
    stubFetch(() => gatewayStream({ input_tokens: 12, output_tokens: 3, cost: 0.00004 }))
    const result = await turn()
    expect(result.text).toBe('Hello.')
    expect(result.costUsd).toBe(0.00004)
    expect(result.usage.inputTokens).toBe(12)
  })

  it('sends its length, never a chunked body, as a real server hears it', async () => {
    const heard: { length?: string; chunked?: string; bytes: number }[] = []
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        heard.push({
          length: request.headers['content-length'],
          chunked: request.headers['transfer-encoding'],
          bytes: Buffer.concat(chunks).length,
        })
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [] } })}\n\n`,
        )
      })
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    try {
      const body = JSON.stringify({ model: 'a/b', input: 'Привет, naïve café — 你好 🚀' })
      const loop = new Request('https://provider.local/responses', { method: 'POST', body })
      const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const response = await polytropeSend({ server: at, token: 'tok' })(loop)
      await response.text()
      expect(heard).toEqual([
        {
          length: String(Buffer.byteLength(body)),
          chunked: undefined,
          bytes: Buffer.byteLength(body),
        },
      ])
      expect(Buffer.byteLength(body)).toBeGreaterThan(body.length)
    } finally {
      server.close()
    }
  })

  it('a 411 length_required refusal ends the turn with its message as one plain line', async () => {
    const message = 'Send the request with its length.'
    stubFetch(
      () =>
        new Response(JSON.stringify({ error: { code: 'length_required', message } }), {
          status: 411,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const error = await turn().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ResponsesError)
    expect(refusalLine(error)).toBe(message)
  })

  describe("a body over the gateway's 10 MiB", () => {
    const LIMIT = 10 * 1024 * 1024
    const picture = (n: number) => ({
      type: 'input_image',
      detail: 'auto',
      image_url: `data:image/png;base64,${String(n).repeat(3_900_000)}`,
    })
    const loop = (body: unknown) =>
      new Request('https://provider.local/responses', {
        method: 'POST',
        body: JSON.stringify(body),
      })

    it("leaves out the oldest pictures until it fits, never this turn's, and says so once", async () => {
      const seen = stubFetch(() => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.1 }))
      const shrunk: unknown[] = []
      const send = polytropeSend({ server: S, token: 'tok', onShrunk: (n) => shrunk.push(n) })
      const body = {
        model: 'a/b',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'look' }, picture(1)],
          },
          { type: 'function_call_output', call_id: 'c1', output: [picture(2)] },
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'and this' }, picture(3)],
          },
        ],
      }
      expect(JSON.stringify(body).length).toBeGreaterThan(LIMIT)
      expect((await send(loop(body))).status).toBe(200)
      await send(loop(body))
      const sent = seen[0]?.body as string
      expect(Buffer.byteLength(sent)).toBeLessThanOrEqual(LIMIT)
      const input = (JSON.parse(sent) as typeof body).input
      expect(input[0]?.content).toEqual([
        { type: 'input_text', text: 'look' },
        { type: 'input_text', text: IMAGE_STUB },
      ])
      expect(input[1]?.output).toEqual([picture(2)])
      expect(input[2]?.content).toEqual([{ type: 'input_text', text: 'and this' }, picture(3)])
      // Told once for the turn, though both of its calls were cut.
      expect(shrunk).toEqual([{ older: 1, read: 0, newest: 0 }])
    })

    const sized = (n: number, chars: number) => ({
      type: 'input_image',
      detail: 'auto',
      image_url: `data:image/png;base64,${String(n).repeat(chars)}`,
    })

    it("this turn's tool pictures go before the person's own, as pictures the agent can read again", async () => {
      const seen = stubFetch(() => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.1 }))
      const shrunk: Shrunk[] = []
      const send = polytropeSend({ server: S, token: 'tok', onShrunk: (n) => shrunk.push(n) })
      const body = {
        model: 'a/b',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'make it look like this' }, sized(1, 5_300_000)],
          },
          { type: 'function_call_output', call_id: 'c1', output: [sized(2, 4_600_000)] },
          { type: 'function_call_output', call_id: 'c2', output: [sized(3, 4_600_000)] },
        ],
      }
      expect((await send(loop(body))).status).toBe(200)
      const input = (JSON.parse(seen[0]?.body as string) as typeof body).input
      expect(input[0]?.content).toEqual([
        { type: 'input_text', text: 'make it look like this' },
        sized(1, 5_300_000),
      ])
      expect(input[1]?.output).toEqual([{ type: 'input_text', text: IMAGE_STUB }])
      expect(input[2]?.output).toEqual([sized(3, 4_600_000)])
      expect(shrunk).toEqual([{ older: 0, read: 1, newest: 0 }])
      expect(shrunkLine(shrunk[0] as Shrunk)).toBe(
        "1 picture the agent read in this turn was left out to fit Polytrope's 10 MiB limit; the agent can read it again.",
      )
    })

    it("the person's own picture is this turn's, past a harness note or a steer after it", async () => {
      const person = {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'make it look like this' }, sized(1, 5_300_000)],
      }
      const read = (id: string, n: number) => ({
        type: 'function_call_output',
        call_id: id,
        output: [sized(n, 4_600_000)],
      })
      // A plan-mode note goes with the first request; a steer comes only in a later one.
      for (const [after, firstInput] of [
        [
          { role: 'user', content: `${HARNESS_NOTE_PREFIX} Plan mode: read only.` },
          (a: unknown) => [person, a],
        ],
        [{ role: 'user', content: 'and use blue' }, () => [person]],
      ] as const) {
        const seen = stubFetch(() =>
          gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.1 }),
        )
        const shrunk: Shrunk[] = []
        const send = polytropeSend({ server: S, token: 'tok', onShrunk: (n) => shrunk.push(n) })
        // The turn's first call names the person's message; the steer comes in a later one.
        await send(loop({ model: 'a/b', input: firstInput(after) }))
        await send(loop({ model: 'a/b', input: [person, after, read('c1', 2), read('c2', 3)] }))
        const input = (JSON.parse(seen[1]?.body as string) as { input: (typeof person)[] }).input
        expect(input[0]?.content).toEqual(person.content)
        expect(shrunk).toEqual([{ older: 0, read: 1, newest: 0 }])
      }
    })

    it('says so again when a later call of the turn loses a worse kind of picture', async () => {
      stubFetch(() => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.1 }))
      const shrunk: Shrunk[] = []
      const send = polytropeSend({ server: S, token: 'tok', onShrunk: (n) => shrunk.push(n) })
      const older = {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'first' }, sized(1, 6_000_000)],
      }
      const pasted = (chars: number) => ({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'now' }, sized(2, chars), sized(3, chars)],
      })
      await send(loop({ model: 'a/b', input: [older, pasted(3_000_000)] }))
      await send(loop({ model: 'a/b', input: [older, pasted(3_000_000)] }))
      await send(loop({ model: 'a/b', input: [older, pasted(6_000_000)] }))
      expect(shrunk).toEqual([
        { older: 1, read: 0, newest: 0 },
        { older: 1, read: 0, newest: 1 },
      ])
    })

    it('two pictures just pasted, over the limit together: one is left out, and that is what is said', async () => {
      const big = (n: number) => ({
        type: 'input_image',
        detail: 'auto',
        image_url: `data:image/png;base64,${String(n).repeat(7_000_000)}`,
      })
      const seen = stubFetch(() => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.1 }))
      const shrunk: Shrunk[] = []
      const send = polytropeSend({ server: S, token: 'tok', onShrunk: (n) => shrunk.push(n) })
      const body = {
        model: 'a/b',
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'compare these two' }, big(1), big(2)],
          },
        ],
      }
      expect((await send(loop(body))).status).toBe(200)
      const input = (JSON.parse(seen[0]?.body as string) as typeof body).input
      expect(input[0]?.content).toEqual([
        { type: 'input_text', text: 'compare these two' },
        { type: 'input_text', text: NEW_PICTURE_STUB },
        big(2),
      ])
      expect(NEW_PICTURE_STUB).not.toMatch(/earlier|look again/i)
      expect(shrunk).toEqual([{ older: 0, read: 0, newest: 1 }])
      expect(shrunkLine(shrunk[0] as Shrunk)).toBe(
        "1 picture sent in this turn was left out: with the rest it is over Polytrope's 10 MiB request limit. Send fewer or smaller pictures.",
      )
    })

    it('one that is over even without its pictures is never sent, and ends the run with one line', async () => {
      const seen = stubFetch(() => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.1 }))
      const send = polytropeSend({ server: S, token: 'tok' })
      const body = {
        model: 'a/b',
        input: [{ type: 'message', role: 'user', content: 'x'.repeat(LIMIT) }],
      }
      const response = await send(loop(body))
      expect(seen).toHaveLength(0)
      expect(response.status).toBe(413)
      const error = new ResponsesError('x', 413, await response.text())
      expect(refusalLine(error)).toBe(
        "This conversation is over Polytrope's 10 MiB request limit even without its pictures. /rewind or a new session makes room.",
      )
    })
  })

  const gatewayError = (status: number, error: Record<string, unknown>) => () =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  const UNBILLED = gatewayError(502, {
    code: 'upstream_failed',
    message: 'The model provider did not answer. Try again.',
  })
  const BILLED = gatewayError(502, {
    code: 'upstream_failed_billed',
    message: 'The model provider stopped before its answer reached you. What it wrote is billed.',
    callId: 'u1',
  })

  it('a 502 upstream_failed, never billed, is asked again once, never under --budget', async () => {
    // Without --budget (retryRestart), asked again once: the second answer ends the turn.
    const free = () => polytropeSend({ server: S, token: 'tok', retryRestart: true })
    let seen = stubFetch(UNBILLED)
    let error = await turn(undefined, free()).catch((e: unknown) => e)
    expect(seen).toHaveLength(2)
    expect(refusalLine(error)).toBe('The model provider did not answer. Try again.')
    // Once is enough when the provider answers.
    const answers = [
      UNBILLED,
      () => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.01 }),
    ]
    seen = stubFetch(() => (answers.shift() as () => Response)())
    expect((await turn(undefined, free())).text).toBe('Hello.')
    expect(seen).toHaveLength(2)
    // Under --budget: never asked again.
    seen = stubFetch(UNBILLED)
    error = await turn(1, polytropeSend({ server: S, token: 'tok' })).catch((e: unknown) => e)
    expect(seen).toHaveLength(1)
    expect(refusalLine(error)).toBe('The model provider did not answer. Try again.')
  })

  it('a 502 upstream_failed_billed is never asked again and ends as a billed call', async () => {
    const seen = stubFetch(BILLED)
    const error = await turn().catch((e: unknown) => e)
    expect(seen).toHaveLength(1)
    expect(error).toBeInstanceOf(BilledCutError)
    expect(refusalLine(error)).toBe(
      'The model provider stopped before its answer reached you; Polytrope bills what it wrote, which this command cannot count.',
    )
  })

  it('a 503 restarting answer, never billed, is asked again as the loop does', async () => {
    const answers = [
      gatewayError(503, {
        code: 'restarting',
        message: 'Polytrope is restarting. Try again in a moment.',
      }),
      () => gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.01 }),
    ]
    const seen = stubFetch(() => (answers.shift() as () => Response)())
    expect((await turn(1, polytropeSend({ server: S, token: 'tok' }))).text).toBe('Hello.')
    expect(seen).toHaveLength(2)
  })

  it("tells onFunding who pays each call, from the gateway's X-Polytrope-Funding", async () => {
    const told: string[] = []
    stubFetch(() => {
      const r = gatewayStream({ input_tokens: 1, output_tokens: 1, cost: 0.01 })
      r.headers.set('x-polytrope-funding', told.length === 0 ? 'plan' : 'nonsense')
      return r
    })
    const send = polytropeSend({ server: S, token: 'tok', onFunding: (f) => told.push(f) })
    await turn(undefined, send)
    await turn(undefined, send)
    // An unknown value is not passed on.
    expect(told).toEqual(['plan'])
  })

  it('with --budget, a completed call without a cost ends the run', async () => {
    stubFetch(() => gatewayStream({ input_tokens: 12, output_tokens: 3 }))
    await expect(turn(1)).rejects.toThrow(/reported no cost/)
  })
})

describe('refusalLine', () => {
  const cases: [ResponsesError, string][] = [
    [
      err(402, 'balance_empty', 'Your balance is $0. Top up in Polytrope to keep going.'),
      'Your balance is $0. Top up in Polytrope to keep going.',
    ],
    [
      err(401, 'unauthenticated', 'Sign in to continue.'),
      'Sign in to continue. Run stellarator login.',
    ],
    [
      err(403, 'model_not_allowed', 'That model is not available on Polytrope.'),
      'That model is not available on Polytrope.',
    ],
    [
      err(403, 'free_model', 'Free models are not available in the terminal. Pick a paid model.'),
      'Free models are not available in the terminal. Pick a paid model.',
    ],
    [
      err(
        409,
        'own_key',
        'Your own provider key answers this model on Polytrope. Add that key to Stellarator directly.',
      ),
      'Your own provider key answers this model on Polytrope. Add that key to Stellarator directly.',
    ],
    [err(413, 'payload_too_large', 'This request is too large.'), 'This request is too large.'],
    [
      err(
        429,
        'too_many_streams',
        'Four model calls are already running for this account. Wait for one to finish.',
      ),
      'Four model calls are already running for this account. Wait for one to finish.',
    ],
  ]
  it.each(cases)('shows the gateway message on one line (%#)', (error, line) => {
    expect(refusalLine(error)).toBe(line)
  })

  it('shows a spent plan as the server words it, its refill time included', () => {
    const at = '2026-11-20T18:00:00.000Z'
    const window =
      "Your plan's window refills at 18:00. Switch to a free model, or continue on your credits."
    const week =
      "Your plan's week is used up. It starts again Monday at 09:00. Switch to a free model, or continue on your credits."
    expect(refusalLine(err(429, 'plan_window_spent', window, { windowEndsAt: at }))).toBe(window)
    expect(refusalLine(err(429, 'plan_week_spent', week, { weekEndsAt: at }))).toBe(week)
  })

  it('keeps only the first line of a message', () => {
    expect(refusalLine(err(400, 'model_refused', 'Too long.\nDetails here.'))).toBe('Too long.')
  })

  it('is undefined for anything that is not a gateway refusal', () => {
    expect(refusalLine(new Error('boom'))).toBeUndefined()
    expect(refusalLine(new ResponsesError('Stream ended without completion event'))).toBeUndefined()
    expect(refusalLine(new ResponsesError('x', 502, 'Bad gateway'))).toBeUndefined()
    expect(refusalLine(new ResponsesError('x', 400, '{"error":{"code":1}}'))).toBeUndefined()
  })
})

describe('accountModels', () => {
  const model = (id: string, prompt: number | null, completion: number | null) => ({
    id,
    name: id,
    provider: 'x',
    contextLength: 1000,
    inputModalities: ['text'],
    outputModalities: ['text'],
    pricing: { promptPerMillion: prompt, completionPerMillion: completion },
  })

  const ok = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
  const refused = (status: number, code: string, message: string) =>
    new Response(JSON.stringify({ error: { code, message } }), {
      status,
      headers: { 'content-type': 'application/json' },
    })

  it("reads the gateway's own list for the account with the device token, as it is", async () => {
    const exact = [model('maker/model', 0.8, 4), model('a/b', 1, 2)]
    const seen = stubFetch(() => ok({ models: exact }))
    expect(await accountModels(S, 'tok')).toEqual(exact)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.request.url).toBe('http://127.0.0.1:1/v1/gateway/models')
    expect(seen[0]?.request.headers.get('authorization')).toBe('Bearer tok')
  })

  it('a refusal is thrown as it came', async () => {
    const seen = stubFetch(() =>
      refused(
        409,
        'feature_off',
        'The terminal gateway is switched off for now. Stellarator still works with your own provider key.',
      ),
    )
    await expect(accountModels(S, 'tok')).rejects.toMatchObject({
      status: 409,
      code: 'feature_off',
    })
    expect(seen).toHaveLength(1)
  })
})

describe('onSignedOut', () => {
  const answer = (status: number, code: string) =>
    new Response(JSON.stringify({ error: { code, message: 'No.' } }), {
      status,
      headers: { 'content-type': 'application/json' },
    })

  it("is told of the gateway's own 401 before the answer goes on whole, and of no other refusal", async () => {
    const answers = [
      answer(401, 'unauthenticated'),
      answer(401, 'device_revoked'),
      answer(402, 'unauthenticated'),
      answer(402, 'balance_empty'),
    ]
    stubFetch(() => answers.shift() as Response)
    let told = 0
    const send = polytropeSend({
      server: S,
      token: 'tok',
      onSignedOut: async () => {
        told += 1
      },
    })
    const ask = () => send(new Request('http://loop.local', { method: 'POST', body: '{}' }))
    const first = await ask()
    expect(told).toBe(1)
    expect(first.status).toBe(401)
    expect(await first.json()).toEqual({ error: { code: 'unauthenticated', message: 'No.' } })
    for (let i = 0; i < 3; i++) await ask()
    expect(told).toBe(1)
  })
})

describe("a connection Bun's fetch refuses", () => {
  /** Bun's shape, which the loop tries again (test/engine/connection-retry.test.ts). */
  const bunError = (code: string) =>
    Object.assign(
      new TypeError(`${code}: Unable to connect. Is the computer able to access the url?`),
      {
        code,
      },
    )

  it('a turn goes on once Polytrope is back after a restart', async () => {
    let calls = 0
    vi.stubGlobal('fetch', async () => {
      if (calls++ === 0) throw bunError('ECONNREFUSED')
      return gatewayStream({ input_tokens: 12, output_tokens: 3, cost: 0.00004 })
    })
    const result = await turn()
    expect(result).toMatchObject({ status: 'done', text: 'Hello.' })
    expect(calls).toBe(2)
  }, 10_000)
})

// Node's Request follows the signal it was made with only while the Request itself is alive (undici holds that
// link weakly). The loop keeps the Request it made (postResponse); the one this provider makes for the gateway
// was kept by nobody, so once it was collected an interrupt never reached a call still waiting for its answer.
it('an abort reaches a gateway call in flight after its Request was collected (a real connection)', async () => {
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc') as () => void
  // The gateway takes the call and never answers.
  const server = createServer(() => {})
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  try {
    const stop = new AbortController()
    const first = new Request('https://provider.local/responses', {
      method: 'POST',
      body: '{}',
      signal: stop.signal,
    })
    const port = (server.address() as AddressInfo).port
    const answer = polytropeSend({ server: `http://127.0.0.1:${port}`, token: 'tok' })(first).then(
      () => 'the call was answered',
      (error: Error) => error.message,
    )
    for (let i = 0; i < 5; i++) {
      await new Promise((done) => setTimeout(done, 20))
      gc()
    }
    stop.abort(new Error('stopped by the person'))
    const late = new Promise<string>((done) =>
      setTimeout(() => done('the abort never reached the call'), 1500),
    )
    expect(await Promise.race([answer, late])).toBe('stopped by the person')
    expect(first.method).toBe('POST')
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

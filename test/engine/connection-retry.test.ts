import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, test } from 'vitest'
import { postResponse } from '../../src/engine/index.js'
import { anthropicSend } from '../../src/providers/anthropic.js'
import { openaiChatSend } from '../../src/providers/openai-chat.js'
import type { Send } from '../../src/providers/shared.js'
import { messageStream } from '../fake-anthropic.js'

// What fetch throws when a connection fails, as measured against 127.0.0.1 and an unresolvable
// host (Bun 1.4.4, Node 22.23.5). Bun throws a TypeError whose message starts with the code:
//   refused:  TypeError { code: 'ECONNREFUSED', errno: 0, path,
//             message: 'ECONNREFUSED: Unable to connect. Is the computer able to access the url?' }
//   reset, or closed with no answer: TypeError { code: 'ECONNRESET', errno: 0, path,
//             message: 'ECONNRESET: The socket connection was closed unexpectedly. ...' }
//   DNS:      TypeError { code: 'ENOTFOUND', errno: 4, syscall: 'getaddrinfo', hostname, path,
//             message: 'getaddrinfo ENOTFOUND no-such-host.invalid' }
// Node's undici says `fetch failed` for each, the code on its cause (ECONNREFUSED, ECONNRESET,
// ENOTFOUND, UND_ERR_SOCKET). A timeout the caller set, and an abort, are a DOMException
// (`TimeoutError`, `AbortError`) in both, and the signal is aborted.

const bunError = (code: string, message = `${code}: Unable to connect.`) =>
  Object.assign(new TypeError(message), { code, errno: 0, path: 'http://127.0.0.1:9/' })

const nodeError = (code: string) =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code}`), { code }) })

const completed = () =>
  Response.json({ id: 'r', status: 'completed', output: [], usage: null }, { status: 200 })

/** Posts once with a send that throws `failure` on its first try; how many tries it took. */
async function tries(failure: unknown, signal = new AbortController().signal) {
  let calls = 0
  const send: Send = async () => {
    if (calls++ === 0) throw failure
    return completed()
  }
  await postResponse({
    baseUrl: 'http://loop.test',
    apiKey: 'k',
    body: {},
    send,
    signal,
    timeoutMs: 5_000,
    onEvent: async () => {},
    sleep: async () => {},
  })
  return calls
}

describe('a connection that failed is tried again', () => {
  test.each([
    ['refused', bunError('ECONNREFUSED')],
    ['reset', bunError('ECONNRESET', 'ECONNRESET: The socket connection was closed unexpectedly.')],
    ['DNS', bunError('ENOTFOUND', 'getaddrinfo ENOTFOUND no-such-host.invalid')],
    ['refused, as older Bun names it', bunError('ConnectionRefused')],
    ['closed, as older Bun names it', bunError('ConnectionClosed')],
    ['timed out at connect', bunError('ETIMEDOUT')],
  ])("in Bun's shape: %s", async (_name, error) => {
    expect(await tries(error)).toBe(2)
  })

  test.each(['ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_SOCKET'])(
    "in Node's shape: fetch failed (%s)",
    async (code) => {
      expect(await tries(nodeError(code))).toBe(2)
    },
  )
})

describe('anything else is not', () => {
  test('a TypeError that names no connection code', async () => {
    await expect(tries(new TypeError('bad header'))).rejects.toThrow('bad header')
    await expect(
      tries(Object.assign(new TypeError('no'), { code: 'ERR_INVALID_ARG_TYPE' })),
    ).rejects.toThrow('no')
  })

  test('a connection code on something other than a TypeError', async () => {
    // The SDK's rule, kept: only ECONNRESET counts on an error of any kind.
    const error = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
    await expect(tries(error)).rejects.toBe(error)
  })

  test('a refused connection once the caller stopped the request', async () => {
    const stopped = new AbortController()
    stopped.abort()
    await expect(tries(bunError('ECONNREFUSED'), stopped.signal)).rejects.toThrow()
  })

  test("the caller's own timeout and an abort", async () => {
    const timeout = new DOMException('The operation timed out.', 'TimeoutError')
    await expect(tries(timeout)).rejects.toBe(timeout)
    const abort = new DOMException('The operation was aborted.', 'AbortError')
    await expect(tries(abort)).rejects.toBe(abort)
  })

  test('a 4xx answer', async () => {
    let calls = 0
    const send: Send = async () => {
      calls++
      return Response.json({ error: { message: 'Bad key.' } }, { status: 401 })
    }
    await expect(
      postResponse({
        baseUrl: 'http://loop.test',
        apiKey: 'k',
        body: {},
        send,
        signal: new AbortController().signal,
        timeoutMs: 5_000,
        onEvent: async () => {},
        sleep: async () => {},
      }),
    ).rejects.toThrow('401')
    expect(calls).toBe(1)
  })
})

describe("the providers pass Bun's refused connection on for the loop to try again", () => {
  /** A fetch refused once, then a chat answer that ends at once. */
  function refusedOnce(answer: () => Response) {
    let calls = 0
    const fetch = async () => {
      if (calls++ === 0) throw bunError('ECONNREFUSED')
      return answer()
    }
    return { fetch: fetch as unknown as typeof globalThis.fetch, calls: () => calls }
  }
  const sse = (frames: object[]) =>
    new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  const post = (send: Send) =>
    postResponse({
      baseUrl: 'http://loop.test',
      apiKey: 'k',
      body: { model: 'm', input: [{ role: 'user', content: 'Hi' }], stream: true },
      send,
      signal: new AbortController().signal,
      timeoutMs: 5_000,
      onEvent: async () => {},
      sleep: async () => {},
    })

  test('openai-chat', async () => {
    const chunk = {
      id: 'c',
      choices: [{ index: 0, delta: { content: 'Hi.' }, finish_reason: 'stop' }],
    }
    const net = refusedOnce(() => sse([chunk]))
    const send = openaiChatSend({ apiKey: 'k', baseUrl: 'http://127.0.0.1:9/v1', fetch: net.fetch })
    expect((await post(send)).status).toBe('completed')
    expect(net.calls()).toBe(2)
  })

  test('anthropic', async () => {
    const net = refusedOnce(
      () =>
        new Response(messageStream({ text: 'Hi.' }), {
          headers: { 'content-type': 'text/event-stream' },
        }),
    )
    const send = anthropicSend({ apiKey: 'k', baseUrl: 'http://127.0.0.1:9', fetch: net.fetch })
    expect((await post(send)).status).toBe('completed')
    expect(net.calls()).toBe(2)
  })
})

// Node's Request follows the signal it was made with only while the Request itself is alive (undici holds
// that link weakly); a provider keeps `request.signal` and lets the Request go. Bun keeps the link.
test('an abort reaches a provider that kept only the request’s signal, after the Request was collected', async () => {
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc') as () => void
  const abort = new AbortController()
  // The call in flight is held as a socket holds a real one; of the Request it keeps the signal alone.
  const inFlight: Promise<Response>[] = []
  const send: Send = (request) => {
    const { signal } = request
    const answer = new Promise<Response>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason)),
    )
    inFlight.push(answer)
    return answer
  }
  const asked = postResponse({
    baseUrl: 'http://loop.test',
    apiKey: 'k',
    body: {},
    send,
    signal: abort.signal,
    timeoutMs: 60_000,
    onEvent: async () => {},
  })
  for (let i = 0; i < 5; i++) {
    gc()
    await new Promise((done) => setTimeout(done, 10))
  }
  abort.abort(new Error('stopped by the person'))
  await expect(asked).rejects.toThrow('stopped by the person')
  expect(inFlight).toHaveLength(1)
}, 3000)

import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import {
  fromWire,
  postResponse,
  type ResponseEvent,
  toWire,
  type WireResponse,
} from '../../src/engine/index.js'
import { openaiChatSend, toChat } from '../../src/providers/openai-chat.js'

type Json = Record<string, unknown>

const MODEL = 'gpt-test'
const body = (fields: Json): Json => ({ model: MODEL, input: [], stream: true, ...fields })
/** What every request carries besides the row under test. */
const base = { model: MODEL, stream: true, stream_options: { include_usage: true }, messages: [] }
const hi = { role: 'user', content: 'Hi' }

describe('toChat', () => {
  test('a conversation with a tool round, as exact messages', () => {
    const parameters = { type: 'object', properties: { text: { type: 'string' } } }
    const call = (id: string, text: string) => ({
      type: 'function_call',
      id: `fc_${id}`,
      call_id: id,
      name: 'echo',
      arguments: JSON.stringify({ text }),
      status: 'completed',
    })
    const input = [
      hi,
      {
        type: 'reasoning',
        id: 'r',
        summary: [],
        content: [{ type: 'reasoning_text', text: 'Think.' }],
      },
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Calling.', annotations: [] }],
      },
      call('call_a', 'one'),
      call('call_b', 'two'),
      { type: 'function_call_output', id: 'o_a', call_id: 'call_a', output: '"one"' },
      {
        type: 'function_call_output',
        id: 'o_b',
        call_id: 'call_b',
        output: [{ type: 'input_text', text: '"two"' }],
      },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Look:' },
          { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,iVBORw0K' },
        ],
      },
    ]
    const request = body({
      instructions: 'Be brief.',
      max_output_tokens: 900,
      reasoning: { effort: 'high' },
      tool_choice: 'none',
      tools: [
        { type: 'function', name: 'echo', description: 'Says it back.', strict: null, parameters },
        { type: 'function', name: 'mute', description: null, strict: null, parameters },
      ],
      input,
    })
    // max_output_tokens is not sent: an endpoint refuses a max_tokens above its model's own limit.
    expect(toChat(request)).toEqual({
      ...base,
      tool_choice: 'none',
      tools: [
        {
          type: 'function',
          function: { name: 'echo', description: 'Says it back.', parameters },
        },
        { type: 'function', function: { name: 'mute', parameters } },
      ],
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hi' },
        {
          role: 'assistant',
          content: 'Calling.',
          tool_calls: [
            {
              id: 'call_a',
              type: 'function',
              function: { name: 'echo', arguments: '{"text":"one"}' },
            },
            {
              id: 'call_b',
              type: 'function',
              function: { name: 'echo', arguments: '{"text":"two"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_a', content: 'one' },
        { role: 'tool', tool_call_id: 'call_b', content: 'two' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look:' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0K' } },
          ],
        },
      ],
    })
  })

  test('a call with no text before it is an assistant message with null content', () => {
    const input = [
      hi,
      { type: 'function_call', call_id: 'c', name: 'echo', arguments: '{}', status: 'completed' },
    ]
    expect(toChat(body({ input })).messages).toEqual([
      hi,
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c', type: 'function', function: { name: 'echo', arguments: '{}' } }],
      },
    ])
  })

  test("reasoning another adapter made is left out; this adapter's starts its reply", () => {
    const reasoning = (format: string, text: string) => ({
      type: 'reasoning',
      id: 'r',
      summary: [],
      content: [{ type: 'reasoning_text', text }],
      format,
    })
    const call = { type: 'function_call', call_id: 'c', name: 'echo', arguments: '{}' }
    const input = [
      hi,
      { type: 'message', role: 'assistant', content: 'Before.' },
      reasoning('anthropic-claude-v1', 'Not ours.'),
      reasoning('chat-reasoning-content', 'Ours.'),
      call,
    ]
    expect(toChat(body({ input })).messages).toEqual([
      hi,
      { role: 'assistant', content: 'Before.' },
      {
        role: 'assistant',
        content: null,
        reasoning_content: 'Ours.',
        tool_calls: [{ id: 'c', type: 'function', function: { name: 'echo', arguments: '{}' } }],
      },
    ])
  })

  test('a tool output that is a JSON string goes as its text; any other output as it came', () => {
    const text = 'exit code: 0\na "q" \\ back\n\tb\n'
    const input = [
      ['c1', JSON.stringify(text)],
      ['c2', '{"added":1,"removed":0}'],
      ['c3', '{"error":"job must be a number"}'],
      ['c4', '[1,2]'],
      ['c5', 'The tool did not answer.'],
    ].map(([call, output]) => ({ type: 'function_call_output', call_id: call, output }))
    expect(toChat(body({ input })).messages).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: text },
      { role: 'tool', tool_call_id: 'c2', content: '{"added":1,"removed":0}' },
      { role: 'tool', tool_call_id: 'c3', content: '{"error":"job must be a number"}' },
      { role: 'tool', tool_call_id: 'c4', content: '[1,2]' },
      { role: 'tool', tool_call_id: 'c5', content: 'The tool did not answer.' },
    ])
  })

  test('routing and bookkeeping fields are not sent', () => {
    const fields = {
      user: 'user-1',
      session_id: 'session-1',
      store: false,
      service_tier: 'auto',
      cache_control: { type: 'ephemeral' },
      provider: { sort: 'price' },
    }
    expect(toChat(body(fields))).toEqual(base)
  })

  test('what a chat endpoint cannot take throws', () => {
    expect(() => toChat(body({ tools: [{ type: 'openrouter:web_search' }] }))).toThrow(
      'function tools only',
    )
    expect(() => toChat(body({ tool_choice: { type: 'function', name: 'echo' } }))).toThrow(
      'tool_choice',
    )
  })

  test("a picture in a tool result follows the round's results in a message of its own, since a tool message carries text only", () => {
    const picture = { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,AA' }
    const result = (id: string, parts: Json[]) => ({
      type: 'function_call_output',
      call_id: id,
      output: parts,
    })
    const input = [
      result('c', [
        { type: 'input_text', text: '"/a.png: a image/png picture of 2 x 2 pixels, 70 bytes"' },
        picture,
      ]),
      result('d', [{ type: 'input_text', text: '"ok"' }]),
      { role: 'user', content: 'What is in it?' },
    ]
    expect(toChat(body({ input })).messages).toEqual([
      {
        role: 'tool',
        tool_call_id: 'c',
        content:
          '/a.png: a image/png picture of 2 x 2 pixels, 70 bytes\n' +
          '[The picture is in the message after these results.]',
      },
      { role: 'tool', tool_call_id: 'd', content: 'ok' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'The picture read above:' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } },
        ],
      },
      { role: 'user', content: 'What is in it?' },
    ])
  })
})

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/openai-chat/${name}`, import.meta.url), 'utf8')

/** A send whose endpoint answers `text`; `sent` collects the urls and bodies it was posted. */
function sendOf(text: string, status = 200) {
  const sent: { url: string; headers: Headers; body: Json }[] = []
  const fetch = async (url: unknown, init?: RequestInit) => {
    sent.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    })
    const type = status === 200 ? 'text/event-stream' : 'application/json'
    return new Response(text, { status, headers: { 'content-type': type } })
  }
  return {
    send: openaiChatSend({
      apiKey: 'test-key',
      baseUrl: 'https://chat.test/v1',
      fetch: fetch as typeof globalThis.fetch,
    }),
    sent,
  }
}

const post = (send: ReturnType<typeof openaiChatSend>, signal: AbortSignal, timeoutMs: number) => {
  const events: ResponseEvent[] = []
  const response = postResponse({
    baseUrl: 'https://unused.test',
    apiKey: 'unused',
    body: body({ input: [hi] }),
    send,
    signal,
    timeoutMs,
    onEvent: async (event) => {
      events.push(event)
    },
  })
  return { response, events }
}

/** The answer as the loop reads it, through `postResponse`, with every frame it saw. */
async function answer(text: string): Promise<{ response: WireResponse; events: ResponseEvent[] }> {
  const { response, events } = post(sendOf(text).send, new AbortController().signal, 5_000)
  return { response: await response, events }
}

/** A send whose answer starts a text chunk and then hangs, or, with `headers` false, never comes. */
function hangingSend(headers = true) {
  const opening = fixture('text.sse').split('\n\n')[0] ?? ''
  const fetch = (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal
      // As fetch does: a signal that has aborted already rejects at once.
      if (signal?.aborted) return reject(signal.reason)
      if (!headers) {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        return
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${opening}\n\n`))
          signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true })
        },
      })
      resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }))
    })
  return openaiChatSend({
    apiKey: 'test-key',
    baseUrl: 'https://chat.test/v1',
    fetch: fetch as typeof globalThis.fetch,
  })
}

describe('an abort or timeout keeps its own error', () => {
  test('a stream that hangs after its first chunk times out', async () => {
    const error = await post(hangingSend(), new AbortController().signal, 50).response.catch(
      (e) => e,
    )
    expect(error).toMatchObject({ name: 'TimeoutError' })
  })

  test("the run's signal aborting mid-stream rejects with its reason", async () => {
    const stop = new AbortController()
    const reason = new Error('the run was stopped')
    const pending = post(hangingSend(), stop.signal, 5_000).response
    setTimeout(() => stop.abort(reason), 20)
    await expect(pending).rejects.toBe(reason)
  })

  test("an abort before the headers rejects with the signal's reason", async () => {
    const stop = new AbortController()
    const reason = new Error('the run was stopped')
    const pending = hangingSend(false)(
      new Request('https://unused.test/responses', {
        method: 'POST',
        body: JSON.stringify(body({ input: [hi] })),
        signal: stop.signal,
      }),
    )
    setTimeout(() => stop.abort(reason), 20)
    await expect(pending).rejects.toBe(reason)
  })
})

describe('the stream back', () => {
  test('text: reasoning shown, deltas in order, the text whole, usage with the cached share', async () => {
    const { response, events } = await answer(fixture('text.sse'))
    expect(events.map((event) => event.type)).toEqual([
      'response.output_item.added',
      'response.reasoning_text.delta',
      'response.output_item.added',
      'response.output_text.delta',
      'response.output_text.delta',
      'response.output_item.done',
      'response.output_item.done',
      'response.completed',
    ])
    expect(response.status).toBe('completed')
    expect(response.id).toBe('chatcmpl-1')
    expect(response.output).toEqual([
      {
        type: 'reasoning',
        id: 'chatcmpl-1_0',
        summary: [],
        content: [{ type: 'reasoning_text', text: 'The user greets.' }],
        format: 'chat-reasoning-content',
      },
      {
        type: 'message',
        id: 'chatcmpl-1_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Hello, world', annotations: [] }],
      },
    ])
    expect(response.usage).toEqual({
      input_tokens: 1000,
      input_tokens_details: { cached_tokens: 400 },
      output_tokens: 200,
      output_tokens_details: { reasoning_tokens: 24 },
      total_tokens: 1200,
    })
  })

  test("the reasoning is replayed on its reply's message", async () => {
    const { response } = await answer(fixture('text.sse'))
    const input = [hi, ...response.output.map((item) => toWire(fromWire(item as Json)))]
    expect(toChat(body({ input })).messages).toEqual([
      hi,
      { role: 'assistant', content: 'Hello, world', reasoning_content: 'The user greets.' },
    ])
  })

  test('thinking before a call: the reasoning goes back with the call, as DeepSeek needs', async () => {
    const { response } = await answer(fixture('thinking-tool.sse'))
    // Saved the way the loop saves it, then sent again with the tool's result.
    const input = [
      hi,
      ...response.output.map((item) => toWire(fromWire(item as Json))),
      { type: 'function_call_output', call_id: 'call_d', output: '"hi"' },
    ]
    expect(toChat(body({ input })).messages).toEqual([
      hi,
      {
        role: 'assistant',
        content: null,
        reasoning_content: 'The user wants it echoed, so I call echo.',
        tool_calls: [
          {
            id: 'call_d',
            type: 'function',
            function: { name: 'echo', arguments: '{"text": "hi"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_d', content: 'hi' },
    ])
  })

  test('two parallel calls interleaved by index are two function_calls in index order', async () => {
    const { response } = await answer(fixture('tool.sse'))
    expect(response.status).toBe('completed')
    expect(response.output).toEqual([
      {
        type: 'function_call',
        id: 'call_a',
        call_id: 'call_a',
        name: 'echo',
        arguments: '{"text": "one"}',
        status: 'completed',
      },
      {
        type: 'function_call',
        id: 'call_b',
        call_id: 'call_b',
        name: 'echo',
        arguments: '{"text": "two"}',
        status: 'completed',
      },
    ])
    expect(response.usage).not.toHaveProperty('cost')
  })

  test('length inside a call ends incomplete, the call marked cut', async () => {
    const { response, events } = await answer(fixture('length.sse'))
    expect(events.at(-1)?.type).toBe('response.incomplete')
    expect(response.status).toBe('incomplete')
    expect(response.incomplete_details).toEqual({ reason: 'max_output_tokens' })
    expect(response.output).toEqual([
      expect.objectContaining({ type: 'function_call', call_id: 'call_c', status: 'incomplete' }),
    ])
  })

  test('a finish_reason of length after whole calls leaves them completed', async () => {
    const text = fixture('tool.sse').replace('"tool_calls"}]', '"length"}]')
    const { response } = await answer(text)
    expect(response.status).toBe('incomplete')
    expect(response.output.map((item) => item.status)).toEqual(['completed', 'completed'])
  })

  test('a content_filter finish fails', async () => {
    const text = fixture('text.sse').replace('"stop"', '"content_filter"')
    await expect(answer(text)).rejects.toThrow(/content_filter/)
  })

  test('a stream with no finishing chunk has no terminal frame', async () => {
    await expect(answer(fixture('dropped.sse'))).rejects.toThrow(
      'Stream ended without completion event',
    )
  })

  test('an error chunk mid-stream is an error frame', async () => {
    const text = `${fixture('dropped.sse')}data: {"error":{"message":"Overloaded","code":529}}\n\n`
    await expect(answer(text)).rejects.toThrow('Overloaded')
  })

  test('a 401 is returned as it came', async () => {
    const error = JSON.stringify({ error: { message: 'Invalid API key' } })
    const { send } = sendOf(error, 401)
    const response = await send(
      new Request('https://unused.test/responses', {
        method: 'POST',
        body: JSON.stringify(body({ input: [hi] })),
      }),
    )
    expect(response.status).toBe(401)
    expect(await response.text()).toBe(error)
    await expect(
      post(sendOf(error, 401).send, new AbortController().signal, 5_000).response,
    ).rejects.toMatchObject({ statusCode: 401 })
  })

  test('the request is chat/completions with the key, and the mapped body', async () => {
    const { send, sent } = sendOf(fixture('text.sse'))
    const request = body({ input: [hi], instructions: 'Be brief.' })
    await send(
      new Request('https://unused.test/responses', {
        method: 'POST',
        body: JSON.stringify(request),
      }),
    )
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toBe('https://chat.test/v1/chat/completions')
    expect(sent[0]?.headers.get('authorization')).toBe('Bearer test-key')
    expect(sent[0]?.body).toEqual(toChat(request))
  })
})

describe('a stream that thinks or writes a call in silence', () => {
  const chunk = (delta: Json, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'c1', model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  /** A send whose answer is `head`, then `beat` every 40 ms, ten times, then `tail` (none: it hangs). */
  const pacedSend = (head: string, beat: string, tail: string) => {
    const fetch = async (_url: unknown, init?: RequestInit) => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
            once: true,
          })
          controller.enqueue(encoder.encode(head))
          for (let i = 0; beat && i < 10; i++) {
            await new Promise((done) => setTimeout(done, 40))
            if (init?.signal?.aborted) return
            controller.enqueue(encoder.encode(beat))
          }
          if (!tail) return
          controller.enqueue(encoder.encode(tail))
          controller.close()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }
    return openaiChatSend({
      apiKey: 'test-key',
      baseUrl: 'https://chat.test/v1',
      fetch: fetch as typeof globalThis.fetch,
    })
  }
  const postPaced = (send: ReturnType<typeof openaiChatSend>, timeoutMs: number) =>
    postResponse({
      baseUrl: 'https://unused.test',
      apiKey: 'unused',
      body: body({ input: [hi], max_output_tokens: 32_000 }),
      send,
      signal: new AbortController().signal,
      timeoutMs,
      onEvent: async () => {},
    })

  test('reasoning every 40 ms for 400 ms outlives a 150 ms idle timer', async () => {
    const response = await postPaced(
      pacedSend(
        chunk({ role: 'assistant', reasoning_content: 'Hm.' }),
        chunk({ reasoning_content: ' more.' }),
        chunk({ content: 'Done.' }, 'stop'),
      ),
      150,
    )
    expect(response.status).toBe('completed')
  })

  test("a call's arguments every 40 ms for 400 ms outlive a 150 ms idle timer", async () => {
    const call = (fn: Json, id?: string) =>
      chunk({ tool_calls: [{ index: 0, ...(id && { id, type: 'function' }), function: fn }] })
    const response = await postPaced(
      pacedSend(
        call({ name: 'write', arguments: '' }, 'call_w'),
        call({ arguments: ' ' }),
        call({ arguments: '{"path":"a"}' }) + chunk({}, 'tool_calls'),
      ),
      150,
    )
    expect(response.output).toEqual([
      expect.objectContaining({ type: 'function_call', name: 'write' }),
    ])
  })

  test('a stream that goes silent after its reasoning starts still times out', async () => {
    const send = pacedSend(chunk({ role: 'assistant', reasoning_content: 'Hm.' }), '', '')
    const error = await postPaced(send, 100).catch((e) => e)
    expect(error).toMatchObject({ name: 'TimeoutError' })
  })
})

describe('a rate limit or an overload is waited out', () => {
  const request = (signal?: AbortSignal) =>
    new Request('https://unused.test/responses', {
      method: 'POST',
      body: JSON.stringify(body({ input: [hi] })),
      ...(signal && { signal }),
    })
  const limited = JSON.stringify({ error: { message: 'Rate limit reached' } })
  const answerOf = (status: number, headers: Record<string, string> = {}) =>
    status === 200
      ? new Response(fixture('text.sse'), { headers: { 'content-type': 'text/event-stream' } })
      : new Response(limited, {
          status,
          headers: { 'content-type': 'application/json', ...headers },
        })

  type Answer = [status: number, headers?: Record<string, string>]
  /** A send whose endpoint gives `answers` in turn, the last one for ever; `waits` are the sleeps. */
  function busySend(answers: Answer[], sleep?: (ms: number) => Promise<void>) {
    const waits: number[] = []
    let calls = 0
    const fetch = async () =>
      answerOf(...(answers[Math.min(calls++, answers.length - 1)] as Answer))
    const send = openaiChatSend({
      apiKey: 'test-key',
      baseUrl: 'https://chat.test/v1',
      fetch: fetch as unknown as typeof globalThis.fetch,
      sleep:
        sleep ??
        (async (ms) => {
          waits.push(ms)
        }),
    })
    return { send, waits, calls: () => calls }
  }

  test('a 429 with retry-after 1 is asked again after 1,000 ms', async () => {
    const { send, waits, calls } = busySend([[429, { 'retry-after': '1' }], [200]])
    const response = await send(request())
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('"response.completed"')
    expect(waits).toEqual([1_000])
    expect(calls()).toBe(2)
  })

  test('retry-after-ms first, a wait asked over 60 s held to 60 s, 503 and 529 alike', async () => {
    const { send, waits } = busySend([
      [503, { 'retry-after-ms': '250', 'retry-after': '9' }],
      [529, { 'retry-after': '120' }],
      [200],
    ])
    expect((await send(request())).status).toBe(200)
    expect(waits).toEqual([250, 60_000])
  })

  test('seven 429s in a row: the last is returned as it came, after 2 s doubling to 15 s', async () => {
    const { send, waits, calls } = busySend([[429]])
    const response = await send(request())
    expect(response.status).toBe(429)
    expect(await response.text()).toBe(limited)
    expect(waits).toEqual([2_000, 4_000, 8_000, 15_000, 15_000, 15_000])
    expect(calls()).toBe(7)
  })

  test('any other error status is not asked again', async () => {
    const { send, waits } = busySend([[500], [200]])
    expect((await send(request())).status).toBe(500)
    expect(waits).toEqual([])
  })

  test("an abort during the wait rejects with the signal's reason and asks no more", async () => {
    const stop = new AbortController()
    const reason = new Error('the run was stopped')
    const { send, calls } = busySend([[429], [200]], () => {
      stop.abort(reason)
      return new Promise(() => {})
    })
    await expect(send(request(stop.signal))).rejects.toBe(reason)
    expect(calls()).toBe(1)
  })

  test('without a sleep the wait is a real timer', async () => {
    const answers = [answerOf(429, { 'retry-after-ms': '5' }), answerOf(200)]
    const send = openaiChatSend({
      apiKey: 'test-key',
      baseUrl: 'https://chat.test/v1',
      fetch: (async () => answers.shift()) as unknown as typeof globalThis.fetch,
    })
    expect((await send(request())).status).toBe(200)
  })
})

// What real endpoints sent, read from OpenRouter's chat completions on 2026-11-30 (Claude, Gemini,
// DeepSeek, Qwen, GPT): reasoning as `reasoning` and `reasoning_details`, a cost in the usage.
describe('a router between us and the model', () => {
  const chunk = (delta: Json, finish: string | null = null, more: Json = {}) =>
    `data: ${JSON.stringify({ id: 'c1', model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }], ...more })}\n\n`
  const callChunk = chunk({
    tool_calls: [
      { index: 0, id: 'call_1', function: { name: 'echo', arguments: '{"text":"hi"}' } },
    ],
  })
  const end =
    chunk({}, 'tool_calls') +
    `data: ${JSON.stringify({ id: 'c1', model: MODEL, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.0123 } })}\n\ndata: [DONE]\n\n`
  const call = {
    type: 'function_call',
    id: 'call_1',
    call_id: 'call_1',
    name: 'echo',
    arguments: '{"text":"hi"}',
    status: 'completed',
  }
  const replayed = (response: WireResponse) =>
    toChat(body({ input: [hi, ...response.output.map((item) => toWire(fromWire(item as Json)))] }))
      .messages

  test('reasoning sent as `reasoning` with its details is shown, kept whole with its signature, and goes back as it came', async () => {
    const { response, events } = await answer(
      chunk({
        role: 'assistant',
        reasoning: 'Let me',
        reasoning_details: [
          { type: 'reasoning.text', text: 'Let me', index: 0, format: 'anthropic-claude-v1' },
        ],
      }) +
        chunk({
          reasoning: ' think.',
          reasoning_details: [{ type: 'reasoning.text', text: ' think.', index: 0 }],
        }) +
        chunk({ reasoning_details: [{ type: 'reasoning.text', signature: 'sig', index: 0 }] }) +
        callChunk +
        end,
    )
    const details = [
      {
        type: 'reasoning.text',
        text: 'Let me think.',
        index: 0,
        format: 'anthropic-claude-v1',
        signature: 'sig',
      },
    ]
    expect(events.filter((e) => e.type === 'response.reasoning_text.delta')).toHaveLength(2)
    expect(response.output).toEqual([
      {
        type: 'reasoning',
        id: 'c1_0',
        summary: [],
        content: [{ type: 'reasoning_text', text: 'Let me think.' }],
        encrypted_content: JSON.stringify(details),
        format: 'chat-reasoning-details',
      },
      call,
    ])
    expect(replayed(response)).toEqual([
      hi,
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'echo', arguments: '{"text":"hi"}' },
          },
        ],
        reasoning_details: details,
      },
    ])
  })

  test('reasoning that is only an encrypted blob is kept and goes back too', async () => {
    const details = [{ type: 'reasoning.encrypted', data: 'abc', index: 0 }]
    const { response } = await answer(
      chunk({ role: 'assistant', reasoning_details: details }) + callChunk + end,
    )
    expect(response.output[0]).toEqual({
      type: 'reasoning',
      id: 'c1_0',
      summary: [],
      content: [],
      encrypted_content: JSON.stringify(details),
      format: 'chat-reasoning-details',
    })
    expect(replayed(response)[1]).toMatchObject({ reasoning_details: details })
  })

  test("the cost the endpoint reports is the call's", async () => {
    const { response } = await answer(chunk({ role: 'assistant', content: 'Hi.' }, 'stop') + end)
    expect(response.usage).toMatchObject({ input_tokens: 10, output_tokens: 5, cost: 0.0123 })
  })

  test("on a person's own provider key the cost is the router's fee and the provider's bill, or unknown, and on the router's key the cost alone", async () => {
    const usage = (more: Json) =>
      chunk({ role: 'assistant', content: 'Hi.' }, 'stop') +
      `data: ${JSON.stringify({ id: 'c1', model: MODEL, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001, ...more } })}\n\ndata: [DONE]\n\n`
    const billed = await answer(
      usage({ is_byok: true, cost_details: { upstream_inference_cost: 0.02 } }),
    )
    expect(billed.response.usage?.cost).toBeCloseTo(0.021, 6)
    // The fee alone would let a budget run many times over: no cost is reported at all.
    const unknown = await answer(usage({ is_byok: true }))
    expect(unknown.response.usage).not.toHaveProperty('cost')
    // On the router's own key the provider's bill is already in the cost (a recorded plain call).
    const plain = await answer(
      usage({
        cost: 0.00015075,
        is_byok: false,
        cost_details: { upstream_inference_cost: 0.00015075 },
      }),
    )
    expect(plain.response.usage?.cost).toBe(0.00015075)
  })

  test('to OpenRouter the request carries the effort and the cache mark, and to any other endpoint neither', async () => {
    const sentTo = async (baseUrl: string, effort: string) => {
      let sent: Json = {}
      const send = openaiChatSend({
        apiKey: 'k',
        baseUrl,
        fetch: (async (_url: unknown, init?: RequestInit) => {
          sent = JSON.parse(String(init?.body))
          return new Response(chunk({ role: 'assistant', content: 'Hi.' }, 'stop') + end, {
            headers: { 'content-type': 'text/event-stream' },
          })
        }) as typeof globalThis.fetch,
      })
      await postResponse({
        baseUrl: 'https://unused.test',
        apiKey: 'unused',
        body: body({ input: [hi], reasoning: { effort }, cache_control: { type: 'ephemeral' } }),
        send,
        signal: new AbortController().signal,
        timeoutMs: 5_000,
        onEvent: async () => {},
      })
      return sent
    }
    expect(await sentTo('https://openrouter.ai/api/v1', 'high')).toMatchObject({
      reasoning: { effort: 'high' },
      cache_control: { type: 'ephemeral' },
    })
    // OpenRouter's highest level is xhigh.
    expect((await sentTo('https://openrouter.ai/api/v1', 'max')).reasoning).toEqual({
      effort: 'xhigh',
    })
    const other = await sentTo('https://chat.test/v1', 'high')
    expect(other).not.toHaveProperty('reasoning')
    expect(other).not.toHaveProperty('cache_control')
  })
})

describe('what endpoints get wrong in a call', () => {
  const chunk = (delta: Json, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'c1', model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

  test('a name repeated in every fragment is the name once, and arguments sent as an object are their JSON', async () => {
    const { response } = await answer(
      chunk({
        tool_calls: [{ index: 0, id: 'call_1', function: { name: 'echo', arguments: '' } }],
      }) +
        chunk({
          tool_calls: [{ index: 0, function: { name: 'echo', arguments: { text: 'hi' } } }],
        }) +
        chunk({}, 'tool_calls'),
    )
    expect(response.output).toEqual([
      {
        type: 'function_call',
        id: 'call_1',
        call_id: 'call_1',
        name: 'echo',
        arguments: '{"text":"hi"}',
        status: 'completed',
      },
    ])
  })

  test('a call with no arguments at all is a call with none', async () => {
    const { response } = await answer(
      chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'list' } }] }) +
        chunk({}, 'tool_calls'),
    )
    expect(response.output[0]).toMatchObject({ name: 'list', arguments: '{}', status: 'completed' })
  })

  test('an ending the endpoint names its own way is an ending; a filter or an error is a failure', async () => {
    for (const finish of ['eos', 'end_turn', 'COMPLETE']) {
      const { response } = await answer(chunk({ role: 'assistant', content: 'Hi.' }, finish))
      expect(response.status).toBe('completed')
    }
    for (const finish of ['content_filter', 'error', 'insufficient_system_resource']) {
      await expect(answer(chunk({ role: 'assistant', content: 'Hi.' }, finish))).rejects.toThrow(
        `The model stopped with ${finish}`,
      )
    }
  })
})

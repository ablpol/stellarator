import { readFileSync } from 'node:fs'
import Anthropic from '@anthropic-ai/sdk'
import { describe, expect, test } from 'vitest'
import { z } from 'zod'
import {
  fromWire,
  newState,
  postResponse,
  type ResponseEvent,
  runLoop,
  tool,
  toWire,
  type WireResponse,
} from '../../src/engine/index.js'
import { anthropicSend, toAnthropic } from '../../src/providers/anthropic.js'
import { priceOf } from '../../src/providers/prices.js'

type Json = Record<string, unknown>

const MODEL = 'claude-haiku-5-5'
const body = (fields: Json): Json => ({ model: MODEL, input: [], stream: true, ...fields })
/** What every request carries besides the row under test. */
const base = { model: MODEL, max_tokens: 64_000, stream: true, messages: [] }
const hi = { role: 'user', content: 'Hi' }
const hiBlocks = { role: 'user', content: [{ type: 'text', text: 'Hi' }] }
/** The thinking-binding control a thinking model's request carries, and its beta. */
const binding = { prefix_mismatch_behavior: 'drop_block' }
const betas = ['thinking-binding-controls-2026-08-01']

describe('toAnthropic', () => {
  test('instructions become the system prompt', () => {
    expect(toAnthropic(body({ instructions: 'Be brief.' }))).toEqual({
      ...base,
      system: [{ type: 'text', text: 'Be brief.' }],
    })
  })

  test('a top-level cache_control is passed through', () => {
    expect(toAnthropic(body({ cache_control: { type: 'ephemeral' } }))).toEqual({
      ...base,
      cache_control: { type: 'ephemeral' },
    })
  })

  test('max_output_tokens is max_tokens, 64,000 when absent', () => {
    expect(toAnthropic(body({ max_output_tokens: 900 }))).toEqual({ ...base, max_tokens: 900 })
    expect(toAnthropic(body({}))).toEqual(base)
  })

  test('reasoning.effort is the effort with adaptive, summarized, bound thinking', () => {
    const thinking = { type: 'adaptive', display: 'summarized', block_binding: binding }
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(toAnthropic(body({ reasoning: { effort } }))).toEqual({
        ...base,
        output_config: { effort },
        thinking,
        betas,
      })
    }
    for (const effort of ['minimal', 'none']) {
      expect(toAnthropic(body({ reasoning: { effort } }))).toEqual({
        ...base,
        output_config: { effort: 'low' },
        thinking,
        betas,
      })
    }
  })

  test('the 4.6 models get no display and no xhigh, which they do not take', () => {
    const model = 'claude-sonnet-4-6'
    expect(toAnthropic(body({ model, reasoning: { effort: 'xhigh' } }))).toEqual({
      ...base,
      model,
      output_config: { effort: 'high' },
      thinking: { type: 'adaptive', block_binding: binding },
      betas,
    })
  })

  test('a Mythos model is in the table: effort, thinking and a price', () => {
    for (const model of ['claude-mythos-5-2', 'claude-mythos-5-1', 'claude-mythos-5']) {
      expect(toAnthropic(body({ model, reasoning: { effort: 'high' } }))).toEqual({
        ...base,
        model,
        output_config: { effort: 'high' },
        thinking: { type: 'adaptive', display: 'summarized', block_binding: binding },
        betas,
      })
    }
    expect(priceOf('claude-mythos-5-2', 1)).toEqual(priceOf('claude-fable-5-2', 1))
    expect(priceOf('claude-mythos-5-1', 1)).toEqual(priceOf('claude-fable-5-1', 1))
    expect(priceOf('claude-mythos-5', 1)).toEqual(priceOf('claude-fable-5', 1))
  })

  test('a model outside the current table gets neither effort nor thinking nor the binding', () => {
    const thought = {
      type: 'reasoning',
      format: 'anthropic-claude-v1',
      content: [{ type: 'reasoning_text', text: 'Think.' }],
      signature: 'sig==',
    }
    for (const model of ['claude-haiku-4-5', 'claude-new-model']) {
      expect(toAnthropic(body({ model, reasoning: { effort: 'high' } }))).toEqual({
        ...base,
        model,
      })
      const request = toAnthropic(body({ model, input: [hi, thought] }))
      expect(request).not.toHaveProperty('thinking')
      expect(request).not.toHaveProperty('betas')
    }
  })

  test('a compacted history that replays thinking goes with the binding control and its beta', () => {
    // What the loop sends after a compaction: the summary note, then the last round as it was,
    // its thinking first. The thinking was made under the history the note replaced.
    const input = [
      { type: 'message', role: 'user', content: 'The conversation so far, summarized: ...' },
      hi,
      {
        type: 'reasoning',
        id: 'r1',
        summary: [],
        format: 'anthropic-claude-v1',
        content: [{ type: 'reasoning_text', text: 'List the files.' }],
        signature: 'EqQBsig==',
      },
      { type: 'function_call', call_id: 'toolu_1', name: 'bash', arguments: '{"command":"ls"}' },
      { type: 'function_call_output', call_id: 'toolu_1', output: '"exit code: 0\\na.txt\\n"' },
    ]
    for (const reasoning of [{ effort: 'high' }, undefined]) {
      const request = toAnthropic(body({ input, reasoning }))
      expect(request.betas).toEqual(betas)
      expect(request.thinking).toEqual(
        reasoning
          ? { type: 'adaptive', display: 'summarized', block_binding: binding }
          : { type: 'adaptive', block_binding: binding },
      )
      expect(request.messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'The conversation so far, summarized: ...' },
            { type: 'text', text: 'Hi' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'List the files.', signature: 'EqQBsig==' },
            { type: 'tool_use', id: 'toolu_1', name: 'bash', input: { command: 'ls' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'exit code: 0\na.txt\n' },
          ],
        },
      ])
    }
    // No effort and no thinking to replay: nothing about thinking is sent, as before.
    const plain = toAnthropic(body({ input: [hi] }))
    expect(plain).not.toHaveProperty('thinking')
    expect(plain).not.toHaveProperty('betas')
  })

  test('a thinking block whose signature is empty, and an empty text part, are not sent', () => {
    const input = [
      hi,
      {
        type: 'reasoning',
        format: 'anthropic-claude-v1',
        content: [{ type: 'reasoning_text', text: 'Cut off.' }],
        signature: '',
      },
      {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: '' },
          { type: 'output_text', text: 'Done.' },
        ],
      },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] },
    ]
    expect(toAnthropic(body({ input })).messages).toEqual([
      hiBlocks,
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ])
  })

  test('a function tool is a client tool with eager input streaming', () => {
    const parameters = { type: 'object', properties: { text: { type: 'string' } } }
    const tools = [
      { type: 'function', name: 'echo', description: 'Says it back.', strict: null, parameters },
      { type: 'function', name: 'mute', description: null, strict: null, parameters },
    ]
    expect(toAnthropic(body({ tools }))).toEqual({
      ...base,
      tools: [
        {
          name: 'echo',
          description: 'Says it back.',
          input_schema: parameters,
          eager_input_streaming: true,
        },
        { name: 'mute', input_schema: parameters, eager_input_streaming: true },
      ],
    })
  })

  test('any other tool type throws', () => {
    expect(() => toAnthropic(body({ tools: [{ type: 'openrouter:web_search' }] }))).toThrow(
      'function tools only',
    )
  })

  test("tool_choice 'none' is { type: 'none' }", () => {
    expect(toAnthropic(body({ tool_choice: 'none' }))).toEqual({
      ...base,
      tool_choice: { type: 'none' },
    })
  })

  test('a user message, string or parts, is user text and image blocks', () => {
    const input = [
      hi,
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Look:' },
          { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,iVBORw0K' },
          { type: 'input_image', detail: 'auto', image_url: 'https://example.com/a.jpg' },
        ],
      },
    ]
    expect(toAnthropic(body({ input }))).toEqual({
      ...base,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Hi' },
            { type: 'text', text: 'Look:' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0K' },
            },
            { type: 'image', source: { type: 'url', url: 'https://example.com/a.jpg' } },
          ],
        },
      ],
    })
  })

  test('an assistant message with output_text parts is assistant text blocks', () => {
    const input = [
      hi,
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Hello.', annotations: [] }],
      },
    ]
    expect(toAnthropic(body({ input }))).toEqual({
      ...base,
      messages: [hiBlocks, { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }] }],
    })
  })

  test('a function_call is a tool_use with the parsed arguments, {} when not JSON', () => {
    const call = (id: string, args: string) => ({
      type: 'function_call',
      id: `fc_${id}`,
      call_id: id,
      name: 'echo',
      arguments: args,
      status: 'completed',
    })
    const input = [hi, call('toolu_1', '{"text":"hi"}'), call('toolu_2', '{"text":')]
    expect(toAnthropic(body({ input }))).toEqual({
      ...base,
      messages: [
        hiBlocks,
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_1', name: 'echo', input: { text: 'hi' } },
            { type: 'tool_use', id: 'toolu_2', name: 'echo', input: {} },
          ],
        },
      ],
    })
  })

  test('consecutive function_call_outputs are one user message of tool_results', () => {
    const input = [
      { type: 'function_call_output', id: 'output_toolu_1', call_id: 'toolu_1', output: '"hi"' },
      {
        type: 'function_call_output',
        id: 'output_toolu_2',
        call_id: 'toolu_2',
        output: [
          { type: 'input_text', text: 'null' },
          { type: 'input_image', detail: 'auto', image_url: 'data:image/webp;base64,UklGR' },
        ],
      },
    ]
    expect(toAnthropic(body({ input }))).toEqual({
      ...base,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'hi' },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_2',
              content: [
                { type: 'text', text: 'null' },
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/webp', data: 'UklGR' },
                },
              ],
            },
          ],
        },
      ],
    })
  })

  test('a tool output that is a JSON string goes as its text; any other output as it came', () => {
    const output = (call: string, out: unknown) => ({
      type: 'function_call_output',
      call_id: call,
      output: out,
    })
    const text = 'exit code: 0\na "q" \\ back\n\tb\n'
    const input = [
      output('c1', JSON.stringify(text)),
      output('c2', '{"added":1,"removed":0}'),
      output('c3', '{"error":"job must be a number"}'),
      output('c4', '[1,2]'),
      output('c5', '42'),
      output('c6', 'The tool did not answer.'),
      output('c7', [
        { type: 'input_text', text: '"/a.png: a picture"' },
        { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0K' },
      ]),
    ]
    const [message] = toAnthropic(body({ input })).messages
    expect(message?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'c1', content: text },
      { type: 'tool_result', tool_use_id: 'c2', content: '{"added":1,"removed":0}' },
      { type: 'tool_result', tool_use_id: 'c3', content: '{"error":"job must be a number"}' },
      { type: 'tool_result', tool_use_id: 'c4', content: '[1,2]' },
      { type: 'tool_result', tool_use_id: 'c5', content: '42' },
      { type: 'tool_result', tool_use_id: 'c6', content: 'The tool did not answer.' },
      {
        type: 'tool_result',
        tool_use_id: 'c7',
        content: [
          { type: 'text', text: '/a.png: a picture' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0K' } },
        ],
      },
    ])
  })

  test("a user's own quoted text is not decoded", () => {
    const input = [{ role: 'user', content: [{ type: 'input_text', text: '"hi"' }] }]
    expect(toAnthropic(body({ input })).messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '"hi"' }] },
    ])
  })

  test('a reasoning item is the block it was made from; another format is left out', () => {
    const reasoning = (fields: Json) => ({ type: 'reasoning', id: 'r', summary: [], ...fields })
    const input = [
      hi,
      reasoning({
        format: 'anthropic-claude-v1',
        content: [{ type: 'reasoning_text', text: 'Think.' }],
        signature: 'sig==',
      }),
      reasoning({ format: 'anthropic-claude-v1', encrypted_content: 'opaque==' }),
      reasoning({ format: 'openai-responses-v1', encrypted_content: 'gAAA' }),
    ]
    expect(toAnthropic(body({ input }))).toEqual({
      ...base,
      thinking: { type: 'adaptive', block_binding: binding },
      betas,
      messages: [
        hiBlocks,
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Think.', signature: 'sig==' },
            { type: 'redacted_thinking', data: 'opaque==' },
          ],
        },
      ],
    })
  })

  test('routing and bookkeeping fields are not sent', () => {
    const fields = {
      user: 'user-1',
      session_id: 'session-1',
      store: false,
      stream: true,
      service_tier: 'auto',
      models: ['a/b'],
      provider: { sort: 'price' },
      plugins: [{ id: 'web' }],
    }
    expect(toAnthropic(body(fields))).toEqual(base)
  })
})

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/anthropic/${name}`, import.meta.url), 'utf8')

/** A send whose SDK reads `text` as the API's answer; `sent` collects the bodies it posted. */
function sendOf(text: string, status = 200) {
  const sent: Json[] = []
  const fetch = async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)))
    const type = status === 200 ? 'text/event-stream' : 'application/json'
    return new Response(text, { status, headers: { 'content-type': type } })
  }
  return {
    send: anthropicSend({ apiKey: 'test-key', fetch: fetch as typeof globalThis.fetch }),
    sent,
  }
}

/** The answer as the loop reads it, through `postResponse`, with every frame it saw. */
async function answer(text: string): Promise<{ response: WireResponse; events: ResponseEvent[] }> {
  const events: ResponseEvent[] = []
  const response = await postResponse({
    baseUrl: 'https://unused.test',
    apiKey: 'unused',
    body: body({ input: [hi] }),
    send: sendOf(text).send,
    signal: new AbortController().signal,
    timeoutMs: 5_000,
    onEvent: async (event) => {
      events.push(event)
    },
  })
  return { response, events }
}

/**
 * A send whose answer starts a text block and then hangs, as a stalled provider does, until the
 * request's signal aborts it; or, with `headers` false, whose answer never arrives at all.
 */
function hangingSend(headers = true) {
  const opening = fixture('text.sse').split('event: ping')[0] ?? ''
  const fetch = (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal
      if (!headers) {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        return
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(opening))
          signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true })
        },
      })
      resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
    })
  return anthropicSend({ apiKey: 'test-key', fetch: fetch as typeof globalThis.fetch })
}

describe('an abort or timeout keeps its own error', () => {
  const post = (send: ReturnType<typeof anthropicSend>, signal: AbortSignal, timeoutMs: number) =>
    postResponse({
      baseUrl: 'https://unused.test',
      apiKey: 'unused',
      body: body({ input: [hi] }),
      send,
      signal,
      timeoutMs,
      onEvent: async () => {},
    })

  test('a stream that hangs after its first event times out', async () => {
    const error = await post(hangingSend(), new AbortController().signal, 50).catch((e) => e)
    expect(error).toMatchObject({ name: 'TimeoutError' })
  })

  test("the run's signal aborting mid-stream rejects with its reason", async () => {
    const stop = new AbortController()
    const reason = new Error('the run was stopped')
    const pending = post(hangingSend(), stop.signal, 5_000)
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
  test('text: deltas in order, completed, the text whole in output', async () => {
    const { response, events } = await answer(fixture('text.sse'))
    const deltas = events.filter((event) => event.type === 'response.output_text.delta')
    expect(deltas.map((event) => event.delta)).toEqual(['Hello', ', world'])
    expect(events.map((event) => event.type)).toEqual([
      'response.output_item.added',
      'response.output_text.delta',
      'response.output_text.delta',
      'response.output_item.done',
      'response.completed',
    ])
    expect(response.status).toBe('completed')
    expect(response.output).toEqual([
      {
        type: 'message',
        id: 'msg_01_0',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Hello, world', annotations: [] }],
      },
    ])
  })

  test('a tool call: one function_call with the joined arguments and the block id', async () => {
    const { response } = await answer(fixture('tool.sse'))
    expect(response.status).toBe('completed')
    expect(response.output).toEqual([
      {
        type: 'function_call',
        id: 'toolu_01',
        call_id: 'toolu_01',
        name: 'echo',
        arguments: '{"text": "hi"}',
        status: 'completed',
      },
    ])
  })

  test('thinking: a reasoning item that replays as the original block', async () => {
    const { response } = await answer(fixture('thinking.sse'))
    const [item] = response.output
    expect(item).toMatchObject({
      type: 'reasoning',
      format: 'anthropic-claude-v1',
      signature: 'EqQBCkYIARgCKkD3sig==',
      content: [{ type: 'reasoning_text', text: 'The user wants a greeting.' }],
    })
    expect(response.usage?.output_tokens_details).toEqual({ reasoning_tokens: 24 })
    // Saved the way the loop saves it, then sent again.
    const replayed = toWire(fromWire(item as Json))
    expect(toAnthropic(body({ input: [hi, replayed] })).messages[1]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'thinking',
          thinking: 'The user wants a greeting.',
          signature: 'EqQBCkYIARgCKkD3sig==',
        },
      ],
    })
  })

  test('max_tokens inside a tool input ends incomplete, the call marked cut', async () => {
    const { response, events } = await answer(fixture('cut.sse'))
    expect(events.at(-1)?.type).toBe('response.incomplete')
    expect(response.status).toBe('incomplete')
    expect(response.incomplete_details).toEqual({ reason: 'max_output_tokens' })
    expect(response.output).toEqual([
      expect.objectContaining({ type: 'function_call', call_id: 'toolu_02', status: 'incomplete' }),
    ])
  })

  test('a refusal fails, naming the category', async () => {
    await expect(answer(fixture('refusal.sse'))).rejects.toThrow(/cyber/)
  })

  test('a stream with no message_stop has no terminal frame', async () => {
    await expect(answer(fixture('dropped.sse'))).rejects.toThrow(
      'Stream ended without completion event',
    )
  })

  test('an error event mid-stream is an error frame', async () => {
    const text = `${fixture('dropped.sse')}event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n`
    await expect(answer(text)).rejects.toThrow('Overloaded')
  })

  test('a 529 is a Response with that status and the error message', async () => {
    const error = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }
    const fetch = async () =>
      new Response(JSON.stringify(error), {
        status: 529,
        headers: { 'content-type': 'application/json' },
      })
    const send = anthropicSend({
      apiKey: 'test-key',
      fetch: fetch as typeof globalThis.fetch,
      sleep: async () => {},
    })
    const response = await send(
      new Request('https://unused.test/responses', {
        method: 'POST',
        body: JSON.stringify(body({ input: [hi] })),
      }),
    )
    expect(response.status).toBe(529)
    expect(await response.json()).toEqual({ error: { message: 'Overloaded' } })
  })

  test('the request is the mapped body, streamed', async () => {
    const { send, sent } = sendOf(fixture('text.sse'))
    const request = body({ input: [hi], instructions: 'Be brief.' })
    await send(
      new Request('https://unused.test/responses', {
        method: 'POST',
        body: JSON.stringify(request),
      }),
    )
    expect(sent).toEqual([toAnthropic(request)])
  })

  test('usage counts every input token, the cache read and write apart, with the cost', async () => {
    const text = fixture('text.sse')
      .replace(
        '"input_tokens":12,"cache_creation_input_tokens":0,"cache_read_input_tokens":0',
        '"input_tokens":1000,"cache_creation_input_tokens":500,"cache_read_input_tokens":4000',
      )
      .replace('"usage":{"output_tokens":6}', '"usage":{"output_tokens":200}')
    const { response } = await answer(text)
    const price = priceOf(MODEL, 5_500)
    if (!price) throw new Error('no price')
    const cost =
      (1_000 * price.inPerM + 4_000 * price.cacheReadPerM + 500 * price.cacheWritePerM) / 1e6 +
      (200 * price.outPerM) / 1e6
    expect(response.usage).toMatchObject({
      input_tokens: 5_500,
      input_tokens_details: { cached_tokens: 4_000, cache_write_tokens: 500 },
      output_tokens: 200,
      total_tokens: 5_700,
    })
    expect(response.usage?.cost).toBeCloseTo(cost, 12)
  })

  test('a model priceOf does not know has no cost', async () => {
    const { response } = await answer(fixture('text.sse').replace(MODEL, 'claude-new-model'))
    expect(response.usage).not.toHaveProperty('cost')
  })
})

describe('the thinking-binding control', () => {
  test('goes with its beta header, and the body has the control, not the beta list', async () => {
    const seen: { url: string; headers: Headers; body: Json }[] = []
    const fetch = async (url: unknown, init?: RequestInit) => {
      seen.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      })
      return new Response(fixture('text.sse'), {
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    const send = anthropicSend({ apiKey: 'test-key', fetch: fetch as typeof globalThis.fetch })
    for (const reasoning of [{ effort: 'high' }, undefined]) {
      await send(
        new Request('https://unused.test/responses', {
          method: 'POST',
          body: JSON.stringify(body({ input: [hi], reasoning })),
        }),
      )
    }
    const [bound, plain] = seen
    expect(bound?.headers.get('anthropic-beta')).toBe('thinking-binding-controls-2026-08-01')
    expect(bound?.body.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: binding,
    })
    expect(bound?.body).not.toHaveProperty('betas')
    expect(plain?.headers.get('anthropic-beta')).toBeNull()
    expect(plain?.body).not.toHaveProperty('thinking')
  })

  test('the blocks the API dropped are counted on the response; none reported, no count', async () => {
    const report = (entries: Json[]) =>
      fixture('thinking.sse').replace(
        '"output_tokens":1}}}',
        `"output_tokens":1},"input_transformations":${JSON.stringify(entries)}}}`,
      )
    const dropped = (reason: string) => ({
      type: 'thinking_dropped',
      path: 'messages.1.content.0',
      reason,
    })
    const two = report([
      dropped('prefix_binding_mismatch'),
      dropped('prefix_binding_mismatch'),
      { type: 'something_new', path: 'messages.3.content.0', reason: 'x' },
    ])
    expect((await answer(two)).response.thinking_dropped).toBe(2)
    expect((await answer(report([]))).response.thinking_dropped).toBe(0)
    expect((await answer(fixture('thinking.sse'))).response).not.toHaveProperty('thinking_dropped')
  })

  // What step 2 of test/live/thinking-binding.live.ts sends. The SDK refuses a request that is not streamed when
  // its max_tokens could take over 10 minutes, before sending it: the adapter's own 64,000 is such a number.
  test('the live check’s request in error mode, not streamed, reaches the API: its max_tokens is the check’s 4,000', async () => {
    const seen: { headers: Headers; body: Json }[] = []
    const fetch = async (_url: unknown, init?: RequestInit) => {
      seen.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) })
      const error = { type: 'invalid_request_error', message: 'bound to a different conversation' }
      return new Response(JSON.stringify({ type: 'error', error }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    }
    const client = new Anthropic({
      apiKey: 'test-key',
      baseURL: 'https://unused.test',
      maxRetries: 0,
      fetch: fetch as typeof globalThis.fetch,
    })
    const params = toAnthropic(
      body({ input: [hi], reasoning: { effort: 'high' }, max_output_tokens: 4_000 }),
    )
    const thinking = { ...params.thinking, block_binding: { prefix_mismatch_behavior: 'error' } }
    const sent = client.beta.messages.create({ ...params, thinking, stream: false } as never)
    await expect(sent).rejects.toBeInstanceOf(Anthropic.APIError)
    await expect(sent).rejects.toMatchObject({ status: 400 })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.body).toMatchObject({
      stream: false,
      max_tokens: 4_000,
      thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'error' } },
    })
    expect(seen[0]?.headers.get('anthropic-beta')).toBe('thinking-binding-controls-2026-08-01')
  })
})

test("an empty base URL is no address: the request goes to Anthropic's", async () => {
  const urls: string[] = []
  const fetch = async (url: unknown) => {
    urls.push(String(url))
    return new Response(fixture('text.sse'), { headers: { 'content-type': 'text/event-stream' } })
  }
  const send = anthropicSend({ apiKey: 'k', baseUrl: '', fetch: fetch as typeof globalThis.fetch })
  await send(
    new Request('https://unused.test/responses', {
      method: 'POST',
      body: JSON.stringify(body({ input: [hi] })),
    }),
  )
  expect(urls[0]).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/messages/)
})

describe('a stream that thinks or writes a call in silence', () => {
  const ev = (data: Json) => `event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`
  const start = ev({
    type: 'message_start',
    message: {
      id: 'msg_s',
      type: 'message',
      role: 'assistant',
      model: MODEL,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 1 },
    },
  })
  const end = (stop: string) =>
    ev({
      type: 'message_delta',
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 9 },
    }) + ev({ type: 'message_stop' })
  /** A send whose answer is `head`, then `beat` every `everyMs`, `beats` times, then `tail`. */
  const pacedSend = (head: string, beat: string, beats: number, everyMs: number, tail: string) => {
    const fetch = async (_url: unknown, init?: RequestInit) => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
            once: true,
          })
          controller.enqueue(encoder.encode(head))
          for (let i = 0; i < beats; i++) {
            await new Promise((done) => setTimeout(done, everyMs))
            if (init?.signal?.aborted) return
            controller.enqueue(encoder.encode(beat))
          }
          if (tail) controller.enqueue(encoder.encode(tail))
          if (tail) controller.close()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }
    return anthropicSend({ apiKey: 'test-key', fetch: fetch as typeof globalThis.fetch })
  }
  const post = (send: ReturnType<typeof anthropicSend>, timeoutMs: number, events: string[] = []) =>
    postResponse({
      baseUrl: 'https://unused.test',
      apiKey: 'unused',
      // Room for output, as the command gives: the whole request may then outlast the idle timer.
      body: body({ input: [hi], max_output_tokens: 32_000 }),
      send,
      signal: new AbortController().signal,
      timeoutMs,
      onEvent: async (event) => {
        events.push(event.type)
      },
    })

  test('a long thinking phase, a delta every 40 ms for 400 ms, outlives a 150 ms idle timer', async () => {
    const head =
      start +
      ev({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      })
    const beat = ev({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'more. ' },
    })
    const tail =
      ev({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: 's==' },
      }) +
      ev({ type: 'content_block_stop', index: 0 }) +
      ev({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }) +
      ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Done.' } }) +
      ev({ type: 'content_block_stop', index: 1 }) +
      end('end_turn')
    const events: string[] = []
    const response = await post(pacedSend(head, beat, 10, 40, tail), 150, events)
    expect(response.status).toBe('completed')
    expect(events.filter((type) => type === 'response.reasoning_text.delta')).toHaveLength(10)
    // The loop's trace counts text and non-reasoning items only: these frames are neither.
    expect(events).toContain('response.output_text.delta')
  })

  test('a long tool call, a fragment every 40 ms for 400 ms, outlives a 150 ms idle timer', async () => {
    const head =
      start +
      ev({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_s', name: 'write', input: {} },
      })
    const beat = ev({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '' },
    })
    const tail =
      ev({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' },
      }) +
      ev({ type: 'content_block_stop', index: 0 }) +
      end('tool_use')
    const response = await post(pacedSend(head, beat, 10, 40, tail), 150)
    expect(response.output).toEqual([
      expect.objectContaining({ type: 'function_call', arguments: '{"path":"a"}' }),
    ])
  })

  test('a stream that goes silent after its thinking starts still times out', async () => {
    const head =
      start +
      ev({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      })
    const error = await post(pacedSend(head, '', 0, 0, ''), 100).catch((e) => e)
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
  const limited = fixture('rate-limited.json')
  const answerOf = (status: number, headers: Record<string, string> = {}) =>
    status === 200
      ? new Response(fixture('text.sse'), { headers: { 'content-type': 'text/event-stream' } })
      : new Response(limited, {
          status,
          headers: { 'content-type': 'application/json', ...headers },
        })

  type Answer = [status: number, headers?: Record<string, string>]
  /** A send whose API gives `answers` in turn, the last one for ever; `waits` are the sleeps. */
  function busySend(answers: Answer[], sleep?: (ms: number) => Promise<void>) {
    const waits: number[] = []
    let calls = 0
    const fetch = async () =>
      answerOf(...(answers[Math.min(calls++, answers.length - 1)] as Answer))
    const send = anthropicSend({
      apiKey: 'test-key',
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

  test('seven 429s in a row: the last is returned, after 2 s doubling to 15 s', async () => {
    const { send, waits, calls } = busySend([[429, { 'retry-after': 'soon' }]])
    const response = await send(request())
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({
      error: { message: 'This request would exceed your rate limit.' },
    })
    expect(waits).toEqual([2_000, 4_000, 8_000, 15_000, 15_000, 15_000])
    expect(calls()).toBe(7)
  })

  test('the SDK retries nothing itself: a 500 and a 408 are asked once', async () => {
    for (const status of [500, 408]) {
      const { send, waits, calls } = busySend([[status], [200]])
      expect((await send(request())).status).toBe(status)
      expect(waits).toEqual([])
      expect(calls()).toBe(1)
    }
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
})

test('runLoop runs a tool round and a reply over the adapter', async () => {
  const answers = [fixture('tool.sse'), fixture('text.sse')]
  const sent: Json[] = []
  const send = anthropicSend({
    apiKey: 'test-key',
    fetch: (async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)))
      const text = answers[sent.length - 1]
      return new Response(text, { headers: { 'content-type': 'text/event-stream' } })
    }) as typeof globalThis.fetch,
  })
  const echo = tool({
    name: 'echo',
    description: 'Says the text back.',
    inputSchema: z.object({ text: z.string() }),
    execute: (input) => input.text,
  })
  const end = await runLoop(
    {
      apiKey: 'unused',
      baseUrl: 'https://unused.test',
      user: 'user-1',
      sessionId: 'session-1',
      instructions: 'Be brief.',
      tools: [echo],
      state: { loaded: newState('session-1'), async save() {} },
      input: 'say hi',
      request: () => ({ model: MODEL }),
      send,
      requestTimeoutMs: 5_000,
      maxSteps: 5,
      finalAnswer: true,
      signal: new AbortController().signal,
      log: { info() {}, warn() {} },
    },
    { async onModelCall() {} },
  )
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(sent[1]?.messages).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'say hi' }] },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_01', name: 'echo', input: { text: 'hi' } }],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: 'hi' }] },
  ])
})

describe('priceOf', () => {
  test('Haiku 5.5 steps up past 100,000 prompt tokens; unknown models have none', () => {
    expect(priceOf(MODEL, 100_000)).toEqual({
      inPerM: 0.1,
      outPerM: 0.5,
      cacheReadPerM: 0.01,
      cacheWritePerM: 0.125,
    })
    expect(priceOf(MODEL, 100_001)).toEqual({
      inPerM: 0.5,
      outPerM: 2.5,
      cacheReadPerM: 0.05,
      cacheWritePerM: 0.625,
    })
    expect(priceOf('claude-opus-5-5', 1)?.cacheReadPerM).toBe(0.2)
    expect(priceOf('claude-new-model', 1)).toBeNull()
  })
})

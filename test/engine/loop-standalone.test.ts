import { expect, test } from 'vitest'
import { z } from 'zod'
import { type Logger, newState, runLoop, type SavedState, tool } from '../../src/engine/index.js'

// The engine runs on its own: one tool round and a reply, with nothing from the api.

type Json = Record<string, unknown>

const stream = (output: Json[]): string => {
  const response = { id: 'gen-1', model: 'test/model', status: 'completed', output, usage: {} }
  return `data: ${JSON.stringify({ type: 'response.completed', response })}\n\ndata: [DONE]\n\n`
}

const CALL = {
  type: 'function_call',
  id: 'fc_1',
  call_id: 'call-1',
  name: 'echo',
  arguments: '{"text":"hi"}',
  status: 'completed',
}
const REPLY = {
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: 'done', annotations: [] }],
}

const quiet: Logger = { info() {}, warn() {} }

test('runLoop runs a tool round and ends on the reply, with nothing but the engine', async () => {
  const echoed: unknown[] = []
  const echo = tool({
    name: 'echo',
    description: 'Says the text back.',
    inputSchema: z.object({ text: z.string() }),
    execute: (input) => {
      echoed.push(input)
      return input.text
    },
  })
  const answers = [stream([CALL]), stream([REPLY])]
  let asked = 0
  const send = async (_request: Request): Promise<Response> =>
    new Response(answers[asked++], { headers: { 'content-type': 'text/event-stream' } })
  const saves: SavedState[] = []

  const end = await runLoop(
    {
      apiKey: 'test-key',
      baseUrl: 'https://model.test/api/v1',
      user: 'user-1',
      sessionId: 'session-1',
      instructions: 'Be brief.',
      tools: [echo],
      state: {
        loaded: newState('session-1'),
        async save(state) {
          saves.push(structuredClone(state))
        },
      },
      input: 'say hi',
      request: () => ({ model: 'test/model' }),
      send,
      requestTimeoutMs: 60_000,
      maxSteps: 10,
      finalAnswer: true,
      signal: new AbortController().signal,
      log: quiet,
    },
    { async onModelCall() {} },
  )

  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(asked).toBe(2)
  expect(echoed).toEqual([{ text: 'hi' }])
  expect(saves.length).toBeGreaterThan(0)
  const messages = saves.at(-1)?.messages as Json[]
  const kinds = messages.filter((item) => item.role !== 'user').map((item) => item.type)
  expect(kinds).toEqual(['function_call', 'function_call_output', 'message'])
  expect(messages.find((item) => item.type === 'function_call_output')).toMatchObject({
    callId: 'call-1',
  })
  expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: [{ text: 'done' }] })
})

test("a spec's own request limit holds for a reply longer than the timer plus 25 ms a token", async () => {
  const encode = new TextEncoder()
  const delta = `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'a' })}\n\n`
  // Data every 100 ms for a second, then the reply: past 300 ms + 20 x 25 ms.
  const send = async (request: Request): Promise<Response> => {
    let ticks = 0
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((done) => setTimeout(done, 100))
        // As fetch does: the request's limit ends the answer.
        if (request.signal.aborted) return controller.error(request.signal.reason)
        if (ticks++ < 10) return controller.enqueue(encode.encode(delta))
        controller.enqueue(encode.encode(stream([REPLY])))
        controller.close()
      },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  }
  const end = await runLoop(
    {
      apiKey: 'test-key',
      baseUrl: 'https://model.test/api/v1',
      user: 'user-1',
      sessionId: 'session-1',
      instructions: 'Be brief.',
      tools: [],
      state: { loaded: newState('session-1'), async save() {} },
      input: 'say hi',
      request: () => ({ model: 'test/model', maxOutputTokens: 20 }),
      send,
      requestTimeoutMs: 300,
      requestLimitMs: 5000,
      maxSteps: 10,
      finalAnswer: true,
      signal: new AbortController().signal,
      log: quiet,
    },
    { async onModelCall() {} },
  )
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
})

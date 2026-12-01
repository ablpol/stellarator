import { expect, test } from 'vitest'
import { z } from 'zod'
import {
  type Logger,
  newState,
  REFUSED_IMAGE_STUB,
  type ResponsesPart,
  runLoop,
  type SavedState,
  tool,
} from '../../src/engine/index.js'

// About a quarter of the models that take tools take no pictures. Once the agent read one, the
// endpoint refused that request and every later one of the session (OpenRouter, 2026-11-30:
// 404 "No endpoints found that support image input").

type Json = Record<string, unknown>

const quiet: Logger = { info() {}, warn() {} }
const PICTURE = 'data:image/png;base64,iVBORw0KGgo='
const look = tool({
  name: 'look',
  description: 'Reads a picture.',
  inputSchema: z.object({}),
  execute: () => [
    { type: 'input_text', text: 'shapes.png: a picture' },
    { type: 'input_image', imageUrl: PICTURE, detail: 'auto' },
  ],
})
const call: Json = {
  type: 'function_call',
  id: 'fc_1',
  call_id: 'call-1',
  name: 'look',
  arguments: '{}',
  status: 'completed',
}
const reply = (text: string): Json => ({
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
})
const completed = (output: Json[]) => {
  const response = { id: 'gen', model: 'test/model', status: 'completed', output, usage: {} }
  return new Response(
    `data: ${JSON.stringify({ type: 'response.completed', response })}\n\ndata: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  )
}
const refused = (message: string, status = 404) =>
  new Response(JSON.stringify({ error: { message, code: status } }), {
    status,
    headers: { 'content-type': 'application/json' },
  })

async function run(
  answers: (Response | (() => Response))[],
  {
    controller = new AbortController(),
    input = 'what does shapes.png show?',
  }: { controller?: AbortController; input?: string | ResponsesPart[] } = {},
) {
  const sent: string[] = []
  const send = async (request: Request): Promise<Response> => {
    sent.push(await request.text())
    const next = answers[sent.length - 1]
    if (!next) throw new Error(`no answer for request ${sent.length}`)
    return typeof next === 'function' ? next() : next
  }
  let saved: SavedState | undefined
  const end = runLoop(
    {
      apiKey: 'test-key',
      baseUrl: 'https://model.test/api/v1',
      user: 'user-1',
      sessionId: 'session-1',
      instructions: 'Be brief.',
      tools: [look],
      state: {
        loaded: newState('session-1'),
        async save(state) {
          saved = structuredClone(state)
        },
      },
      input,
      request: () => ({ model: 'test/model' }),
      send,
      requestTimeoutMs: 60_000,
      maxSteps: 100,
      finalAnswer: true,
      signal: controller.signal,
      log: quiet,
    },
    { async onModelCall() {} },
  )
  return { end, sent, saved: () => JSON.stringify(saved?.messages ?? []) }
}

test('a request refused for its picture is asked again without it, and the picture stays out', async () => {
  const { end, sent, saved } = await run([
    completed([call]),
    refused('No endpoints found that support image input'),
    completed([reply('I cannot see pictures with this model.')]),
  ])
  expect(await end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(sent).toHaveLength(3)
  expect(sent[1]).toContain(PICTURE)
  expect(sent[2]).not.toContain(PICTURE)
  expect(sent[2]).toContain(REFUSED_IMAGE_STUB)
  expect(saved()).not.toContain(PICTURE)
  expect(saved()).toContain(REFUSED_IMAGE_STUB)
})

test('a refusal that only reads like one for a picture leaves the pictures in: the second refusal ends the run with the first', async () => {
  // The words match (the model's own name), yet the request without pictures is refused too.
  const { end, sent, saved } = await run([
    completed([call]),
    refused('No endpoints found for meta/llama-vision-instruct'),
    refused('No endpoints found for meta/llama-vision-instruct'),
  ])
  await expect(end).rejects.toThrow('The model API answered 404')
  expect(sent).toHaveLength(3)
  expect(sent[2]).not.toContain(PICTURE)
  expect(saved()).toContain(PICTURE)
  expect(saved()).not.toContain(REFUSED_IMAGE_STUB)
})

test("an interrupt or a failure of the request without pictures ends the run with its own error, not the first refusal's", async () => {
  const controller = new AbortController()
  const stopped = await run(
    [
      completed([call]),
      refused('No endpoints found that support image input'),
      () => {
        controller.abort()
        throw controller.signal.reason
      },
    ],
    { controller },
  )
  const thrown = await stopped.end.catch((error: unknown) => error)
  expect(controller.signal.aborted).toBe(true)
  expect(thrown).toBe(controller.signal.reason)
  const unfunded = await run([
    completed([call]),
    refused('No endpoints found that support image input'),
    refused('Insufficient credits', 402),
  ])
  await expect(unfunded.end).rejects.toThrow('The model API answered 402')
})

test("the person's own picture goes for good once the request without it is answered", async () => {
  const { end, sent, saved } = await run(
    [
      refused('No endpoints found that support image input'),
      completed([reply('I cannot see pictures with this model.')]),
    ],
    {
      input: [
        { type: 'input_text', text: 'what does this show?' },
        { type: 'input_image', detail: 'auto', imageUrl: PICTURE },
      ],
    },
  )
  expect(await end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(sent).toHaveLength(2)
  expect(sent[0]).toContain(PICTURE)
  expect(sent[1]).not.toContain(PICTURE)
  expect(saved()).not.toContain(PICTURE)
  expect(saved()).toContain(REFUSED_IMAGE_STUB)
})

test('a refusal that names no picture, and one of a request with none, end the run as before', async () => {
  const other = await run([completed([call]), refused('The model is not available', 404)])
  await expect(other.end).rejects.toThrow('The model API answered 404')
  expect(other.sent).toHaveLength(2)
  const none = await run([refused('No endpoints found that support image input')])
  await expect(none.end).rejects.toThrow('The model API answered 404')
  expect(none.sent).toHaveLength(1)
})

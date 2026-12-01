import { expect, test } from 'vitest'
import { z } from 'zod'
import {
  EMPTY_REPLIES,
  EMPTY_REPLY,
  harnessNote,
  type Logger,
  newState,
  runLoop,
  type SavedState,
  tool,
  WRITTEN_CALL,
} from '../../src/engine/index.js'

// A reply with no words and no call: a model that only thought, or sent nothing. Grok 4.3 ended a
// turn so through OpenRouter (2026-11-30), and the run reported an empty answer as done.

type Json = Record<string, unknown>

const quiet: Logger = { info() {}, warn() {} }
let ids = 0
const call = (): Json => ({
  type: 'function_call',
  id: `fc_${++ids}`,
  call_id: `call-${ids}`,
  name: 'touch',
  arguments: '{}',
  status: 'completed',
})
const reply = (text: string): Json => ({
  type: 'message',
  id: `msg_${++ids}`,
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
})
const thought = (): Json => ({
  type: 'reasoning',
  id: `rs_${++ids}`,
  summary: [],
  content: [],
  encrypted_content: 'opaque',
  format: 'chat-reasoning-details',
})
const touch = tool({
  name: 'touch',
  description: 'Does a piece of work.',
  inputSchema: z.object({}),
  execute: () => 'ok',
})
const textOf = (item: unknown): string => {
  const content = (item as Json | undefined)?.content
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.map((part) => (part as Json).text ?? '').join('') : ''
}

async function run(work: Json[][]) {
  const sent: Json[] = []
  const send = async (request: Request): Promise<Response> => {
    sent.push((await request.json()) as Json)
    const output = work[sent.length - 1]
    if (!output) throw new Error(`no answer for request ${sent.length}`)
    const response = { id: 'gen', model: 'test/model', status: 'completed', output, usage: {} }
    return new Response(
      `data: ${JSON.stringify({ type: 'response.completed', response })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    )
  }
  let saved: SavedState | undefined
  const end = await runLoop(
    {
      apiKey: 'test-key',
      baseUrl: 'https://model.test/api/v1',
      user: 'user-1',
      sessionId: 'session-1',
      instructions: 'Be brief.',
      tools: [touch],
      state: {
        loaded: newState('session-1'),
        async save(state) {
          saved = structuredClone(state)
        },
      },
      input: 'do the job',
      request: () => ({ model: 'test/model' }),
      send,
      requestTimeoutMs: 60_000,
      maxSteps: 100,
      finalAnswer: true,
      signal: new AbortController().signal,
      log: quiet,
    },
    { async onModelCall() {} },
  )
  return { end, sent, messages: (saved?.messages ?? []) as Json[] }
}

test('a reply of thinking alone is asked again, and the thought is not kept', async () => {
  const { end, sent, messages } = await run([[call()], [thought()], [reply('Five lines.')]])
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(sent).toHaveLength(3)
  expect(textOf(((sent[2]?.input ?? []) as unknown[]).at(-1))).toBe(
    harnessNote(EMPTY_REPLY).content,
  )
  expect(messages.some((item) => item.type === 'reasoning')).toBe(false)
  expect(textOf(messages.at(-1))).toBe('Five lines.')
})

test(`a model that keeps sending nothing is asked ${EMPTY_REPLIES} times, and then the turn ends`, async () => {
  const { end, sent } = await run([[reply('')], [thought()], [reply('')], [reply('never asked')]])
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(sent).toHaveLength(EMPTY_REPLIES + 1)
})

test('a reply with words is taken as it is', async () => {
  const { sent } = await run([[reply('Hello.')]])
  expect(sent).toHaveLength(1)
})

// Llama 4 Scout and Nova 2 Lite wrote their calls out as text and stopped (OpenRouter, 2026-11-30).
test('a call written out as text is asked for as a call, once a turn', async () => {
  const written = 'I will make the file.\n```\ntouch(path="a.txt")\n```\nOutput: ok'
  const { end, sent, messages } = await run([[reply(written)], [call()], [reply(written)]])
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(sent).toHaveLength(3)
  expect(textOf(((sent[1]?.input ?? []) as unknown[]).at(-1))).toBe(
    harnessNote(WRITTEN_CALL).content,
  )
  // Told once: the second such reply ends the turn as it is.
  expect(messages.filter((m) => textOf(m) === harnessNote(WRITTEN_CALL).content)).toHaveLength(1)
})

test('the markup a model leaks for a call counts too; a word that only looks like a tool does not', async () => {
  const leaked =
    'Now I will run it.<｜tool▁calls▁begin｜>function<｜tool▁sep｜>touch<｜tool▁calls▁end｜>'
  expect((await run([[reply(leaked)], [reply('Done.')]])).sent).toHaveLength(2)
  expect(
    (await run([[reply('<tool_call>{"name": "touch"}</tool_call>')], [reply('Done.')]])).sent,
  ).toHaveLength(2)
  expect(
    (await run([[reply('Here is what I did:\n```\ntouch("a.txt")\n```')], [reply('Done.')]])).sent,
  ).toHaveLength(2)
  expect(
    (await run([[reply('Call file.touch("x") and then touch (gently) the screen.')]])).sent,
  ).toHaveLength(1)
})

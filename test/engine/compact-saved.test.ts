import { expect, test } from 'vitest'
import {
  type CompactionReport,
  compactSaved,
  type LoopSpec,
  newState,
  type SavedState,
} from '../../src/engine/index.js'

// /compact's summary asked now of the saved conversation: through the loop's own request path, so a
// stream that drops before its reply is asked again, and never while a deferred call is to settle.

type Json = Record<string, unknown>

const message = (role: string, text: string): Json =>
  role === 'user'
    ? { role, content: text }
    : {
        type: 'message',
        role,
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      }

const SUMMARY = 'Summary: two questions were asked.'
const stream = (text: string): string => {
  const response = {
    id: 'gen-1',
    model: 'test/model',
    status: 'completed',
    output: [{ ...message('assistant', text), id: 'msg_1' }],
    usage: {},
  }
  return `data: ${JSON.stringify({ type: 'response.completed', response })}\n\ndata: [DONE]\n\n`
}
const sse = (body: string) =>
  new Response(body, { headers: { 'content-type': 'text/event-stream' } })

/** compactSaved on a saved conversation of two turns, with each request answered by `answers` in turn. */
async function compactWith(answers: (string | Response)[], state: Json = {}) {
  const saves: SavedState[] = []
  const reports: CompactionReport[] = []
  const warnings: string[] = []
  let asked = 0
  const loaded = {
    ...newState('session-1'),
    messages: [
      message('user', 'first question'),
      message('assistant', 'first answer'),
      message('user', 'second question'),
      message('assistant', 'second answer'),
    ],
    ...state,
  } as unknown as SavedState
  const spec: LoopSpec = {
    apiKey: 'test-key',
    baseUrl: 'https://model.test/api/v1',
    user: 'user-1',
    sessionId: 'session-1',
    instructions: 'Be brief.',
    tools: [],
    state: {
      loaded,
      async save(next) {
        saves.push(structuredClone(next))
      },
    },
    input: null,
    request: () => ({ model: 'test/model' }),
    send: async () => {
      const answer = answers[asked++] ?? ''
      return typeof answer === 'string' ? sse(answer) : answer
    },
    requestTimeoutMs: 60_000,
    maxSteps: 10,
    compaction: {
      atTokens: 100_000,
      fallbackRequest: () => null,
      onCompacted: async (report) => {
        reports.push(report)
      },
    },
    signal: new AbortController().signal,
    log: { info() {}, warn: (_fields, text) => warnings.push(text ?? '') },
  }
  const report = await compactSaved(spec, { async onModelCall() {} }, '')
  return { report, saves, reports, warnings, asked: () => asked }
}

test('compactSaved saves the summary and reports it', async () => {
  const { report, saves, reports, asked } = await compactWith([stream(SUMMARY)])
  expect(report?.ok).toBe(true)
  expect(reports).toEqual([report])
  expect(JSON.stringify(saves.at(-1)?.messages)).toContain(SUMMARY)
  expect(asked()).toBe(1)
})

test('compactSaved asks again when the stream drops before its reply', async () => {
  const { report, saves, warnings, asked } = await compactWith([
    'data: [DONE]\n\n',
    stream(SUMMARY),
  ])
  expect(asked()).toBe(2)
  expect(warnings).toContain('the model stream failed before its reply; asking again')
  expect(report?.ok).toBe(true)
  expect(JSON.stringify(saves.at(-1)?.messages)).toContain(SUMMARY)
})

test("compactSaved throws the summary request's own error, as the person's /compact ends on it", async () => {
  const refused = new Response(
    JSON.stringify({ error: { code: 'balance_empty', message: 'Your balance is $0.' } }),
    { status: 402, headers: { 'content-type': 'application/json' } },
  )
  const failed = compactWith([refused])
  await expect(failed).rejects.toMatchObject({ statusCode: 402 })
})

test('compactSaved refuses while a deferred call is still to settle into the conversation', async () => {
  const { report, saves, reports, warnings, asked } = await compactWith([stream(SUMMARY)], {
    pendingAsyncTools: [{ callId: 'call-1', status: 'working' }],
  })
  expect(report).toBeNull()
  expect(asked()).toBe(0)
  expect(saves).toEqual([])
  expect(reports).toEqual([])
  expect(warnings).toEqual([
    'not compacted: a deferred call is still to settle its output into the conversation',
  ])
})

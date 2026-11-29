import { expect, test } from 'vitest'
import { z } from 'zod'
import {
  harnessNote,
  type Logger,
  type LoopSpec,
  newState,
  runLoop,
  type SavedState,
  SEND_BACKS,
  tool,
} from '../../src/engine/index.js'

// A job's verdict on its own report: asked aside after the finish check, and an "unfinished" one
// with time left sends the job back to work.

type Json = Record<string, unknown>

const CHECK = 'Look it over once more.'
const ASK = 'One word: DONE or UNFINISHED?'
const BACK = 'That report is not of finished work. Go back to it.'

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

/**
 * A job of ten minutes on a clock the test moves. `work` answers the run's own requests in order;
 * `verdicts` answers each request that ends with the question, in order (a `Response` as it is).
 */
async function job(
  work: Json[][],
  verdicts: (Json[] | Response | (() => Json[]))[],
  o: {
    at?: () => number
    spec?: Partial<LoopSpec>
    loaded?: SavedState
    input?: string | null
  } = {},
) {
  const asked: Json[] = []
  const sent: Json[] = []
  const send = async (request: Request): Promise<Response> => {
    const body = (await request.json()) as Json
    const input = body.input as unknown[]
    const aside = textOf(input.at(-1)).endsWith(ASK)
    ;(aside ? asked : sent).push(body)
    const next = aside ? verdicts[asked.length - 1] : work[sent.length - 1]
    if (!next) throw new Error(`no answer for ${aside ? 'verdict' : 'request'} ${input.length}`)
    const answer = typeof next === 'function' ? next() : next
    if (answer instanceof Response) return answer
    const response = {
      id: 'gen',
      model: 'test/model',
      status: 'completed',
      output: answer,
      usage: {},
    }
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
        loaded: o.loaded ?? newState('session-1'),
        async save(state) {
          saved = structuredClone(state)
        },
      },
      input: o.input === undefined ? 'do the job' : o.input,
      request: () => ({ model: 'test/model' }),
      send,
      requestTimeoutMs: 60_000,
      maxSteps: 100,
      finalAnswer: true,
      signal: new AbortController().signal,
      log: quiet,
      now: o.at ?? (() => 2 * 60_000),
      deadlineMs: 10 * 60_000,
      finishCheck: CHECK,
      verdict: { request: ASK, sendBack: BACK },
      ...o.spec,
    },
    { async onModelCall() {} },
  )
  const messages = (saved?.messages ?? []) as Json[]
  return {
    end,
    asked,
    sent,
    messages,
    notes: messages.filter((m) => m.role === 'user').map(textOf),
  }
}

test('an unfinished report with time left sends the job back to work, and a finished one ends it', async () => {
  // The clock: the attempt starts at 0, the first verdict is asked at 2 minutes of the 10.
  const { end, asked, sent, messages, notes } = await job(
    [
      [call()],
      [reply('First report.')],
      [reply('Part of it does not work yet.')],
      [call()],
      [reply('Now all of it holds.')],
    ],
    [[reply('UNFINISHED')], [reply('Done.')]],
    { at: clock([0, 0, 0, 2 * 60_000]) },
  )
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(textOf(messages.at(-1))).toBe('Now all of it holds.')
  // The question is asked aside, of the whole conversation with its tools: nothing of it is kept.
  expect(asked).toHaveLength(2)
  expect(asked[0]?.tools).toEqual(sent[0]?.tools)
  expect(asked[0]?.instructions).toBe(sent[0]?.instructions)
  expect(JSON.stringify(messages)).not.toContain(ASK)
  expect(JSON.stringify(messages)).not.toContain('UNFINISHED')
  // The note that sends it back is kept, with the minutes left, and the next request holds it.
  const back = notes.filter((text) => text.includes(BACK))
  expect(back).toEqual([`${harnessNote(BACK).content} About 8 minutes of this run are left.`])
  expect(textOf(((sent[3]?.input ?? []) as unknown[]).at(-1))).toBe(back[0])
  expect(notes.filter((text) => text.includes(CHECK))).toHaveLength(1)
})

/** A clock that gives each of `times` once, then the last one for good. */
function clock(times: number[]) {
  let at = 0
  return () => times[Math.min(at++, times.length - 1)] as number
}

test(`a job is sent back ${SEND_BACKS} times at most`, async () => {
  const reports = Array.from({ length: SEND_BACKS + 2 }, (_, n) => [reply(`Report ${n}.`)])
  const { end, asked, notes } = await job(
    [[call()], ...reports],
    Array.from({ length: SEND_BACKS + 1 }, () => [reply('unfinished.')]),
  )
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(asked).toHaveLength(SEND_BACKS)
  expect(notes.filter((text) => text.includes(BACK))).toHaveLength(SEND_BACKS)
})

test('with a fifth of the time left or less the report stands and nothing is asked', async () => {
  const { end, asked } = await job([[call()], [reply('A.')], [reply('B, not all done.')]], [], {
    at: clock([0, 8 * 60_000 + 1]),
  })
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(asked).toHaveLength(0)
})

test('a run whose time passes while the verdict is asked keeps its report', async () => {
  let at = 0
  const late = () => {
    at = 9 * 60_000
    return [reply('UNFINISHED')]
  }
  const { end, asked, notes } = await job([[call()], [reply('A.')], [reply('B.')]], [late], {
    at: () => at,
  })
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(asked).toHaveLength(1)
  expect(notes.filter((text) => text.includes(BACK))).toHaveLength(0)
})

test('a verdict that fails, is blank, or is a call leaves the report as the end', async () => {
  for (const verdict of [
    new Response('{"error":{"message":"no"}}', { status: 400 }),
    [reply('  ')],
    [call()],
    [reply('The work is done, nothing is unfinished.')],
  ]) {
    const { end, asked, notes } = await job([[call()], [reply('A.')], [reply('B.')]], [verdict])
    expect(end).toMatchObject({ status: 'done', reason: 'reply' })
    expect(asked).toHaveLength(1)
    expect(notes.filter((text) => text.includes(BACK))).toHaveLength(0)
  }
})

test('a run with no finish check is never asked, nor a reply before the check', async () => {
  const plain = await job([[call()], [reply('A.')]], [], { spec: { finishCheck: undefined } })
  expect(plain.end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(plain.asked).toHaveLength(0)
  // A reply with no work before it draws no check, so no verdict either.
  const talk = await job([[reply('Hello.')]], [])
  expect(talk.asked).toHaveLength(0)
})

test('the notes an earlier attempt of the turn saved count: it is not sent back again', async () => {
  const note = (text: string) => harnessNote(text)
  const loaded = {
    ...newState('session-1'),
    messages: [
      { role: 'user', content: 'do the job' },
      { type: 'function_call', id: 'fc_a', callId: 'call-a', name: 'touch', arguments: '{}' },
      { type: 'function_call_output', callId: 'call-a', output: 'ok' },
      reply('A.'),
      note(CHECK),
      reply('B, not done.'),
      ...Array.from({ length: SEND_BACKS }, () =>
        note(`${BACK} About 5 minutes of this run are left.`),
      ),
    ],
  } as unknown as SavedState
  const { end, asked } = await job([[reply('C, still not done.')]], [], { loaded, input: null })
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(asked).toHaveLength(0)
})

test('a run with money but no clock is sent back without minutes', async () => {
  const { notes } = await job(
    [[call()], [reply('A.')], [reply('B.')], [reply('C.')]],
    [[reply('UNFINISHED')], [reply('DONE')]],
    { spec: { deadlineMs: undefined, capUsd: 1, spentUsd: () => 0.1 } },
  )
  expect(notes.filter((text) => text.includes(BACK))).toEqual([harnessNote(BACK).content])
})

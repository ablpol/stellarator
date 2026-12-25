import { expect, test } from 'vitest'
import { z } from 'zod'
import {
  type Logger,
  type LoopSpec,
  newState,
  runLoop,
  type SavedState,
  tool,
} from '../../src/engine/index.js'

// What the person says while the run works goes in between a tool round and the request after it.

type Json = Record<string, unknown>

const stream = (output: Json[]): string => {
  const response = { id: 'gen-1', model: 'test/model', status: 'completed', output, usage: {} }
  return `data: ${JSON.stringify({ type: 'response.completed', response })}\n\ndata: [DONE]\n\n`
}

const call = (n: number) => ({
  type: 'function_call',
  id: `fc_${n}`,
  call_id: `call-${n}`,
  name: 'echo',
  arguments: JSON.stringify({ text: `hi ${n}` }),
  status: 'completed',
})
const REPLY = {
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: 'done', annotations: [] }],
}

const quiet: Logger = { info() {}, warn() {} }

const echo = tool({
  name: 'echo',
  description: 'Says the text back.',
  inputSchema: z.object({ text: z.string() }),
  execute: (input) => input.text,
})

/** Runs the loop on scripted answers; gives back each request's `input` and every save. */
async function run(answers: Json[][], spec: Partial<LoopSpec> = {}) {
  const inputs: Json[][] = []
  const saves: SavedState[] = []
  const send = async (request: Request): Promise<Response> => {
    inputs.push((await request.json()).input)
    return new Response(stream(answers[inputs.length - 1]), {
      headers: { 'content-type': 'text/event-stream' },
    })
  }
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
      ...spec,
    },
    { async onModelCall() {} },
  )
  return { end, inputs, saves }
}

test('steer goes in after the round outputs and before the next request, and is saved', async () => {
  let steered = 0
  const pending = [['use pnpm']]
  const { end, inputs, saves } = await run([[call(1)], [call(2)], [REPLY]], {
    steer: () => {
      steered += 1
      return pending.shift() ?? []
    },
  })
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(inputs).toHaveLength(3)
  expect(inputs[1].slice(-2)).toEqual([
    expect.objectContaining({ type: 'function_call_output', call_id: 'call-1' }),
    { role: 'user', content: 'use pnpm' },
  ])
  expect(inputs[2].at(-1)).toMatchObject({ type: 'function_call_output', call_id: 'call-2' })
  // Called once for each of the two rounds a request follows.
  expect(steered).toBe(2)
  const saved = saves.at(-1)?.messages as Json[]
  expect(saved).toContainEqual({ role: 'user', content: 'use pnpm' })
})

test('a call made again after the person spoke is no repeat; without a word the third in a row is', async () => {
  const again = JSON.stringify({ text: 'hi' })
  const same = (n: number) => [{ ...call(n), arguments: again }]
  const answers = [same(1), same(2), same(3), [REPLY]]
  const spoken = [[], ['do it again, I allow it'], [], []]
  const steered = await run(answers, { steer: () => spoken.shift() ?? [] })
  const silent = await run(answers, { steer: () => [] })
  const last = (r: Awaited<ReturnType<typeof run>>) => JSON.stringify(r.inputs.at(-1))
  expect(last(steered)).not.toContain('was called the same way')
  expect(last(silent)).toContain('was called the same way')
})

test('without steer the requests are what they were', async () => {
  const plain = await run([[call(1)], [REPLY]])
  const empty = await run([[call(1)], [REPLY]], { steer: () => [] })
  expect(JSON.stringify(empty.inputs)).toBe(JSON.stringify(plain.inputs))
  expect(plain.inputs[1].at(-1)).toMatchObject({ type: 'function_call_output', call_id: 'call-1' })
})

test('a round that ends on a stop with a final answer takes no steer', async () => {
  let steered = 0
  const { end, inputs } = await run([[call(1)], [call(2)], [REPLY]], {
    maxSteps: 1,
    steer: () => {
      steered += 1
      return ['late']
    },
  })
  expect(end).toMatchObject({ reason: 'max_steps' })
  // Only the first round, which an ordinary request follows, drains it.
  expect(steered).toBe(1)
  expect(inputs[1].at(-1)).toEqual({ role: 'user', content: 'late' })
  expect(inputs[2].filter((item) => item.content === 'late')).toHaveLength(1)
})

test('an empty or blank steer is dropped', async () => {
  const pending = [['', '  \n', 'keep']]
  const { inputs } = await run([[call(1)], [REPLY]], { steer: () => pending.shift() ?? [] })
  const said = inputs[1].filter((item) => item.role === 'user')
  expect(said).toEqual([
    expect.objectContaining({ role: 'user' }),
    { role: 'user', content: 'keep' },
  ])
})

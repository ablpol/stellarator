import assert from 'node:assert/strict'
import Anthropic from '@anthropic-ai/sdk'
import { fromWire, postResponse, toWire } from '../../src/engine/index.js'
import { anthropicSend, toAnthropic } from '../../src/providers/anthropic.js'

// A live check of the thinking-binding control, not part of `test`; three small Haiku calls, well
// under a cent. Run: ANTHROPIC_API_KEY=... npx tsx packages/stellarator/test/live/thinking-binding.live.ts
//
// 1. Mints a thinking block: one request at high effort that does a tool call.
// 2. Sends that round again behind a new first message, as a compaction does (a summary note
//    before the round it keeps), with `prefix_mismatch_behavior: "error"`: on any account this
//    opts the request into the check, so a 400 that says the block is "bound to a different
//    conversation" shows where the harness's edits bite. It prints the status and the message.
// 3. Sends the same body through the adapter, which sets `drop_block`: it must answer, and the
//    response must say how many thinking blocks the API left out (`thinking_dropped`, at least 1).

const apiKey = process.env.ANTHROPIC_API_KEY
if (!apiKey) throw new Error('Set ANTHROPIC_API_KEY to run the live check')
// Anthropic's address, never ANTHROPIC_BASE_URL.
const baseUrl = 'https://api.anthropic.com'
const send = anthropicSend({ apiKey, baseUrl })
const model = 'claude-haiku-5-5'
const tools = [
  {
    type: 'function',
    name: 'echo',
    description: 'Says the text back.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
]
const ask = 'Work out 17 times 23 step by step, then call echo once with the result.'

/** One request body for all three steps. Its 4,000 tokens also keep step 2 sendable (see there). */
const bodyOf = (input: unknown[]) => ({
  model,
  input,
  tools,
  reasoning: { effort: 'high' },
  max_output_tokens: 4_000,
})

const post = (input: unknown[]) =>
  postResponse({
    baseUrl: 'https://unused.invalid',
    apiKey: 'unused',
    body: bodyOf(input),
    send,
    signal: AbortSignal.timeout(120_000),
    timeoutMs: 60_000,
    onEvent: async () => {},
  })

// 1. The block, made under the history [ask].
const minted = await post([{ role: 'user', content: ask }])
const round = minted.output.map((item) => toWire(fromWire(item)) as Record<string, unknown>)
const call = round.find((item) => item.type === 'function_call')
if (!round.some((item) => item.type === 'reasoning') || !call) {
  console.log('no thinking block or no call was made; run again', JSON.stringify(minted.output))
  process.exit(1)
}
// The edited history: a note before the round that was made without it.
const edited = [
  { role: 'user', content: 'The conversation so far, summarized: the person asked for a product.' },
  { role: 'user', content: ask },
  ...round,
  { type: 'function_call_output', call_id: call.call_id, output: '"391"' },
]

// 2. The loud arm: where the edit bites. Not streamed, so the SDK (1.10.0) refuses it before sending when
// max_tokens could take over 10 minutes (above 21,333; the adapter's own default is 64,000): the body's 4,000
// keep it sendable (test/providers/anthropic.test.ts, 'the live check’s request in error mode…').
const params = toAnthropic(bodyOf(edited))
const thinking = { ...params.thinking, block_binding: { prefix_mismatch_behavior: 'error' } }
const client = new Anthropic({ apiKey, baseURL: baseUrl, maxRetries: 0 })
try {
  await client.beta.messages.create({ ...params, thinking, stream: false } as never)
  console.log('error mode: answered 200, so nothing the check compares changed')
} catch (error) {
  if (!(error instanceof Anthropic.APIError)) throw error
  console.log(`error mode: ${error.status} ${error.message}`)
}

// 3. The adapter's own setting: the request goes through, the drop is counted.
const dropped = await post(edited)
console.log(`drop_block: ${dropped.status}, thinking_dropped ${dropped.thinking_dropped}`)
assert.ok((dropped.thinking_dropped ?? 0) >= 1, 'no thinking block was reported dropped')

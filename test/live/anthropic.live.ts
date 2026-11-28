import assert from 'node:assert/strict'
import { z } from 'zod'
import { type ModelCallUsage, newState, runLoop, tool } from '../../src/engine/index.js'
import { anthropicSend } from '../../src/providers/anthropic.js'

// A live check against Anthropic, not part of `test`; it costs well under a cent.
// Run: ANTHROPIC_API_KEY=... npx tsx packages/stellarator/test/live/anthropic.live.ts
// Two identical runs of one echo tool round and a reply; the second must read the cache.

const apiKey = process.env.ANTHROPIC_API_KEY
if (!apiKey) throw new Error('Set ANTHROPIC_API_KEY to run the live check')
// Anthropic's address, never ANTHROPIC_BASE_URL.
const send = anthropicSend({ apiKey, baseUrl: 'https://api.anthropic.com' })

// Long enough to pass the 512-token minimum a cached prefix needs.
const instructions = [
  'You test a tool loop. When asked, call the echo tool once with the text given, then say done.',
  ...Array.from({ length: 80 }, (_, i) => `Rule ${i + 1}: keep every reply short and plain.`),
].join('\n')

async function run(): Promise<{ echoed: string[]; usages: ModelCallUsage[]; status: string }> {
  const echoed: string[] = []
  const usages: ModelCallUsage[] = []
  const echo = tool({
    name: 'echo',
    description: 'Says the text back.',
    inputSchema: z.object({ text: z.string() }),
    execute: (input) => {
      echoed.push(input.text)
      return input.text
    },
  })
  const end = await runLoop(
    {
      apiKey: 'unused',
      baseUrl: 'https://unused.invalid',
      user: 'live-check',
      sessionId: 'live-check',
      instructions,
      tools: [echo],
      state: { loaded: newState('live-check'), async save() {} },
      input: 'Call echo with the text "hi".',
      request: () => ({
        model: 'claude-haiku-5-5',
        maxOutputTokens: 2_000,
        reasoning: { effort: 'low' },
      }),
      send,
      cache: true,
      requestTimeoutMs: 60_000,
      maxSteps: 4,
      finalAnswer: true,
      signal: AbortSignal.timeout(120_000),
      log: { info() {}, warn: console.warn },
    },
    {
      async onModelCall(call) {
        usages.push(call.usage)
      },
    },
  )
  return { echoed, usages, status: `${end.status}/${'reason' in end ? end.reason : ''}` }
}

const first = await run()
console.log('first run', JSON.stringify(first))
assert.equal(first.status, 'done/reply')
assert.deepEqual(first.echoed, ['hi'])

const second = await run()
console.log('second run', JSON.stringify(second))
assert.equal(second.status, 'done/reply')
assert.ok(
  second.usages.some((usage) => usage.cachedTokens > 0),
  'the second run read no cache',
)

const cost = [...first.usages, ...second.usages].reduce((sum, usage) => sum + (usage.cost ?? 0), 0)
console.log(`total cost $${cost.toFixed(6)}`)
assert.ok(cost < 0.01)

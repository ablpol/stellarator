import { expect, test } from 'vitest'
import { askWhileBusy } from '../../src/providers/shared.js'

test('each wait is told first: the status, how long, which try of how many', async () => {
  const answers = [
    new Response('{}', { status: 429, headers: { 'retry-after': '3' } }),
    new Response('{}', { status: 529 }),
    new Response('ok'),
  ]
  const waits: unknown[] = []
  const slept: number[] = []
  const response = await askWhileBusy(
    async () => answers.shift() as Response,
    new AbortController().signal,
    async (ms) => {
      slept.push(ms)
    },
    (wait) => waits.push(wait),
  )
  expect(response.status).toBe(200)
  expect(waits).toEqual([
    { status: 429, ms: 3000, attempt: 1, of: 6 },
    { status: 529, ms: 4000, attempt: 2, of: 6 },
  ])
  expect(slept).toEqual([3000, 4000])
})

test('a cap on money can hold where every call reports its cost: Polytrope, a priced Anthropic model, OpenRouter', async () => {
  const { reportsCost } = await import('../../src/providers/prices.js')
  expect(reportsCost('polytrope/any-model')).toBe(true)
  expect(reportsCost('anthropic/claude-haiku-5-5')).toBe(true)
  expect(reportsCost('anthropic/claude-unpriced-9')).toBe(false)
  expect(reportsCost('openai-chat/openai/gpt-x', 'https://openrouter.ai/api/v1')).toBe(true)
  expect(reportsCost('openai-chat/gpt-x', 'https://chat.test/v1')).toBe(false)
  expect(reportsCost('openai-chat/gpt-x', 'not a url')).toBe(false)
  expect(reportsCost('openai-chat/gpt-x')).toBe(false)
})

test('the default model follows the credential: a key wins, then the Polytrope sign-in', async () => {
  const { defaultModel } = await import('../../src/providers/prices.js')
  const KEY = { ANTHROPIC_API_KEY: 'sk-ant-fake' }
  expect(defaultModel({ env: KEY, signed: true })).toBe('anthropic/claude-haiku-5-5')
  expect(defaultModel({ env: {}, signed: true })).toBe('polytrope/anthropic/claude-haiku-5.5')
  // An agent's command may not use the account, and the gateway takes no other address.
  expect(defaultModel({ env: { STELLARATOR_SESSION: '1' }, signed: true })).toBe(
    'anthropic/claude-haiku-5-5',
  )
  expect(defaultModel({ env: {}, signed: true, baseUrl: 'https://proxy.example/v1' })).toBe(
    'anthropic/claude-haiku-5-5',
  )
  // Not signed in, or a keychain that could not be read (no sign-in to use): the key's model,
  // whose missing key then says how to sign in.
  expect(defaultModel({ env: {}, signed: false })).toBe('anthropic/claude-haiku-5-5')
})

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

import { describe, expect, test } from 'vitest'
import { type AskRequest, headlessAsker } from '../../src/safety/ask.js'

const request = (over: Partial<AskRequest> = {}): AskRequest => ({
  id: 'r1',
  kind: 'network_host',
  title: 'Reach example.com',
  sources: [],
  options: ['once', 'always', 'no'],
  ...over,
})
const signal = () => new AbortController().signal

describe('headlessAsker', () => {
  const asker = headlessAsker(new Set(['network_host']))

  test('answers once for an allowed kind', async () => {
    expect(await asker.ask(request(), signal())).toBe('once')
  })
  test('answers no for a kind that was not allowed', async () => {
    expect(await asker.ask(request({ kind: 'unsandboxed' }), signal())).toBe('no')
  })
  test('answers no when once is not offered', async () => {
    expect(await asker.ask(request({ options: ['no'] }), signal())).toBe('no')
  })
  test('rejects with the signal reason when aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('stopped'))
    await expect(asker.ask(request(), controller.signal)).rejects.toThrow('stopped')
  })
})

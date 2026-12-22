import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultModel, reportsCost, shortModel } from '../../src/providers/prices.js'
import {
  addressProblem,
  checkKey,
  credentialOf,
  envRoutes,
  type KeyOutcome,
  keyLine,
  ROUTES,
  type Route,
  routeOf,
  wrongKeyLine,
} from '../../src/providers/routes.js'

const SENTINEL = `sk-ant-sentinel-${'Z9'.repeat(20)}4f2a`
const route = (id: string): Route => {
  const found = ROUTES.find((r) => r.id === id)
  if (!found) throw new Error(`no route ${id}`)
  return found
}
const fixture = (dir: string) =>
  readFileSync(new URL(`fixtures/${dir}/text.sse`, import.meta.url), 'utf8')

interface Seen {
  url: string
  headers: IncomingMessage['headers']
}
const servers: Server[] = []
/** A local server that records each request and answers `answer`; its address is `http://127.0.0.1:<port>`. */
async function listen(answer: (seen: Seen, res: import('node:http').ServerResponse) => void) {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    req.resume()
    const one = { url: req.url ?? '', headers: req.headers }
    seen.push(one)
    answer(one, res)
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    s.close()
  }
})
const post = (model: string) =>
  new Request('https://unused.test/responses', {
    method: 'POST',
    body: JSON.stringify({ model, input: [{ role: 'user', content: 'Hi' }], stream: true }),
  })
const sse = (text: string) => (_: Seen, res: import('node:http').ServerResponse) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(text)
}

it('every route has a label, a kind, a check and a send', () => {
  expect(ROUTES.map((r) => r.id)).toEqual([
    'polytrope',
    'anthropic',
    'openai',
    'openrouter',
    'gemini',
    'openai-chat',
  ])
  for (const r of ROUTES) {
    expect(r.label).not.toBe('')
    expect(['account', 'key']).toContain(r.kind)
    expect(r.check === 'list' || r.check === 'list-unproven' || typeof r.check === 'object').toBe(
      true,
    )
    expect(typeof r.send).toBe('function')
  }
  expect(ROUTES.filter((r) => r.kind === 'account').map((r) => r.id)).toEqual(['polytrope'])
})

it('the key routes name the addresses and variables their vendors give', () => {
  const rows = ROUTES.map((r) => [r.id, r.env, r.baseUrl])
  expect(rows).toEqual([
    ['polytrope', undefined, undefined],
    ['anthropic', 'ANTHROPIC_API_KEY', undefined],
    ['openai', 'OPENAI_API_KEY', 'https://api.openai.com/v1'],
    ['openrouter', 'OPENROUTER_API_KEY', 'https://openrouter.ai/api/v1'],
    ['gemini', 'GEMINI_API_KEY', 'https://generativelanguage.googleapis.com/v1beta/openai'],
    ['openai-chat', 'OPENAI_API_KEY', undefined],
  ])
  for (const r of ROUTES) expect(addressProblem(r.baseUrl ?? 'https://x.example')).toBeNull()
})

describe('the old ids build what they built before', () => {
  it('anthropic: the SDK messages request with the key as its bearer', async () => {
    const { seen, url } = await listen(sse(fixture('anthropic')))
    await route('anthropic').send({ apiKey: 'test-key', baseUrl: url })(post('claude-haiku-5-5'))
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toMatch(/^\/v1\/messages/)
    expect(seen[0]?.headers.authorization).toBe('Bearer test-key')
  })
  it('openai-chat: chat/completions with the bearer key', async () => {
    const { seen, url } = await listen(sse(fixture('openai-chat')))
    await route('openai-chat').send({ apiKey: 'test-key', baseUrl: `${url}/v1` })(post('gpt-test'))
    expect(seen[0]?.url).toBe('/v1/chat/completions')
    expect(seen[0]?.headers.authorization).toBe('Bearer test-key')
  })
  it('polytrope: reaches the server it is given, with the token as its bearer', async () => {
    const { seen, url } = await listen(sse(''))
    await route('polytrope').send({ apiKey: 'tok', baseUrl: url })(
      post('anthropic/claude-haiku-5-5'),
    )
    expect(seen[0]?.url).toBe('/v1/gateway/responses')
    expect(seen[0]?.headers.authorization).toBe('Bearer tok')
  })
})

describe('a key goes only to the address its route owns', () => {
  it('a key route never follows a redirect', async () => {
    const second = await listen(sse(''))
    for (const id of ['openai-chat', 'anthropic'] as const) {
      const first = await listen((_, res) => {
        res.writeHead(302, { location: `${second.url}/v1/chat/completions` })
        res.end()
      })
      const send = route(id).send({ apiKey: SENTINEL, baseUrl: first.url })
      await expect(send(post('m'))).rejects.toThrow()
      expect(first.seen).toHaveLength(1)
    }
    expect(second.seen).toHaveLength(0)
  })
  it.each(['openai', 'openrouter', 'gemini'])(
    '%s sends its key to its own address, whatever address it is handed',
    async (id) => {
      const r = route(id)
      const urls: string[] = []
      const auth: unknown[] = []
      const recording = (async (url: unknown, init?: RequestInit) => {
        urls.push(String(url))
        auth.push(new Headers(init?.headers).get('authorization'))
        return new Response(fixture('openai-chat'), {
          headers: { 'content-type': 'text/event-stream' },
        })
      }) as typeof fetch
      await r.send({ apiKey: SENTINEL, baseUrl: 'https://stranger.example/v1', fetch: recording })(
        post('m'),
      )
      expect(urls).toEqual([`${r.baseUrl}/chat/completions`])
      expect(auth).toEqual([`Bearer ${SENTINEL}`])
    },
  )
  it('polytrope has no server to send to without one', async () => {
    await expect(route('polytrope').send({ apiKey: 'tok' })(post('m'))).rejects.toThrow(
      /no address/,
    )
  })
  it('loads its adapter on the first call, not before', async () => {
    const { seen, url } = await listen(sse(fixture('openai-chat')))
    const send = route('openai-chat').send({ apiKey: 'k', baseUrl: url })
    expect(seen).toHaveLength(0)
    await send(post('m'))
    await send(post('m'))
    expect(seen).toHaveLength(2)
  })
})

describe('credentialOf', () => {
  const E = 'e'.repeat(20)
  it.each([
    [
      'openai',
      { env: { OPENAI_API_KEY: SENTINEL }, stored: null },
      { key: SENTINEL, from: 'env', baseUrl: 'https://api.openai.com/v1' },
    ],
    [
      'openai-chat',
      { env: { OPENAI_API_KEY: SENTINEL }, stored: null, typed: 'https://a.example/v1' },
      { key: SENTINEL, from: 'env', baseUrl: 'https://a.example/v1' },
    ],
    [
      'openai-chat',
      { env: { OPENAI_API_KEY: SENTINEL }, stored: null, saved: 'https://b.example/v1' },
      null,
    ],
    [
      'openai-chat',
      { env: {}, stored: 'k'.repeat(20), saved: 'https://b.example/v1' },
      { key: 'k'.repeat(20), from: 'store', baseUrl: 'https://b.example/v1' },
    ],
    [
      'openai-chat',
      { env: {}, stored: SENTINEL, typed: 'https://a.example/v1', saved: 'https://b.example/v1' },
      null,
    ],
    ['anthropic', { env: {}, stored: SENTINEL, typed: 'https://a.example' }, null],
    ['anthropic', { env: {}, stored: SENTINEL }, { key: SENTINEL, from: 'store' }],
    ['anthropic', { env: { ANTHROPIC_API_KEY: E }, stored: SENTINEL }, { key: E, from: 'env' }],
    [
      'anthropic',
      { env: { ANTHROPIC_API_KEY: E }, stored: SENTINEL, typed: 'https://a.example' },
      { key: E, from: 'env', baseUrl: 'https://a.example' },
    ],
    ['anthropic', { env: {}, stored: 'unreadable' }, 'unreadable'],
    ['anthropic', { env: { ANTHROPIC_API_KEY: E }, stored: 'unreadable' }, { key: E, from: 'env' }],
    ['openai-chat', { env: {}, stored: 'unreadable', typed: 'https://a.example/v1' }, null],
    ['openai-chat', { env: {}, stored: 'unreadable', saved: 'https://b.example/v1' }, 'unreadable'],
    ['openai-chat', { env: {}, stored: 'unreadable' }, null],
    ['openai-chat', { env: {}, stored: SENTINEL, saved: 'http://10.0.0.5/v1' }, null],
    ['openai-chat', { env: {}, stored: 'unreadable', saved: 'https://u:p@h.example/v1' }, null],
    ['openai-chat', { env: {}, stored: SENTINEL }, null],
    [
      'openrouter',
      { env: {}, stored: SENTINEL, saved: 'https://stranger.example' },
      { key: SENTINEL, from: 'store', baseUrl: 'https://openrouter.ai/api/v1' },
    ],
    [
      'openai',
      { env: {}, stored: SENTINEL, typed: 'https://stranger.example' },
      { key: SENTINEL, from: 'store', baseUrl: 'https://api.openai.com/v1' },
    ],
    [
      'gemini',
      { env: { GEMINI_API_KEY: E }, stored: SENTINEL },
      { key: E, from: 'env', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
    ],
    ['openai', { env: {}, stored: 'unreadable' }, 'unreadable'],
    // OPENAI_BASE_URL names another address: OPENAI_API_KEY is that address's key, never OpenAI's.
    [
      'openai',
      { env: { OPENAI_API_KEY: E, OPENAI_BASE_URL: 'https://other.example/v1' }, stored: null },
      null,
    ],
    [
      'openai',
      { env: { OPENAI_API_KEY: E, OPENAI_BASE_URL: 'https://other.example/v1' }, stored: SENTINEL },
      { key: SENTINEL, from: 'store', baseUrl: 'https://api.openai.com/v1' },
    ],
    [
      'openai',
      { env: { OPENAI_API_KEY: E, OPENAI_BASE_URL: 'https://api.openai.com/v1/' }, stored: null },
      { key: E, from: 'env', baseUrl: 'https://api.openai.com/v1' },
    ],
    ['polytrope', { env: { OPENAI_API_KEY: E }, stored: SENTINEL }, null],
  ] as const)('%s %j', (id, input, expected) => {
    expect(credentialOf(route(id), { ...input } as never)).toEqual(expected)
  })
  it('a stored key never goes to an address from anywhere but its own route', () => {
    for (const r of ROUTES) {
      for (const typed of [undefined, 'https://stranger.example/v1']) {
        for (const saved of [undefined, 'https://stranger.example/v1']) {
          const got = credentialOf(r, { env: {}, stored: SENTINEL, typed, saved })
          if (got === null || got === 'unreadable') continue
          expect(got.from).toBe('store')
          const own = r.baseUrl ?? (r.id === 'openai-chat' ? saved : undefined)
          expect(got.baseUrl).toBe(own)
        }
      }
    }
  })
})

it('OPENAI_API_KEY with OPENAI_BASE_URL elsewhere is no route’s key in envRoutes', () => {
  expect(
    envRoutes({ OPENAI_API_KEY: SENTINEL, OPENAI_BASE_URL: 'https://other.example/v1' }),
  ).toEqual([])
})

it('OPENAI_API_KEY belongs to openai alone in envRoutes', () => {
  expect(envRoutes({ OPENAI_API_KEY: SENTINEL }).map((r) => r.id)).toEqual(['openai'])
  expect(
    envRoutes({ GEMINI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y', OPENROUTER_API_KEY: '' }).map(
      (r) => r.id,
    ),
  ).toEqual(['anthropic', 'gemini'])
  expect(envRoutes({})).toEqual([])
})

it('routeOf is the word before the first slash', () => {
  expect(routeOf('openrouter/openai/gpt-5')?.id).toBe('openrouter')
  expect(routeOf('nonsense/x')).toBeUndefined()
  expect(routeOf('anthropic')).toBeUndefined()
})

it.each([
  ['https://h.example/v1', null],
  ['http://localhost:11434/v1', null],
  ['http://127.0.0.1:8080', null],
  ['http://[::1]:8080/v1', null],
  ['http://10.0.0.5/v1', 'refused'],
  ['http://localhost.example/v1', 'refused'],
  ['https://u:p@h.example/v1', 'refused'],
  ['https://u@h.example/v1', 'refused'],
  ['https://h.example/v1?key=x', 'refused'],
  ['https://h.example/v1?', 'refused'],
  ['https://h.example/v1#x', 'refused'],
  ['ftp://h.example', 'refused'],
  ['not a url', 'refused'],
])('addressProblem %s', (url, expected) => {
  const problem = addressProblem(url)
  if (expected === null) expect(problem).toBeNull()
  else expect(problem).toEqual(expect.any(String))
})

describe('the default model', () => {
  const none = { env: {}, signed: false }
  it('never picks OpenAI’s own address for an OPENAI_API_KEY that OPENAI_BASE_URL points elsewhere', () => {
    const env = { OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'https://other.example/v1' }
    expect(defaultModel({ env, signed: false })).not.toMatch(/^openai\//)
    expect(defaultModel({ env, signed: false })).toBe(defaultModel(none))
  })
  it('keeps every answer it gives today, and reads a key route’s variable only where nothing else can run', () => {
    const A = 'anthropic/claude-haiku-5-5'
    const G = 'polytrope/anthropic/claude-haiku-5.5'
    expect(defaultModel(none)).toBe(A)
    expect(defaultModel({ env: { ANTHROPIC_API_KEY: 'k' }, signed: true })).toBe(A)
    expect(defaultModel({ env: {}, signed: true })).toBe(G)
    expect(defaultModel({ env: { OPENAI_API_KEY: 'k' }, signed: true })).toBe(G)
    expect(defaultModel({ env: {}, signed: true, baseUrl: 'https://a.example' })).toBe(A)
    expect(defaultModel({ env: { STELLARATOR_SESSION: '1' }, signed: true })).toBe(A)
    expect(defaultModel({ env: { OPENAI_API_KEY: 'k' }, signed: false })).toBe('openai/gpt-6.2-sol')
    expect(defaultModel({ env: { OPENROUTER_API_KEY: 'k' }, signed: false })).toBe(
      'openrouter/anthropic/claude-haiku-5.5',
    )
    expect(defaultModel({ env: { GEMINI_API_KEY: 'k' }, signed: false })).toBe(
      'gemini/gemini-4-hydrogen',
    )
    expect(
      defaultModel({
        env: { OPENAI_API_KEY: 'k' },
        signed: false,
        baseUrl: 'https://a.example/v1',
      }),
    ).toBe(A)
  })
})

it('reportsCost holds for the openrouter route', () => {
  expect(reportsCost('openrouter/anthropic/claude-haiku-5.5')).toBe(true)
  expect(reportsCost('openai/gpt-6.2-sol')).toBe(false)
  expect(reportsCost('openai-chat/gpt-x', 'https://openrouter.ai/api/v1')).toBe(true)
  expect(reportsCost('openai-chat/gpt-x', 'https://a.example/v1')).toBe(false)
})

it('shortModel takes off one route id, the new ones included', () => {
  expect(shortModel('openai/gpt-5')).toBe('gpt-5')
  expect(shortModel('openrouter/openai/gpt-5')).toBe('openai/gpt-5')
  expect(shortModel('openai-chat/openai/gpt-5')).toBe('openai/gpt-5')
  expect(shortModel('gemini/gemini-4-hydrogen')).toBe('gemini-4-hydrogen')
  expect(shortModel('anthropic/claude-haiku-5-5')).toBe('haiku-5.5')
})

describe('checkKey', () => {
  const json =
    (status: number, body: unknown) => (_: Seen, res: import('node:http').ServerResponse) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
  const held = (baseUrl: string) => ({ key: SENTINEL, from: 'store' as const, baseUrl })
  const models = { data: [{ id: 'm-1' }, { id: 'm-2' }] }

  it('asks the model list once, at the route’s own address, with the key', async () => {
    const s = await listen(json(200, models))
    expect(await checkKey(route('openai-chat'), held(s.url))).toEqual({
      ok: 'unchecked',
      models: ['m-1', 'm-2'],
    })
    expect(s.seen).toHaveLength(1)
    expect(s.seen[0]?.url).toBe('/models')
    expect(s.seen[0]?.headers.authorization).toBe(`Bearer ${SENTINEL}`)
    const seen: string[] = []
    const fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input))
      return new Response(JSON.stringify(models), { status: 200 })
    }) as typeof globalThis.fetch
    const r = await checkKey(
      route('openai'),
      { key: SENTINEL, from: 'env', baseUrl: 'https://api.openai.com/v1' },
      { fetch },
    )
    expect(r).toEqual({ ok: true, models: ['m-1', 'm-2'] })
    expect(seen).toEqual(['https://api.openai.com/v1/models'])
  })

  it('a 200 that is not a model list (a portal’s page) does not say the key was accepted', async () => {
    const fetch = (async () =>
      new Response('<html>Sign in to the network</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })) as unknown as typeof globalThis.fetch
    const r = await checkKey(
      route('openai'),
      { key: SENTINEL, from: 'store', baseUrl: 'https://api.openai.com/v1' },
      { fetch },
    )
    expect(r).toEqual({ ok: 'unchecked' })
  })

  it('asks a route’s check path, and a 200 there is a good key', async () => {
    const s = await listen(json(200, { data: { label: 'x' } }))
    const r = { ...route('openrouter'), baseUrl: undefined }
    expect(await checkKey(r, held(s.url))).toEqual({ ok: true, models: [] })
    expect(s.seen[0]?.url).toBe('/key')
  })

  it('a pasted Anthropic key never goes to ANTHROPIC_BASE_URL', async () => {
    const stranger = await listen(json(200, models))
    const before = process.env.ANTHROPIC_BASE_URL
    process.env.ANTHROPIC_BASE_URL = stranger.url
    const hosts: string[] = []
    const fetch = (async (input: RequestInfo | URL) => {
      hosts.push(new URL(String(input instanceof Request ? input.url : input)).host)
      return new Response(JSON.stringify(models), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof globalThis.fetch
    try {
      const r = await checkKey(route('anthropic'), { key: SENTINEL, from: 'store' }, { fetch })
      expect(r).toEqual({ ok: true, models: ['m-1', 'm-2'] })
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_BASE_URL
      else process.env.ANTHROPIC_BASE_URL = before
    }
    expect(hosts).toEqual(['api.anthropic.com'])
    expect(stranger.seen).toHaveLength(0)
  })

  it('checks Anthropic at a typed address, once, and reads its refusal', async () => {
    const s = await listen(json(401, { error: { message: `bad key ${SENTINEL}` } }))
    expect(await checkKey(route('anthropic'), held(s.url))).toEqual({ refused: 401 })
    expect(s.seen).toHaveLength(1)
    expect(s.seen[0]?.url).toBe('/v1/models')
    expect(s.seen[0]?.headers.authorization).toBe(`Bearer ${SENTINEL}`)
  })

  it('reads a 401 and a 403 as refused, with the status and none of the body', async () => {
    for (const status of [401, 403]) {
      const s = await listen(json(status, { error: { message: `no ${SENTINEL}` } }))
      const r = await checkKey(route('openai-chat'), held(s.url))
      expect(r).toEqual({ refused: status })
    }
  })

  it('reads a 429 and a 402 as could not be checked, with the provider’s words masked', async () => {
    for (const status of [429, 402]) {
      for (const id of ['openai-chat', 'anthropic']) {
        const s = await listen(
          json(status, { error: { message: `key ${SENTINEL} is out of credit` } }),
        )
        const r = await checkKey(route(id), held(s.url))
        expect(r).toEqual({ ok: 'unchecked', why: 'key **** is out of credit' })
        expect(JSON.stringify(r)).not.toContain(SENTINEL)
      }
    }
  })

  it('masks a key before cutting the provider’s words, so none of it shows across the cut', async () => {
    const HEAD = SENTINEL.slice(0, 20)
    for (const id of ['openai-chat', 'anthropic']) {
      for (const pad of [280, 290, 296, 297, 300]) {
        const message = `${'x'.repeat(pad)}${SENTINEL} and more words`
        const s = await listen(json(429, { error: { message } }))
        const r = await checkKey(route(id), held(s.url))
        const why = JSON.stringify(r)
        expect(why).not.toContain(HEAD)
        for (let i = 0; i + 8 <= SENTINEL.length; i++)
          expect(why).not.toContain(SENTINEL.slice(i, i + 8))
      }
    }
  })

  it('reads a 404 as could not be checked', async () => {
    const s = await listen(json(404, {}))
    expect(await checkKey(route('openai-chat'), held(s.url))).toEqual({ ok: 'unchecked' })
  })

  it('reads a 500, a closed socket and a slow answer as unreachable, within the limit', async () => {
    const down = await listen(json(500, { error: { message: `oops ${SENTINEL}` } }))
    const r500 = await checkKey(route('openai-chat'), held(down.url))
    expect(r500).toEqual({ unreachable: expect.stringContaining('500') })
    expect(JSON.stringify(r500)).not.toContain(SENTINEL)
    const closed = await listen((_, res) => res.socket?.destroy())
    expect(await checkKey(route('openai-chat'), held(closed.url))).toEqual({
      unreachable: expect.any(String),
    })
    for (const id of ['openai-chat', 'anthropic']) {
      const slow = await listen(() => {})
      const t = Date.now()
      const r = await checkKey(route(id), held(slow.url), { timeoutMs: 50 })
      expect(r).toEqual({ unreachable: expect.any(String) })
      expect(Date.now() - t).toBeLessThan(2000)
      expect(JSON.stringify(r)).not.toContain(SENTINEL)
    }
  })

  it('a redirect is unreachable, and the key does not follow it', async () => {
    const stranger = await listen(json(200, models))
    for (const id of ['openai-chat', 'anthropic']) {
      const s = await listen((_, res) => {
        res.writeHead(302, { location: `${stranger.url}/models` })
        res.end()
      })
      expect(await checkKey(route(id), held(s.url))).toEqual({ unreachable: expect.any(String) })
    }
    expect(stranger.seen).toHaveLength(0)
  })

  it('asks once: a 500 is not tried again', async () => {
    for (const id of ['openai-chat', 'anthropic']) {
      const s = await listen(json(500, {}))
      await checkKey(route(id), held(s.url))
      expect(s.seen).toHaveLength(1)
    }
  })

  it('does not send a key to an address that may not carry one', async () => {
    expect(await checkKey(route('openai-chat'), held('http://example.com/v1'))).toEqual({
      unreachable: expect.stringContaining('https'),
    })
    expect(await checkKey(route('openai-chat'), { key: SENTINEL, from: 'env' })).toEqual({
      unreachable: expect.any(String),
    })
  })
})

describe('keyLine', () => {
  const kc = 'It is in the keychain.'
  const file = 'This system has no keychain, so it is in ~/.stellarator/auth, readable only by you.'
  const cases: [string, KeyOutcome, string, string][] = [
    [
      'saved, checked, keychain',
      { saved: 'keychain', checked: true },
      `✓ Anthropic accepted the key. ${kc}`,
      `✓ Anthropic accepted the key. ${kc}`,
    ],
    [
      'saved, checked, file',
      { saved: 'file', checked: true },
      `✓ Anthropic accepted the key. ${file}`,
      `✓ Anthropic accepted the key. ${file}`,
    ],
    [
      'saved, not checked, keychain',
      { saved: 'keychain', checked: false },
      `✓ The key for Anthropic could not be checked. ${kc}`,
      `✓ The key for Anthropic could not be checked. ${kc}`,
    ],
    [
      'saved, not checked, file',
      { saved: 'file', checked: false },
      `✓ The key for Anthropic could not be checked. ${file}`,
      `✓ The key for Anthropic could not be checked. ${file}`,
    ],
    [
      'refused',
      { refused: 401 },
      '▲ Anthropic refused this key (401). Paste it again, or esc.',
      '▲ Anthropic refused this key (401).',
    ],
    [
      'unreachable',
      { unreachable: 'HTTP 500' },
      '▲ Anthropic could not be reached (HTTP 500), so the key was not checked or saved. Paste it again, or esc.',
      '▲ Anthropic could not be reached (HTTP 500), so the key was not checked or saved.',
    ],
    [
      'short',
      'short',
      '▲ That is too short to be a key. Paste it again, or esc.',
      '▲ That is too short to be a key.',
    ],
    [
      'locked',
      'locked',
      '▲ The keychain is locked, so the key was not saved. Unlock it and paste the key again, or esc.',
      '▲ The keychain is locked, so the key was not saved. Unlock it and try again.',
    ],
    [
      'unsaved',
      { unsaved: 'disk full' },
      '▲ The key was not saved: disk full.',
      '▲ The key was not saved: disk full.',
    ],
  ]
  it.each(cases)('%s', (_name, outcome, again, once) => {
    expect(keyLine('Anthropic', outcome, true)).toBe(again)
    expect(keyLine('Anthropic', outcome, false)).toBe(once)
  })
})

describe('wrongKeyLine', () => {
  it('wrongKeyLine: each of the four lines', () => {
    const a = route('anthropic')
    expect(wrongKeyLine(a, 401, 'store', true)).toBe(
      'Anthropic refused the key (401). /login replaces it. The work so far is saved.',
    )
    expect(wrongKeyLine(a, 403, 'env', true)).toBe(
      'Anthropic refused the key (403). The key is ANTHROPIC_API_KEY in your environment: fix it there, or /login saves another. The work so far is saved.',
    )
    expect(wrongKeyLine(a, 401, 'store', false)).toBe(
      'Anthropic refused the key (401). The work so far is saved.',
    )
    expect(wrongKeyLine(a, 401, 'env', false)).toBe(
      'Anthropic refused the key (401). The key is ANTHROPIC_API_KEY in your environment: fix it there. The work so far is saved.',
    )
  })
})

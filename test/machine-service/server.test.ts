import { createServer, type Server } from 'node:http'
import { randomBytes } from '@noble/hashes/utils.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { machineServer } from '../../src/machine-service/server'
import { newId, toBase64 } from '../../src/machines'
import { PolytropeError } from '../../src/polytrope/api'

const key = () => toBase64(randomBytes(32))
const mac = () => toBase64(randomBytes(64))

let server: Server | undefined
const seen: { method?: string; url?: string; auth?: string; body: unknown }[] = []
let reply: (res: import('node:http').ServerResponse) => void = (res) => res.writeHead(204).end()

async function up() {
  seen.length = 0
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString()
      seen.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: text ? JSON.parse(text) : undefined,
      })
      reply(res)
    })
  })
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r))
  const { port } = server.address() as { port: number }
  return `http://127.0.0.1:${port}`
}
const json = (res: import('node:http').ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))

afterEach(async () => {
  reply = (res) => res.writeHead(204).end()
  server?.closeAllConnections()
  await new Promise((r) => server?.close(r))
  server = undefined
})

describe('machineServer', () => {
  it('sends exactly the body and nothing beside it', async () => {
    const m = machineServer({ server: await up(), token: async () => 'tok' })
    const body = { round: 1, yb: key(), tb: mac() }
    await m.answer(newId(), body)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.auth).toBe('Bearer tok')
    expect(Object.keys(seen[0]?.body as object).sort()).toEqual(['round', 'tb', 'yb'])
    expect(seen[0]?.body).toEqual(body)
  })

  it('a body that holds a secret is refused before any request', async () => {
    const m = machineServer({ server: await up(), token: async () => 'tok' })
    const id = newId()
    const refused = [
      () => m.answer(id, { round: 1, yb: key(), tb: mac(), keys: 'x' } as never),
      () => m.rekey({ generation: 2, proofs: [], letters: [], accountKey: key() } as never),
      () =>
        m.begin({
          id,
          device: { id: newId(), name: 'm', system: 'linux' },
          ya: key(),
          claimHash: key(),
          scalar: key(),
        } as never),
      () => m.share(id, { round: 2, ya: key(), scalar: key() } as never),
      () => m.ring({ running: 1, waiting: 0, text: 'hi' } as never),
    ]
    for (const run of refused) await expect(run()).rejects.toThrow()
    expect(seen).toEqual([])
  })

  it('an answer that does not parse is an error, not a guess', async () => {
    const m = machineServer({ server: await up(), token: async () => 'tok' })
    reply = (res) => json(res, 200, { generation: 'one', devices: [] })
    await expect(m.directory()).rejects.toMatchObject({ code: 'bad_answer' })
    reply = (res) => json(res, 200, { pairings: [{ id: 'nope' }] })
    await expect(m.pairings()).rejects.toBeInstanceOf(PolytropeError)
    reply = (res) => json(res, 200, { delivered: 'yes' })
    await expect(m.post(randomBytes(60))).rejects.toMatchObject({ code: 'bad_answer' })
    reply = (res) => json(res, 200, { delivered: true })
    expect(await m.post(randomBytes(60))).toBe(true)
  })

  it('unwraps the lists and reads the routes it names', async () => {
    const m = machineServer({ server: await up(), token: async () => 'tok' })
    reply = (res) => json(res, 200, { pairings: [] })
    expect(await m.pairings()).toEqual([])
    reply = (res) => json(res, 200, { letters: [] })
    expect(await m.letters()).toEqual([])
    const id = newId()
    await m.claim(id, key())
    await m.remove(id)
    await m.letterRead(3)
    await m.cancel(id)
    await m.ring({ running: 1, waiting: 2 })
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /v1/machines/pairings',
      'GET /v1/machines/letters',
      `POST /v1/machines/devices/${id}/claim`,
      `DELETE /v1/machines/devices/${id}`,
      'DELETE /v1/machines/letters/3',
      `DELETE /v1/machines/pairings/${id}`,
      'POST /v1/machines/doorbell',
    ])
  })

  it('says the stream is open, reads frame, directory and replaced from it and yields a ping, not a frame', async () => {
    const m = machineServer({ server: await up(), token: async () => 'tok' })
    const frame = randomBytes(80)
    reply = (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': ping\n\n')
      res.write(`event: frame\ndata: ${toBase64(frame)}\n\n`)
      res.write('event: directory\ndata: {}\n\n')
      res.write('event: other\ndata: {}\n\n')
      res.end('event: replaced\ndata: {}\n\n')
    }
    const got: unknown[] = []
    for await (const e of m.stream(new AbortController().signal)) got.push(e)
    expect(got).toEqual([
      { event: 'open' },
      { event: 'ping' },
      { event: 'frame', frame },
      { event: 'directory' },
      { event: 'replaced' },
    ])
  })

  it('a frame that is not base64 ends the stream with an error', async () => {
    const m = machineServer({ server: await up(), token: async () => 'tok' })
    reply = (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('event: frame\ndata: !!\n\n')
    }
    const run = async () => {
      for await (const _ of m.stream(new AbortController().signal));
    }
    await expect(run()).rejects.toMatchObject({ code: 'bad_answer' })
  })

  it('the stream ends when its signal aborts, even if the aborted fetch leaves a read waiting', async () => {
    // A body that the fetch's abort does not reach: one comment, then nothing, for ever.
    vi.stubGlobal('fetch', async () => {
      const body = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(new TextEncoder().encode(': hi\n\n')),
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      const m = machineServer({ server: await up(), token: async () => 'tok' })
      const ctl = new AbortController()
      const got: string[] = []
      const ended = (async () => {
        for await (const e of m.stream(ctl.signal)) {
          got.push(e.event)
          if (e.event === 'ping') ctl.abort()
        }
        return 'ended'
      })()
      const late = new Promise((r) => setTimeout(() => r('still reading'), 1000))
      expect(await Promise.race([ended, late])).toBe('ended')
      expect(got).toEqual(['open', 'ping'])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('a refused stream throws what call throws', async () => {
    const m = machineServer({ server: await up(), token: async () => 'tok' })
    reply = (res) => {
      res.setHeader('retry-after', '4')
      json(res, 429, { error: { code: 'link_rate_limited', message: 'Slow.' } })
    }
    const run = async () => {
      for await (const _ of m.stream(new AbortController().signal));
    }
    await expect(run()).rejects.toMatchObject({ status: 429, retryAfterS: 4 })
  })

  it('with no token it asks nothing', async () => {
    const m = machineServer({ server: await up(), token: async () => undefined })
    const out = { status: 401, code: 'signed_out' }
    await expect(m.directory()).rejects.toMatchObject(out)
    await expect(m.ring({ running: 0, waiting: 0 })).rejects.toMatchObject(out)
    await expect(m.post(randomBytes(60))).rejects.toMatchObject(out)
    const run = async () => {
      for await (const _ of m.stream(new AbortController().signal));
    }
    await expect(run()).rejects.toMatchObject(out)
    expect(seen).toEqual([])
  })
})

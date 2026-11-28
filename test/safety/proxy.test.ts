import { mkdtempSync, rmSync, statSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ProxyServer, startProxy } from '../../src/safety/proxy.js'

// Names the tests make up, resolved without a DNS server; every other name goes to the real resolver.
// 'hang' never answers. Addresses in `interfaces` are added to this machine's own.
const names = vi.hoisted(() => ({
  table: new Map<string, string[] | 'hang'>(),
  looked: [] as string[],
  interfaces: [] as string[],
}))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  const networkInterfaces = () => ({
    ...actual.networkInterfaces(),
    test0: names.interfaces.map((address) => ({ address })),
  })
  return { ...actual, default: { ...actual, networkInterfaces }, networkInterfaces }
})
vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  const lookup = async (host: string, o: { all: true }) => {
    names.looked.push(host)
    const next = names.table.get(host)
    if (!next) return actual.lookup(host, o)
    if (next === 'hang') return new Promise<never>(() => {})
    return next.map((address) => ({ address, family: net.isIP(address) }))
  }
  return { ...actual, default: { ...actual, lookup }, lookup }
})

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  while (closers.length) await closers.pop()?.()
})

function closeServer(s: net.Server, sockets: Set<net.Socket>): () => Promise<void> {
  return () =>
    new Promise((res) => {
      for (const c of sockets) c.destroy()
      s.close(() => res())
    })
}

interface Upstream {
  port: number
  seen: http.IncomingMessage[]
  connections: number
}

async function httpUpstream(): Promise<Upstream> {
  const up: Upstream = { port: 0, seen: [], connections: 0 }
  const sockets = new Set<net.Socket>()
  const s = http.createServer((req, res) => {
    up.seen.push(req)
    res.end(`hello ${req.method} ${req.url}`)
  })
  s.on('connection', (c) => {
    up.connections++
    sockets.add(c)
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  up.port = (s.address() as net.AddressInfo).port
  closers.push(closeServer(s, sockets))
  return up
}

async function echoUpstream(): Promise<Upstream> {
  const up: Upstream = { port: 0, seen: [], connections: 0 }
  const sockets = new Set<net.Socket>()
  const s = net.createServer((c) => {
    up.connections++
    sockets.add(c)
    c.on('error', () => {})
    c.pipe(c)
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  up.port = (s.address() as net.AddressInfo).port
  closers.push(closeServer(s, sockets))
  return up
}

const auth = (p: ProxyServer, token = p.token) =>
  `Basic ${Buffer.from(`stellarator:${token}`).toString('base64')}`

/** Sends one raw CONNECT and resolves with the status line and what follows; the socket stays open. */
function rawConnect(
  proxy: ProxyServer,
  target: string,
  header?: string,
): Promise<{ sock: net.Socket; head: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxy.port as number, '127.0.0.1')
    closers.push(async () => void sock.destroy())
    sock.once('error', reject)
    sock.write(
      `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${header === undefined ? '' : `Proxy-Authorization: ${header}\r\n`}\r\n`,
    )
    let buf = ''
    const onData = (d: Buffer) => {
      buf += d.toString()
      if (buf.includes('\r\n\r\n')) {
        sock.off('data', onData)
        resolve({ sock, head: buf })
      }
    }
    sock.on('data', onData)
  })
}

function get(
  proxy: ProxyServer,
  path: string,
  headers: Record<string, string> = {},
  method = 'GET',
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxy.port,
        method,
        path,
        headers: { connection: 'close', ...headers },
      },
      (res) => {
        let body = ''
        res.on('data', (d) => {
          body += d
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

describe('startProxy', () => {
  let proxy: ProxyServer
  let asked: Array<[string, number]>
  let verdict: (host: string) => boolean

  beforeEach(async () => {
    asked = []
    verdict = () => true
    proxy = await startProxy({
      listen: { port: 0 },
      allow: async (h, p) => {
        asked.push([h, p])
        return verdict(h)
      },
    })
    closers.push(() => proxy.close())
  })

  it('has a 48-hex token and a port', () => {
    expect(proxy.token).toMatch(/^[0-9a-f]{48}$/)
    expect(proxy.port).toBeGreaterThan(0)
  })

  it('answers 407 without a token and with a wrong one', async () => {
    const up = await httpUpstream()
    const url = `http://127.0.0.1:${up.port}/x`
    for (const headers of [{}, { 'proxy-authorization': auth(proxy, 'nope') }]) {
      const r = await get(proxy, url, headers)
      expect(r.status).toBe(407)
      expect(r.headers['proxy-authenticate']).toBe('Basic realm="stellarator"')
    }
    const c = await rawConnect(proxy, `127.0.0.1:${up.port}`)
    expect(c.head).toMatch(/^HTTP\/1.1 407/)
    expect(up.connections).toBe(0)
    expect(asked).toEqual([])
  })

  it('tunnels CONNECT to an allowed host and round-trips bytes', async () => {
    const echo = await echoUpstream()
    const { sock, head } = await rawConnect(proxy, `127.0.0.1:${echo.port}`, auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 200 Connection Established/)
    const got = new Promise<string>((r) => sock.once('data', (d) => r(d.toString())))
    sock.write('ping')
    expect(await got).toBe('ping')
    expect(asked).toEqual([['127.0.0.1', echo.port]])
  })

  it('answers 403 for a refused CONNECT and the upstream sees nothing', async () => {
    const echo = await echoUpstream()
    verdict = () => false
    const { head } = await rawConnect(proxy, `127.0.0.1:${echo.port}`, auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 403/)
    expect(head).toContain('Stellarator: 127.0.0.1 is not allowed for this project.')
    expect(echo.connections).toBe(0)
  })

  it('answers 403, not 502, for a refused name that does not resolve', async () => {
    verdict = () => false
    const { head } = await rawConnect(proxy, 'no-such-name.invalid:443', auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 403/)
    expect(head).toContain('no-such-name.invalid is not allowed')
  })

  it('answers 502 when an allowed host cannot be reached', async () => {
    const closed = await echoUpstream()
    await closers.pop()?.()
    const { head } = await rawConnect(proxy, `127.0.0.1:${closed.port}`, auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 502/)
  })

  it('forwards an absolute-form request without Proxy-* headers', async () => {
    const up = await httpUpstream()
    const r = await get(
      proxy,
      `http://127.0.0.1:${up.port}/a/b?c=1`,
      { 'proxy-authorization': auth(proxy), 'proxy-connection': 'keep-alive', 'x-keep': 'yes' },
      'POST',
    )
    expect(r.status).toBe(200)
    expect(r.body).toBe('hello POST /a/b?c=1')
    expect(up.seen).toHaveLength(1)
    expect(up.seen[0].headers['proxy-authorization']).toBeUndefined()
    expect(up.seen[0].headers['proxy-connection']).toBeUndefined()
    expect(up.seen[0].headers['x-keep']).toBe('yes')
  })

  it('answers 403 for a refused absolute-form request', async () => {
    const up = await httpUpstream()
    verdict = () => false
    const r = await get(proxy, `http://127.0.0.1:${up.port}/`, {
      'proxy-authorization': auth(proxy),
    })
    expect(r.status).toBe(403)
    expect(r.body).toBe('Stellarator: 127.0.0.1 is not allowed for this project.')
    expect(up.connections).toBe(0)
  })

  it('answers 400 for a request that is not absolute-form', async () => {
    const r = await get(proxy, '/just/a/path', { 'proxy-authorization': auth(proxy) })
    expect(r.status).toBe(400)
    expect(asked).toEqual([])
  })

  it('answers 400 for a bad port or target', async () => {
    for (const t of [
      'example.com:0',
      'example.com:65536',
      'example.com',
      ':80',
      'example.com:80x',
    ]) {
      const { head } = await rawConnect(proxy, t, auth(proxy))
      expect(head, t).toMatch(/^HTTP\/1.1 400/)
    }
    const r = await get(proxy, 'http://example.com:70000/', { 'proxy-authorization': auth(proxy) })
    expect(r.status).toBe(400)
    expect(asked).toEqual([])
  })

  it('hands allow a normalised host', async () => {
    verdict = () => false
    await rawConnect(proxy, 'LocalHost.:8080', auth(proxy))
    await rawConnect(proxy, '[::1]:443', auth(proxy))
    await get(proxy, 'http://LocalHost.:81/x', { 'proxy-authorization': auth(proxy) })
    await get(proxy, 'http://[::1]/x', { 'proxy-authorization': auth(proxy) })
    expect(asked).toEqual([
      ['localhost', 8080],
      ['::1', 443],
      ['localhost', 81],
      ['::1', 80],
    ])
  })

  it('refuses when allow throws', async () => {
    const p = await startProxy({
      listen: { port: 0 },
      allow: async () => {
        throw new Error('boom')
      },
    })
    closers.push(() => p.close())
    const { head } = await rawConnect(p, 'localhost:1', auth(p))
    expect(head).toMatch(/^HTTP\/1.1 403/)
  })

  it('sends the checked host as Host, not the client one', async () => {
    const up = await httpUpstream()
    await get(proxy, `http://127.0.0.1:${up.port}/h`, {
      'proxy-authorization': auth(proxy),
      host: 'evil.example',
    })
    expect(up.seen[0].headers.host).toBe(`127.0.0.1:${up.port}`)
  })

  it('drops hop-by-hop headers from the upstream response', async () => {
    const sockets = new Set<net.Socket>()
    const s = http.createServer((_req, res) => {
      res.writeHead(200, { 'keep-alive': 'timeout=5', 'proxy-authenticate': 'x', 'x-ok': '1' })
      res.end('ok')
    })
    s.on('connection', (c) => sockets.add(c))
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    closers.push(closeServer(s, sockets))
    const r = await get(proxy, `http://127.0.0.1:${(s.address() as net.AddressInfo).port}/`, {
      'proxy-authorization': auth(proxy),
    })
    expect(r.headers['x-ok']).toBe('1')
    expect(r.headers['keep-alive']).toBeUndefined()
    expect(r.headers['proxy-authenticate']).toBeUndefined()
  })

  it('reads CONNECT targets the way a URL is read', async () => {
    verdict = () => false
    await rawConnect(proxy, '2130706433:80', auth(proxy))
    await rawConnect(proxy, '0x7f.1:81', auth(proxy))
    await rawConnect(proxy, '127.1:82', auth(proxy))
    await rawConnect(proxy, '[0:0:0:0:0:0:0:1]:83', auth(proxy))
    expect(asked).toEqual([
      ['127.0.0.1', 80],
      ['127.0.0.1', 81],
      ['127.0.0.1', 82],
      ['::1', 83],
    ])
    for (const t of [
      'a@b:80',
      'evil.com/x:80',
      'evil.com:80/x',
      'evil.com:80?q',
      'evil.com:80#f',
    ]) {
      const { head } = await rawConnect(proxy, t, auth(proxy))
      expect(head, t).toMatch(/^HTTP\/1.1 400/)
    }
    expect(asked).toHaveLength(4)
  })

  it('close() ends open tunnels and stops listening', async () => {
    const echo = await echoUpstream()
    const { sock } = await rawConnect(proxy, `127.0.0.1:${echo.port}`, auth(proxy))
    const ended = new Promise<void>((r) => sock.once('close', () => r()))
    await proxy.close()
    await ended
    await expect(
      new Promise((res, rej) =>
        net
          .connect(proxy.port as number, '127.0.0.1')
          .once('connect', res)
          .once('error', rej),
      ),
    ).rejects.toThrow()
  })
})

describe('addresses on this machine or its local network', () => {
  let proxy: ProxyServer
  /** host, port, and the local addresses allow was told of (none: a public host). */
  let asked: Array<[string, number, string[]]>
  /** Whether the person allowed it as a public host, and as a local address. */
  let verdict: { public: boolean; local: boolean }

  beforeEach(async () => {
    asked = []
    names.table.clear()
    names.looked.length = 0
    names.interfaces.length = 0
    verdict = { public: true, local: false }
    proxy = await startProxy({
      listen: { port: 0 },
      allow: async (h, p, local) => {
        asked.push([h, p, [...local]])
        return local.length > 0 ? verdict.local : verdict.public
      },
    })
    closers.push(() => proxy.close())
  })

  it('refuses a loopback literal that was allowed only as a public host, on both paths', async () => {
    const echo = await echoUpstream()
    const { head } = await rawConnect(proxy, `127.0.0.1:${echo.port}`, auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 403/)
    const up = await httpUpstream()
    const r = await get(proxy, `http://127.0.0.1:${up.port}/`, {
      'proxy-authorization': auth(proxy),
    })
    expect(r.status).toBe(403)
    expect(echo.connections + up.connections).toBe(0)
    expect(asked).toEqual([
      ['127.0.0.1', echo.port, ['127.0.0.1']],
      ['127.0.0.1', up.port, ['127.0.0.1']],
    ])
    expect(names.looked).toEqual([])
  })

  it('asks as a local address for every non-public range, v4, v6 and v4 inside v6', async () => {
    verdict = { public: false, local: false }
    const local = [
      '0.0.0.0',
      '127.0.0.2',
      '10.1.2.3',
      '100.64.0.1',
      '169.254.1.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '192.0.0.8',
      '192.0.2.2',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '255.255.255.255',
      '[::]',
      '[::1]',
      '[fe80::1]',
      '[fd00::1]',
      '[ff02::1]',
      '[100::1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:8.8.8.8]',
      '[::ffff:0:808:808]',
      '[64:ff9b::7f00:1]',
      '[::127.0.0.1]',
      '[2002:7f00:1::]',
      '[2002::1]',
      '[2001:0:4136:e378:8000:63bf:80ff:fffe]',
      '[2001:0:a00:1:8000:63bf:f7f7:f7f7]',
    ]
    const public_ = [
      '8.8.8.8',
      '172.32.0.1',
      '100.128.0.1',
      '[2606:4700::1111]',
      '[64:ff9b::808:808]',
      '[2002:808:808::1]',
      '[2001:0:4136:e378:8000:63bf:f7f7:f7f7]',
    ]
    for (const t of [...local, ...public_]) await rawConnect(proxy, `${t}:443`, auth(proxy))
    expect(asked.map(([, , l]) => l.length > 0)).toEqual([
      ...local.map(() => true),
      ...public_.map(() => false),
    ])
    expect(names.looked).toEqual([])
  })

  it("counts this machine's own interface addresses as local, read at each check", async () => {
    verdict = { public: true, local: false }
    await rawConnect(proxy, '8.8.4.4:443', auth(proxy))
    names.interfaces.push('8.8.4.4')
    const { head } = await rawConnect(proxy, '8.8.4.4:443', auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 403/)
    expect(asked.map(([, , l]) => l)).toEqual([[], ['8.8.4.4']])
  })

  it("does not reach a service on 0.0.0.0 through this machine's own address on a public card", async () => {
    const own = Object.values(networkInterfaces())
      .flat()
      .filter((i) => i && !i.internal && i.family === 'IPv4')
      .map((i) => i?.address as string)
    expect(own.length, 'this machine has a non-loopback IPv4 address').toBeGreaterThan(0)
    const sockets = new Set<net.Socket>()
    let reached = 0
    const s = net.createServer((c) => {
      reached++
      sockets.add(c)
      c.end()
    })
    await new Promise<void>((r) => s.listen(0, '0.0.0.0', r))
    closers.push(closeServer(s, sockets))
    const { port } = s.address() as net.AddressInfo
    for (const address of own) {
      const { head } = await rawConnect(proxy, `${address}:${port}`, auth(proxy))
      expect(head, address).toMatch(/^HTTP\/1.1 403/)
    }
    expect(reached).toBe(0)
  })

  it('refuses cloud metadata outright, in every form, without asking', async () => {
    verdict = { public: true, local: true }
    for (const t of [
      '169.254.169.254',
      '169.254.170.2',
      '100.100.100.200',
      '168.63.129.16',
      '[fd00:ec2::254]',
      '[::ffff:169.254.169.254]',
      '[64:ff9b::a9fe:a9fe]',
      '[2002:a9fe:a9fe::]',
    ]) {
      const { head } = await rawConnect(proxy, `${t}:80`, auth(proxy))
      expect(head, t).toMatch(/^HTTP\/1.1 403/)
      expect(head, t).toContain('cloud metadata')
    }
    expect(asked).toEqual([])
    names.table.set('metadata.google.internal', ['169.254.169.254'])
    const r = await get(proxy, 'http://metadata.google.internal/computeMetadata/v1/', {
      'proxy-authorization': auth(proxy),
    })
    expect(r.status).toBe(403)
    expect(asked).toEqual([['metadata.google.internal', 80, []]])
  })

  it('refuses an allowed name that resolves to a local address, and never connects', async () => {
    const echo = await echoUpstream()
    const up = await httpUpstream()
    names.table.set('docs.attacker.dev', ['93.184.216.34', '127.0.0.1'])
    const { head } = await rawConnect(proxy, `docs.attacker.dev:${echo.port}`, auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 403/)
    expect(head).toContain('docs.attacker.dev is an address on this machine or its local network')
    const r = await get(proxy, `http://docs.attacker.dev:${up.port}/`, {
      'proxy-authorization': auth(proxy),
    })
    expect(r.status).toBe(403)
    expect(echo.connections + up.connections).toBe(0)
    expect(asked).toEqual([
      ['docs.attacker.dev', echo.port, []],
      ['docs.attacker.dev', echo.port, ['127.0.0.1']],
      ['docs.attacker.dev', up.port, []],
      ['docs.attacker.dev', up.port, ['127.0.0.1']],
    ])
  })

  it('never looks up a name allow refused', async () => {
    verdict = { public: false, local: true }
    names.table.set('refused.example', ['127.0.0.1'])
    const { head } = await rawConnect(proxy, 'refused.example:443', auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 403/)
    expect(names.looked).toEqual([])
  })

  it('connects to the address it checked, without a second lookup, when the person allowed it as local', async () => {
    verdict = { public: true, local: true }
    const echo = await echoUpstream()
    const up = await httpUpstream()
    names.table.set('dev.example', ['127.0.0.1'])
    const { sock, head } = await rawConnect(proxy, `dev.example:${echo.port}`, auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 200/)
    const got = new Promise<string>((r) => sock.once('data', (d) => r(d.toString())))
    sock.write('ping')
    expect(await got).toBe('ping')
    const r = await get(proxy, `http://dev.example:${up.port}/x`, {
      'proxy-authorization': auth(proxy),
    })
    expect(r).toMatchObject({ status: 200, body: 'hello GET /x' })
    expect(up.seen[0].headers.host).toBe(`dev.example:${up.port}`)
    // One lookup per request, by the proxy; a second (by net or http) would fail: the name is not in DNS.
    expect(names.looked).toEqual(['dev.example', 'dev.example'])
  })

  it('tries each checked address in order', async () => {
    verdict = { public: true, local: true }
    const echo = await echoUpstream()
    const up = await httpUpstream()
    // Nothing listens on ::1 at those ports. (Not 127.0.0.3: only Linux answers for the whole of 127/8; on
    // macOS a connection there waits until it times out.)
    names.table.set('two.example', ['::1', '127.0.0.1'])
    const { head } = await rawConnect(proxy, `two.example:${echo.port}`, auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 200/)
    const r = await get(proxy, `http://two.example:${up.port}/y`, {
      'proxy-authorization': auth(proxy),
    })
    expect(r).toMatchObject({ status: 200, body: 'hello GET /y' })
    expect(asked.filter(([, , l]) => l.length).map(([, , l]) => l)).toEqual([
      ['::1', '127.0.0.1'],
      ['::1', '127.0.0.1'],
    ])
  })

  it('connects localhost names to 127.0.0.1 and ::1 with no lookup, as local', async () => {
    verdict = { public: true, local: false }
    await rawConnect(proxy, 'localhost:3000', auth(proxy))
    await rawConnect(proxy, 'app.localhost:3000', auth(proxy))
    expect(asked).toEqual([
      ['localhost', 3000, ['127.0.0.1', '::1']],
      ['app.localhost', 3000, ['127.0.0.1', '::1']],
    ])
    verdict = { public: true, local: true }
    const echo = await echoUpstream()
    const { head } = await rawConnect(proxy, `app.localhost:${echo.port}`, auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 200/)
    expect(names.looked).toEqual([])
  })

  it('answers 502 for an allowed name that does not resolve, or not within 5 seconds', async () => {
    const { head } = await rawConnect(proxy, 'no-such-name.invalid:443', auth(proxy))
    expect(head).toMatch(/^HTTP\/1.1 502/)
    names.table.set('slow.example', 'hang')
    const started = Date.now()
    const slow = await rawConnect(proxy, 'slow.example:443', auth(proxy))
    expect(slow.head).toMatch(/^HTTP\/1.1 502/)
    expect(Date.now() - started).toBeGreaterThanOrEqual(4900)
  }, 10_000)
})

describe('startProxy on a Unix socket', () => {
  it('listens with mode 0600 and answers over it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stl-proxy-'))
    closers.push(async () => rmSync(dir, { recursive: true, force: true }))
    const up = await httpUpstream()
    const path = join(dir, 'p.sock')
    const proxy = await startProxy({ listen: { path }, allow: async () => true })
    closers.push(() => proxy.close())
    expect(proxy.socketPath).toBe(path)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const r = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          socketPath: path,
          path: `http://127.0.0.1:${up.port}/u`,
          headers: { 'proxy-authorization': auth(proxy), connection: 'close' },
        },
        (res) => {
          let body = ''
          res.on('data', (d) => {
            body += d
          })
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(r).toEqual({ status: 200, body: 'hello GET /u' })
  })
})

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { chmodSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { networkInterfaces } from 'node:os'

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade'])

/**
 * Addresses on this machine or its local network: unspecified, loopback, private, CGNAT, link-local, the IANA
 * special and documentation blocks, multicast and reserved; in IPv6 also the v4-compatible block (v4-mapped and
 * SIIT are checked in `kind`: a v6 rule for them would match every IPv4 address), the discard prefix, local-use NAT64, unique local, link-local, site-local and multicast. This machine's
 * own interface addresses are added at each check.
 */
const LOCAL = new net.BlockList()
for (const [a, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  LOCAL.addSubnet(a, bits, 'ipv4')
LOCAL.addAddress('168.63.129.16', 'ipv4')
for (const [a, bits] of [
  ['::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const)
  LOCAL.addSubnet(a, bits, 'ipv6')

/** Cloud metadata services (AWS with ECS and EKS, GCP, Azure, Oracle, Alibaba): never reached, never asked. */
const METADATA = new net.BlockList()
for (const a of [
  '169.254.169.254',
  '169.254.170.2',
  '169.254.170.23',
  '168.63.129.16',
  '100.100.100.200',
  '192.0.0.192',
])
  METADATA.addAddress(a, 'ipv4')
for (const a of ['fd00:ec2::254', 'fd00:ec2::23']) METADATA.addAddress(a, 'ipv6')

/** The eight 16-bit groups of an IPv6 address. */
function groups(address: string): number[] {
  let s = address
  const last = s.slice(s.lastIndexOf(':') + 1)
  if (last.includes('.')) {
    const [w = 0, x = 0, y = 0, z = 0] = last.split('.').map(Number)
    s = `${s.slice(0, s.length - last.length)}${((w << 8) | x).toString(16)}:${((y << 8) | z).toString(16)}`
  }
  const [head = '', tail] = s.split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const parts = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
  return parts.map((p) => Number.parseInt(p, 16))
}

/** The IPv4 addresses an IPv6 address carries: v4-compatible, mapped, SIIT, NAT64, 6to4, Teredo server and client. */
function embedded(address: string): string[] {
  const g = groups(address)
  const v4 = (hi = 0, lo = 0) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
  const out: string[] = []
  if (g.slice(0, 4).every((x) => x === 0)) out.push(v4(g[6], g[7]))
  if (g[0] === 0x64 && g[1] === 0xff9b) out.push(v4(g[6], g[7]))
  if (g[0] === 0x2002) out.push(v4(g[1], g[2]))
  if (g[0] === 0x2001 && g[1] === 0) {
    out.push(v4(g[2], g[3]), v4((g[6] ?? 0) ^ 0xffff, (g[7] ?? 0) ^ 0xffff))
  }
  return out
}

/** Where an IP address is; anything that cannot be read counts as local. */
function kind(address: string): 'metadata' | 'local' | 'public' {
  try {
    const family = net.isIPv4(address) ? 'ipv4' : net.isIPv6(address) ? 'ipv6' : undefined
    if (!family) return 'local'
    const inner = family === 'ipv6' ? embedded(address).map(kind) : []
    if (METADATA.check(address, family) || inner.includes('metadata')) return 'metadata'
    const g = family === 'ipv6' ? groups(address) : []
    const mapped =
      g.slice(0, 4).every((x) => x === 0) &&
      ((g[4] === 0 && g[5] === 0xffff) || (g[4] === 0xffff && g[5] === 0))
    if (mapped || LOCAL.check(address, family) || inner.includes('local')) return 'local'
    const own = new net.BlockList()
    for (const i of Object.values(networkInterfaces()).flat()) {
      const f = net.isIPv4(i?.address ?? '')
        ? 'ipv4'
        : net.isIPv6(i?.address ?? '')
          ? 'ipv6'
          : undefined
      if (i && f) own.addAddress(i.address, f)
    }
    return own.check(address, family) ? 'local' : 'public'
  } catch {
    return 'local'
  }
}

export interface ProxyServer {
  token: string
  port?: number
  socketPath?: string
  close(): Promise<void>
}

/**
 * A local HTTP proxy that lets a connection out only to a host `allow` approves. The host is never
 * resolved before `allow` says yes, because a lookup of a refused name can carry data out. Then the proxy
 * resolves it itself (5 s at most), refuses cloud metadata outright, asks `allow` again with the addresses that
 * are on this machine or its local network, and connects to the addresses it checked, in order, so DNS cannot
 * change between the check and the connect. `localhost` names are 127.0.0.1 and ::1, never looked up.
 */
export async function startProxy(o: {
  /** A Unix socket path (Linux, reached through the keeper's bridge) or a loopback TCP port (0 = any). */
  listen: { path: string } | { port: number }
  /**
   * Whether a connection to host:port may go out; awaited per connection, may ask the person. `local`: the
   * addresses of the host on this machine or its local network (outside the sandbox); empty for a public host.
   */
  allow(host: string, port: number, local: readonly string[]): Promise<boolean>
  /** A connection to host:port that `allow` let out is open: said once it is, never for one that failed. */
  onConnect?(host: string, port: number): void
}): Promise<ProxyServer> {
  const token = randomBytes(24).toString('hex')
  const expected = Buffer.from(`Basic ${Buffer.from(`stellarator:${token}`).toString('base64')}`)
  const sockets = new Set<net.Socket>()
  const track = (s: net.Socket) => {
    sockets.add(s)
    s.on('error', () => {})
    s.on('close', () => sockets.delete(s))
  }

  const authorized = (h: string | undefined) => {
    const got = Buffer.from(h ?? '')
    return got.length === expected.length && timingSafeEqual(got, expected)
  }
  const normalise = (h: string) => {
    const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h
    return (bare.endsWith('.') ? bare.slice(0, -1) : bare).toLowerCase()
  }
  const validPort = (p: number) => Number.isInteger(p) && p >= 1 && p <= 65535
  const deniedBody = (host: string) => `Stellarator: ${host} is not allowed for this project.`
  /** A host:port target (CONNECT), read the way a URL is read, or undefined. */
  const parseTarget = (t: string): { host: string; port: number } | undefined => {
    if (!/:\d+$/.test(t)) return undefined
    let u: URL
    try {
      u = new URL(`http://${t}`)
    } catch {
      return undefined
    }
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash || /[/?#@\\]/.test(t))
      return undefined
    const host = normalise(u.hostname)
    const port = u.port ? Number(u.port) : 80
    return host && validPort(port) ? { host, port } : undefined
  }
  const permitted = async (host: string, port: number, local: readonly string[]) => {
    try {
      return await o.allow(host, port, local)
    } catch {
      return false
    }
  }
  const metadataBody = (host: string) =>
    `Stellarator: ${host} is a cloud metadata address; commands never reach it.`
  /** The addresses to try, in order, once allowed for the name and, if any is local, as local; or why not. */
  const resolve = async (
    host: string,
    port: number,
  ): Promise<{ addresses: string[] } | { status: 403 | 502; body: string }> => {
    // localhost names are the loopback whatever DNS says (RFC 6761).
    const fixed =
      net.isIP(host) !== 0
        ? [host]
        : host === 'localhost' || host.endsWith('.localhost')
          ? ['127.0.0.1', '::1']
          : undefined
    if (fixed?.some((a) => kind(a) === 'metadata')) return { status: 403, body: metadataBody(host) }
    const fixedLocal = fixed?.filter((a) => kind(a) !== 'public') ?? []
    if (!(await permitted(host, port, fixedLocal))) return { status: 403, body: deniedBody(host) }
    if (fixed) return { addresses: fixed }
    let addresses: string[] = []
    let timer: NodeJS.Timeout | undefined
    try {
      const found = await Promise.race([
        lookup(host, { all: true }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('lookup timed out')), 5000)
        }),
      ])
      addresses = [...new Set(found.map((a) => a.address))]
    } catch {
      // Not found, or not in time.
    } finally {
      clearTimeout(timer)
    }
    if (addresses.length === 0) return { status: 502, body: `Stellarator: could not find ${host}.` }
    const kinds = addresses.map(kind)
    if (kinds.includes('metadata')) return { status: 403, body: metadataBody(host) }
    const local = addresses.filter((_, i) => kinds[i] === 'local')
    if (local.length > 0 && !(await permitted(host, port, local))) {
      return {
        status: 403,
        body: `Stellarator: ${host} is an address on this machine or its local network; that is not allowed for this project.`,
      }
    }
    return { addresses }
  }
  /** A socket connected to the first of `addresses` that answers, or undefined. */
  const connectFirst = async (addresses: string[], port: number) => {
    for (const host of addresses) {
      const sock = net.connect({ host, port })
      track(sock)
      const open = await new Promise<boolean>((r) => {
        sock.once('connect', () => r(true))
        sock.once('error', () => r(false))
      })
      if (open) return sock
      sock.destroy()
    }
    return undefined
  }

  const server = http.createServer(async (req, res) => {
    const fail = (status: number, body: string, extra: http.OutgoingHttpHeaders = {}) => {
      res.writeHead(status, {
        'content-type': 'text/plain',
        'content-length': Buffer.byteLength(body),
        ...extra,
      })
      res.end(body)
    }
    if (!authorized(req.headers['proxy-authorization'])) {
      return fail(407, 'Proxy authentication required.', {
        'proxy-authenticate': 'Basic realm="stellarator"',
      })
    }
    let url: URL
    try {
      url = new URL(req.url ?? '')
    } catch {
      return fail(400, 'Stellarator: the proxy needs an absolute http:// URL.')
    }
    const host = normalise(url.hostname)
    const port = url.port ? Number(url.port) : 80
    if (url.protocol !== 'http:' || !host || !validPort(port)) {
      return fail(400, 'Stellarator: the proxy needs an absolute http:// URL.')
    }
    const to = await resolve(host, port)
    if ('status' in to) return fail(to.status, to.body)
    if (req.destroyed) return
    const sock = await connectFirst(to.addresses, port)
    if (!sock) return fail(502, `Stellarator: could not reach ${host}.`)
    o.onConnect?.(host, port)
    if (req.destroyed) return void sock.destroy()
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([k]) => !k.startsWith('proxy-')),
    )
    headers.host = url.host
    const up = http.request(
      // The checked, connected socket: no second lookup, and used for this one request only.
      {
        createConnection: () => sock,
        method: req.method,
        path: url.pathname + url.search,
        headers,
      },
      (r) => {
        const out = Object.fromEntries(
          Object.entries(r.headers).filter(([k]) => !k.startsWith('proxy-') && !HOP_BY_HOP.has(k)),
        )
        res.writeHead(r.statusCode ?? 502, out)
        r.pipe(res)
      },
    )
    up.on('error', () => {
      if (res.headersSent) res.destroy()
      else fail(502, `Stellarator: could not reach ${host}.`)
    })
    res.on('close', () => up.destroy())
    req.pipe(up)
  })
  server.on('connection', track)

  server.on('connect', async (req, client: net.Socket, head: Buffer) => {
    const refuse = (status: string, body: string, extra = '') => {
      client.end(
        `HTTP/1.1 ${status}\r\n${extra}Content-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      )
    }
    if (!authorized(req.headers['proxy-authorization'])) {
      return refuse(
        '407 Proxy Authentication Required',
        'Proxy authentication required.',
        'Proxy-Authenticate: Basic realm="stellarator"\r\n',
      )
    }
    const target = parseTarget(req.url ?? '')
    if (!target)
      return refuse(
        '400 Bad Request',
        'Stellarator: a CONNECT target is host:port, port 1 to 65535.',
      )
    const to = await resolve(target.host, target.port)
    if ('status' in to) {
      return refuse(to.status === 403 ? '403 Forbidden' : '502 Bad Gateway', to.body)
    }
    if (client.destroyed) return
    const up = await connectFirst(to.addresses, target.port)
    if (!up) return refuse('502 Bad Gateway', `Stellarator: could not reach ${target.host}.`)
    o.onConnect?.(target.host, target.port)
    if (client.destroyed) return void up.destroy()
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length) up.write(head)
    up.pipe(client)
    client.pipe(up)
    up.on('error', () => client.destroy())
    up.on('close', () => client.destroy())
    client.on('close', () => up.destroy())
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    if ('path' in o.listen) server.listen(o.listen.path, resolve)
    else server.listen(o.listen.port, '127.0.0.1', resolve)
  })
  server.on('error', () => {})
  if ('path' in o.listen) {
    try {
      chmodSync(o.listen.path, 0o600)
    } catch (e) {
      server.close()
      throw e
    }
  }

  const close = () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy()
      server.close(() => resolve())
    })
  return 'path' in o.listen
    ? { token, socketPath: o.listen.path, close }
    : { token, port: (server.address() as net.AddressInfo).port, close }
}

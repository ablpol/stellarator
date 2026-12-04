import { hostname } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { account, deviceName, funds, openPage, signIn, signOut } from '../../src/polytrope/account'
import type { PolytropeError } from '../../src/polytrope/api'

const S = 'http://127.0.0.1:9'
const POLL = 'poll-SECRET-43-characters-of-base64url-xxxxx'
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const err = (status: number, code: string, message: string) =>
  json(status, { error: { code, message } })
const pending = () =>
  err(400, 'authorization_pending', 'Waiting for the sign-in to be approved in Polytrope.')
const slow = () => err(429, 'slow_down', 'Checked too soon. Wait 5 seconds between checks.')
const granted = () =>
  json(200, {
    token: 'plt_TOKEN',
    device: { id: 'dev-1', name: 'ada-laptop' },
    scopes: ['balance', 'device'],
  })
const started = () =>
  json(200, {
    userCode: 'BCDF-GHJK',
    pollToken: POLL,
    verificationUri: 'https://polytrope.ai/device',
    expiresIn: 600,
    interval: 5,
  })
const rejection = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as PolytropeError
  }
  throw new Error('did not reject')
}

/** A stubbed fetch: the code request, then the poll answers in order (the last repeats). */
const server = (...polls: (() => Response)[]) => {
  const calls: { url: string; init: RequestInit }[] = []
  let i = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    if (url.endsWith('/v1/device/code')) return started()
    const next = polls[Math.min(i++, polls.length - 1)]
    return next()
  })
  return calls
}
/** A fake clock that `sleep` moves forward. */
const clock = () => {
  let t = 1_000_000
  const waits: number[] = []
  return {
    waits,
    now: () => t,
    sleep: async (ms: number) => {
      waits.push(ms)
      t += ms
    },
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('signIn', () => {
  it('rejects within 100 ms of abort() during the 5 s wait between polls', async () => {
    server(pending)
    const stop = new AbortController()
    const signing = signIn({
      server: S,
      name: 'ada-laptop',
      signal: stop.signal,
      onCode: () => setTimeout(() => stop.abort(), 20),
    })
    const start = Date.now()
    const e = await rejection(signing)
    expect(Date.now() - start).toBeLessThan(120)
    expect((e as unknown as Error).name).toBe('AbortError')
  })

  it('a wait it is given races the signal too', async () => {
    server(pending)
    const stop = new AbortController()
    const signing = signIn({
      server: S,
      name: 'ada-laptop',
      signal: stop.signal,
      sleep: () => new Promise(() => {}),
      onCode: () => queueMicrotask(() => stop.abort()),
    })
    expect(((await rejection(signing)) as unknown as Error).name).toBe('AbortError')
  })

  it('waits the interval before every poll and returns the credential', async () => {
    const calls = server(pending, pending, granted)
    const c = clock()
    const codes: unknown[] = []
    const cred = await signIn({ server: S, name: 'ada-laptop', onCode: (x) => codes.push(x), ...c })
    expect(cred).toEqual({ token: 'plt_TOKEN', deviceId: 'dev-1', deviceName: 'ada-laptop' })
    expect(c.waits).toEqual([5000, 5000, 5000])
    expect(codes).toEqual([
      { userCode: 'BCDF-GHJK', verificationUri: 'https://polytrope.ai/device', expiresIn: 600 },
    ])
    expect(calls[0].url).toBe(`${S}/v1/device/code`)
    expect(calls[0].init.body).toBe('{"name":"ada-laptop"}')
    expect(calls[1].url).toBe(`${S}/v1/device/token`)
    expect(calls[1].init.body).toBe(JSON.stringify({ pollToken: POLL }))
    expect(calls[1].init.method).toBe('POST')
    expect((calls[1].init.headers as Record<string, string>).authorization).toBeUndefined()
  })
  it('adds 5 s to every later wait after slow_down', async () => {
    server(slow, pending, granted)
    const c = clock()
    await signIn({ server: S, name: 'n', onCode: () => {}, ...c })
    expect(c.waits).toEqual([5000, 10000, 10000])
  })
  it('waits a minute after rate_limited, and waits out unreachable and 5xx', async () => {
    server(
      () => err(429, 'rate_limited', 'Too many.'),
      () => {
        throw new TypeError('fetch failed')
      },
      () => err(503, 'internal', 'Down.'),
      granted,
    )
    const c = clock()
    const cred = await signIn({ server: S, name: 'n', onCode: () => {}, ...c })
    expect(cred.deviceId).toBe('dev-1')
    expect(c.waits).toEqual([5000, 60000, 5000, 5000])
  })
  it('stops on 403 access_denied and 410 expired_token', async () => {
    server(pending, () => err(403, 'access_denied', 'The sign-in was declined in Polytrope.'))
    let e = await rejection(signIn({ server: S, name: 'n', onCode: () => {}, ...clock() }))
    expect([e.status, e.code, e.message]).toEqual([
      403,
      'access_denied',
      'The sign-in was declined in Polytrope.',
    ])
    server(() =>
      err(410, 'expired_token', 'This sign-in has expired. Start again in the terminal.'),
    )
    e = await rejection(signIn({ server: S, name: 'n', onCode: () => {}, ...clock() }))
    expect(e.code).toBe('expired_token')
    server(() => err(403, 'account_suspended', 'Suspended.'))
    e = await rejection(signIn({ server: S, name: 'n', onCode: () => {}, ...clock() }))
    expect(e.code).toBe('account_suspended')
  })
  it('stops once expiresIn has passed, whatever the answers', async () => {
    const calls = server(pending)
    const c = clock()
    const e = await rejection(signIn({ server: S, name: 'n', onCode: () => {}, ...c }))
    expect([e.status, e.code, e.message]).toEqual([
      410,
      'expired_token',
      'The code expired. Run stellarator login again.',
    ])
    expect(c.waits.reduce((a, b) => a + b, 0)).toBe(600_000)
    expect(calls.length).toBe(1 + 119)
  })
  it("does not trust the server's numbers: interval at least 1 s, expiresIn at most 15 min", async () => {
    const start = (body: Record<string, unknown>) => {
      const calls: string[] = []
      vi.stubGlobal('fetch', async (url: string) => {
        calls.push(url)
        return url.endsWith('/v1/device/code')
          ? json(200, { userCode: 'BCDF-GHJK', pollToken: POLL, verificationUri: 'u', ...body })
          : pending()
      })
      return calls
    }
    start({ interval: 0.01, expiresIn: 1e9 })
    let c = clock()
    const codes: { expiresIn: number }[] = []
    await rejection(signIn({ server: S, name: 'n', onCode: (x) => codes.push(x), ...c }))
    expect(c.waits[0]).toBe(1000)
    expect(c.waits.reduce((a, b) => a + b, 0)).toBe(900_000)
    expect(codes[0]?.expiresIn).toBe(900)
    start({ interval: 'soon', expiresIn: null })
    c = clock()
    await rejection(signIn({ server: S, name: 'n', onCode: () => {}, ...c }))
    expect(c.waits[0]).toBe(5000)
    expect(c.waits.reduce((a, b) => a + b, 0)).toBe(600_000)
  })
  it('throws the start error', async () => {
    vi.stubGlobal('fetch', async () => err(429, 'rate_limited', 'Too many sign-ins.'))
    const e = await rejection(signIn({ server: S, name: 'n', onCode: () => {}, ...clock() }))
    expect(e.code).toBe('rate_limited')
  })
})

describe('deviceName', () => {
  it('is the hostname cut to 64 characters, or Terminal, away from macOS', async () => {
    const run = vi.fn(async () => 'never asked\n')
    expect(await deviceName({ platform: 'linux', run })).toBe(hostname().slice(0, 64) || 'Terminal')
    expect(await deviceName({ platform: 'linux', host: 'x'.repeat(70), run })).toBe('x'.repeat(64))
    expect(await deviceName({ platform: 'linux', host: '', run })).toBe('Terminal')
    expect(run).not.toHaveBeenCalled()
  })

  it("on macOS is the computer's name from scutil at its fixed path, else the hostname", async () => {
    const run = vi.fn(async () => 'Ada’s MacBook Air\n')
    const host = 'ip-192-168-0-215.eu-west-1.compute.internal'
    expect(await deviceName({ platform: 'darwin', host, run })).toBe('Ada’s MacBook Air')
    expect(run).toHaveBeenCalledWith('/usr/sbin/scutil', ['--get', 'ComputerName'])
    const failing = vi.fn(async () => {
      throw new Error('timed out')
    })
    expect(await deviceName({ platform: 'darwin', host, run: failing })).toBe(host)
    expect(await deviceName({ platform: 'darwin', host, run: async () => ' \n' })).toBe(host)
  })
})

describe('openPage', () => {
  const URL = 'https://polytrope.ai/device'
  /** Where the page would open: each program and its arguments. */
  const opened = (url: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => {
    const spawned: [string, string[]][] = []
    openPage(url, {
      env,
      platform,
      find: (name) => (name === 'xdg-open' ? '/usr/bin/xdg-open' : undefined),
      spawn: (file, args) => spawned.push([file, args]),
    })
    return spawned
  }

  it("opens an https page with macOS's open, or xdg-open where Linux has a display", () => {
    expect(opened(URL, {}, 'darwin')).toEqual([['/usr/bin/open', [URL]]])
    expect(opened(URL, { DISPLAY: ':0' }, 'linux')).toEqual([['/usr/bin/xdg-open', [URL]]])
    expect(opened(URL, { WAYLAND_DISPLAY: 'wayland-0' }, 'linux')).toEqual([
      ['/usr/bin/xdg-open', [URL]],
    ])
  })

  it('opens nothing over ssh, on Linux without a display, or for an address that is not https', () => {
    expect(opened(URL, { SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 22' }, 'darwin')).toEqual([])
    expect(opened(URL, { SSH_TTY: '/dev/ttys001', DISPLAY: ':0' }, 'linux')).toEqual([])
    expect(opened(URL, {}, 'linux')).toEqual([])
    expect(opened('http://polytrope.ai/device', {}, 'darwin')).toEqual([])
    expect(opened('javascript:alert(1)', {}, 'darwin')).toEqual([])
    expect(opened('not a url', {}, 'darwin')).toEqual([])
    expect(opened(URL, {}, 'win32')).toEqual([])
  })

  it('opens nothing on Linux when no xdg-open is installed', () => {
    const spawned: string[] = []
    openPage(URL, {
      env: { DISPLAY: ':0' },
      platform: 'linux',
      find: () => undefined,
      spawn: (file) => spawned.push(file),
    })
    expect(spawned).toEqual([])
  })
})

describe('signOut', () => {
  it('sends DELETE /v1/devices/current with the token, and 401/404 count as done', async () => {
    for (const res of [
      () => new Response(null, { status: 204 }),
      () => err(401, 'unauthenticated', 'Sign in again.'),
      () => err(404, 'not_found', 'Not found.'),
    ]) {
      const f = vi.fn(async (_u: string, _i: RequestInit) => res())
      vi.stubGlobal('fetch', f)
      await signOut(S, 'tok')
      const [url, init] = f.mock.calls[0]
      expect(url).toBe(`${S}/v1/devices/current`)
      expect(init.method).toBe('DELETE')
      expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok')
    }
  })
  it('rejects on 500', async () => {
    vi.stubGlobal('fetch', async () => err(500, 'internal', 'Something broke.'))
    expect((await rejection(signOut(S, 'tok'))).code).toBe('internal')
  })
})

describe('account', () => {
  it('reads the email and balance from /v1/me', async () => {
    const f = vi.fn(async (_u: string, _i: RequestInit) =>
      json(200, { email: 'ada@example.com', name: 'Ada', balanceLeftUsd: 4.2, plan: 'x' }),
    )
    vi.stubGlobal('fetch', f)
    expect(await account(S, 'tok')).toEqual({ email: 'ada@example.com', balanceLeftUsd: 4.2 })
    expect(f.mock.calls[0][0]).toBe(`${S}/v1/me`)
  })

  it('a balance that is not a number is none', async () => {
    for (const balanceLeftUsd of ['12', null, Number.NaN, undefined]) {
      vi.stubGlobal('fetch', async () => json(200, { email: 'ada@example.com', balanceLeftUsd }))
      expect((await account(S, 'tok')).balanceLeftUsd).toBeNull()
    }
  })
})

describe('funds', () => {
  const meter = (percentUsed: number, tokensLeft = 1) => ({ percentUsed, tokensLeft, endsAt: null })
  const billing = (usage: unknown, leftCents: unknown = 420) => {
    const f = vi.fn(async (_u: string, _i: RequestInit) =>
      json(200, { balance: { leftCents, startedCents: 1000 }, usage }),
    )
    vi.stubGlobal('fetch', f)
    return f
  }
  it('reads the credits from /v1/billing; with no plan, the credits pay', async () => {
    const f = billing(null)
    expect(await funds(S, 'tok')).toEqual({ leftUsd: 4.2, planPct: null, planSpent: false })
    expect(f.mock.calls[0][0]).toBe(`${S}/v1/billing`)
  })
  it('a plan whose holder waits or is asked: only the plan pays, so no credits are shown', async () => {
    billing({ window: meter(42), week: meter(10), whenPlanRunsOut: 'ask' })
    expect(await funds(S, 'tok')).toEqual({ leftUsd: null, planPct: 42, planSpent: false })
    billing({ window: meter(100), week: meter(10), whenPlanRunsOut: 'wait' })
    expect(await funds(S, 'tok')).toEqual({ leftUsd: null, planPct: 100, planSpent: true })
  })
  it('a plan whose holder goes on on credits: the meter and the credits both, under the line too', async () => {
    // The gateway can move a call to credits before the meter reads 100: the hold is the call's upper bound.
    billing({ window: meter(40), week: meter(88), whenPlanRunsOut: 'balance' }, 40)
    expect(await funds(S, 'tok')).toEqual({ leftUsd: 0.4, planPct: 88, planSpent: false })
    billing({ window: meter(100), week: meter(10), whenPlanRunsOut: 'balance' })
    expect(await funds(S, 'tok')).toEqual({ leftUsd: 4.2, planPct: 100, planSpent: true })
  })
  it('the meter rounds down, never reading 100 before the line', async () => {
    billing({ window: meter(99.6), week: meter(10), whenPlanRunsOut: 'balance' })
    expect(await funds(S, 'tok')).toEqual({ leftUsd: 4.2, planPct: 99, planSpent: false })
  })

  it('a meter with no tokens left is a spent plan, whatever its percent says', async () => {
    billing({ window: meter(97, 0), week: meter(10), whenPlanRunsOut: 'balance' }, 0)
    expect(await funds(S, 'tok')).toEqual({ leftUsd: 0, planPct: 97, planSpent: true })
  })

  it('credits that are not a number are none', async () => {
    billing(null, 'x')
    expect(await funds(S, 'tok')).toEqual({ leftUsd: null, planPct: null, planSpent: false })
  })
})

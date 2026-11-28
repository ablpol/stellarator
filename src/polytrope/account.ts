import { hostname } from 'node:os'
import { call, PolytropeError } from './api.js'
import type { Credential } from './credentials.js'

/** The name this terminal signs in under: the hostname cut to 64 characters, `Terminal` if empty. */
export const deviceName = (host = hostname()): string => host.slice(0, 64) || 'Terminal'

/** A wait that an abort of `signal` ends early, so no timer outlives a cancelled sign-in. */
const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done) => {
    const end = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', end)
      done()
    }
    const timer = setTimeout(end, ms)
    signal?.addEventListener('abort', end, { once: true })
  })

/** A positive number the server sent, or `fallback` for one that is missing or not a number. */
const given = (v: unknown, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback

/**
 * Signs this terminal in with a device code: `onCode` shows the code, then the answer is polled until
 * the person approves it in Polytrope. Waits `interval` before every poll, 5 s more after each
 * `slow_down`, a minute after `rate_limited`; waits out pending, unreachable and 5xx answers; stops on
 * any 403 or 410, and once `expiresIn` has passed. The server's numbers are not trusted: the
 * interval is at least 1 s, the code lasts at most 15 minutes, and a missing one is 5 s or 600 s.
 * An abort of `signal` ends it at once, mid-wait too.
 */
export async function signIn(o: {
  server: string
  name: string
  onCode(c: { userCode: string; verificationUri: string; expiresIn: number }): void
  sleep?(ms: number): Promise<void>
  now?(): number
  signal?: AbortSignal
}): Promise<Credential> {
  const sleep = o.sleep ?? ((ms: number) => wait(ms, o.signal))
  const now = o.now ?? Date.now
  const code = await call<{
    userCode: string
    pollToken: string
    verificationUri: string
    expiresIn: unknown
    interval: unknown
  }>(o.server, '/v1/device/code', { method: 'POST', body: { name: o.name }, signal: o.signal })
  const expiresIn = Math.min(900, given(code.expiresIn, 600))
  o.onCode({ userCode: code.userCode, verificationUri: code.verificationUri, expiresIn })
  // Every wait races the signal, so a cancel ends the sign-in at once, not after the wait.
  const stopped = new Promise<never>((_, reject) => {
    if (o.signal?.aborted) reject(o.signal.reason)
    o.signal?.addEventListener('abort', () => reject(o.signal?.reason), { once: true })
  })
  stopped.catch(() => {})
  const start = now()
  let interval = Math.max(1, given(code.interval, 5)) * 1000
  let next = interval
  for (;;) {
    await Promise.race([sleep(next), stopped])
    o.signal?.throwIfAborted()
    if (now() - start >= expiresIn * 1000)
      throw new PolytropeError(
        410,
        'expired_token',
        'The code expired. Run stellarator login again.',
      )
    next = interval
    let answer: { token?: unknown; device?: { id?: unknown; name?: unknown } }
    try {
      answer = await call(o.server, '/v1/device/token', {
        method: 'POST',
        body: { pollToken: code.pollToken },
        signal: o.signal,
      })
    } catch (e) {
      if (!(e instanceof PolytropeError)) throw e
      if (e.code === 'slow_down') next = interval += 5000
      else if (e.code === 'rate_limited') next = 60_000
      else if (e.status === 403 || e.status === 410) throw e
      else if (!(e.code === 'authorization_pending' || e.code === 'unreachable' || e.status >= 500))
        throw e
      continue
    }
    const { token, device } = answer
    if (typeof token !== 'string' || typeof device?.id !== 'string')
      throw new PolytropeError(200, 'http_error', 'Polytrope answered 200.')
    return {
      token,
      deviceId: device.id,
      deviceName: typeof device.name === 'string' ? device.name : o.name,
    }
  }
}

/** Signs this terminal out of Polytrope. A token that is already gone (401, 404) counts as done. */
export async function signOut(server: string, token: string): Promise<void> {
  try {
    await call(server, '/v1/devices/current', { method: 'DELETE', token })
  } catch (e) {
    if (e instanceof PolytropeError && (e.code === 'unauthenticated' || e.code === 'not_found'))
      return
    throw e
  }
}

/**
 * What pays the account's gateway calls, from `GET /v1/billing`: `planPct`, the larger of its
 * plan's window and week meters rounded down, when it has a plan, else null; `leftUsd`, the credits
 * in balance dollars (the provider's price times the markup) when they can pay a call: with no
 * plan, or when its holder chose to go on on them (the gateway can move a call to them before a
 * meter reads 100, as it holds the call's upper bound); null when they cannot, or are unknown.
 * `planSpent`: a meter is at the plan's line.
 */
export async function funds(
  server: string,
  token: string,
): Promise<{ leftUsd: number | null; planPct: number | null; planSpent: boolean }> {
  type Meter = { percentUsed?: unknown; tokensLeft?: unknown } | null | undefined
  const b = await call<{
    balance: { leftCents?: unknown } | null
    usage: { window: Meter; week: Meter; whenPlanRunsOut?: unknown } | null
  }>(server, '/v1/billing', { token })
  const left = b.balance?.leftCents
  const leftUsd = typeof left === 'number' && Number.isFinite(left) ? left / 100 : null
  const u = b.usage
  if (!u) return { leftUsd, planPct: null, planSpent: false }
  const pct = (m: Meter) =>
    typeof m?.percentUsed === 'number' && Number.isFinite(m.percentUsed) ? m.percentUsed : 0
  const planPct = Math.floor(Math.max(pct(u.window), pct(u.week)))
  // At its line: a meter at 100%, or one with no tokens left.
  const planSpent = [u.window, u.week].some((m) => pct(m) >= 100 || m?.tokensLeft === 0)
  return { leftUsd: u.whenPlanRunsOut === 'balance' ? leftUsd : null, planPct, planSpent }
}

/** Who the token belongs to: the account's email and what is left of its balance. */
export async function account(
  server: string,
  token: string,
): Promise<{ email: string; balanceLeftUsd: number | null }> {
  const me = await call<{ email: string; balanceLeftUsd: number | null }>(server, '/v1/me', {
    token,
  })
  const left = me.balanceLeftUsd
  // Only a number is a balance; anything else the server sends shows as none.
  return {
    email: me.email,
    balanceLeftUsd: typeof left === 'number' && Number.isFinite(left) ? left : null,
  }
}

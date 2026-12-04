import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { activeLine, forgetToken, polytropeCommand, signedIn } from '../../src/polytrope/commands'
import { credentialStore } from '../../src/polytrope/credentials'

const S = 'http://127.0.0.1:9'
const TOKEN = 'plt_SECRET-device-token'
const POLL = 'poll-SECRET-43-characters-of-base64url-xxxxx'
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const err = (status: number, code: string, message: string) =>
  json(status, { error: { code, message } })

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A temp home, file credentials, the test server, a fake clock and captured output. */
const setup = (server = S) => {
  const dir = mkdtempSync(join(tmpdir(), 'stl-cmd-'))
  dirs.push(dir)
  const env = {
    STELLARATOR_HOME: join(dir, 'home'),
    STELLARATOR_KEYCHAIN: 'off',
    STELLARATOR_POLYTROPE_URL: server,
  }
  let t = 0
  const io = {
    env,
    stdout: '',
    stderr: '',
    waits: [] as number[],
    /** The pages a sign-in would have opened in the browser. */
    opened: [] as string[],
    open: (url: string) => {
      io.opened.push(url)
    },
    now: () => t,
    sleep: async (ms: number) => {
      io.waits.push(ms)
      t += ms
    },
    out: (s: string) => {
      io.stdout += s
    },
    err: (s: string) => {
      io.stderr += s
    },
  }
  const store = credentialStore({ env, home: env.STELLARATOR_HOME })
  return { io, env, store, file: join(env.STELLARATOR_HOME, 'auth', 'credentials.json') }
}
const cred = { token: TOKEN, deviceId: 'dev-1', deviceName: 'ada-laptop' }
const REACH =
  "The sandbox hides the token from an agent's commands; with --no-sandbox, or for a command you let run outside it, a command can read the token and spend your balance or approve your agents' cards with it: run stellarator logout when you are not using it.\n"
const GUARD = 'A command run by an agent cannot use the Polytrope account.\n'
const DEFAULT = 'https://api.polytrope.ai'
const stub = (answer: (url: string, init: RequestInit) => Response) => {
  const calls: { url: string; init: RequestInit }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return answer(url, init)
  })
  return calls
}

describe('polytropeCommand', () => {
  it('is null for anything else', () => {
    expect(polytropeCommand(['-p', 'x'])).toBeNull()
    expect(polytropeCommand([])).toBeNull()
  })

  it('login signs in, saves the credential and never prints a token', async () => {
    const { io, store, file } = setup()
    let polls = 0
    const calls = stub((url) => {
      if (url.endsWith('/v1/device/code'))
        return json(200, {
          userCode: 'BCDF-GHJK',
          pollToken: POLL,
          verificationUri: 'https://polytrope.ai/device',
          expiresIn: 600,
          interval: 5,
        })
      if (url.endsWith('/v1/me')) return json(200, { email: 'ada@example.com', balanceLeftUsd: 1 })
      if (polls++ === 0)
        return err(
          400,
          'authorization_pending',
          'Waiting for the sign-in to be approved in Polytrope.',
        )
      return json(200, { token: TOKEN, device: { id: 'dev-1', name: 'ada-laptop' }, scopes: [] })
    })
    expect(await polytropeCommand(['login'], io)).toBe(0)
    expect(io.stderr).toBe(
      `Signing in at ${S}.\n` +
        'Open https://polytrope.ai/device and enter the code BCDF-GHJK. It expires in 10 minutes.\n' +
        `Signed in to Polytrope as ada@example.com on ada-laptop. The token is in ${file}.\n${REACH}`,
    )
    expect(io.stdout).toBe('')
    expect(await store.load(S)).toEqual(cred)
    expect(readFileSync(file, 'utf8')).toContain(TOKEN)
    for (const text of [io.stdout, io.stderr]) {
      expect(text).not.toContain(TOKEN)
      expect(text).not.toContain(POLL)
    }
    // The account is asked who it is with the new token.
    const me = calls[calls.length - 1]
    expect(me.url).toBe(`${S}/v1/me`)
    expect((me.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`)
    expect(calls.length).toBe(4)
    // The code page is opened in the browser too; the code is still typed there by hand.
    expect(io.opened).toEqual(['https://polytrope.ai/device'])
  })

  it('login names the machine alone when Polytrope cannot say whose account it is', async () => {
    const { io, file } = setup()
    stub((url) => {
      if (url.endsWith('/v1/device/code'))
        return json(200, {
          userCode: 'BCDF-GHJK',
          pollToken: POLL,
          verificationUri: 'https://polytrope.ai/device',
          expiresIn: 600,
          interval: 5,
        })
      if (url.endsWith('/v1/me')) return err(500, 'internal', 'Broke.')
      return json(200, { token: TOKEN, device: { id: 'dev-1', name: 'ada-laptop' }, scopes: [] })
    })
    expect(await polytropeCommand(['login'], io)).toBe(0)
    expect(io.stderr).toContain(
      `\nSigned in to Polytrope on ada-laptop. The token is in ${file}.\n${REACH}`,
    )
  })

  it('login ends at once on ^C during the wait, saving nothing', async () => {
    const { io, store } = setup()
    stub((url) =>
      url.endsWith('/v1/device/code')
        ? json(200, {
            userCode: 'BCDF-GHJK',
            pollToken: POLL,
            verificationUri: 'https://polytrope.ai/device',
            expiresIn: 600,
            interval: 5,
          })
        : err(400, 'authorization_pending', 'Waiting.'),
    )
    const stop = new AbortController()
    const waiting = polytropeCommand(['login'], {
      ...io,
      signal: stop.signal,
      sleep: () => new Promise<void>(() => {}),
    })
    await vi.waitFor(() => expect(io.stderr).toContain('BCDF-GHJK'))
    stop.abort()
    expect(await waiting).toBe(130)
    expect(io.stderr).toMatch(/Sign-in cancelled\.\n$/)
    expect(await store.load(S)).toBeNull()
  })

  it('forgetToken removes the stored entry only while it still holds that token', async () => {
    const { env, store } = setup()
    await store.save(S, { ...cred, token: 'plt_NEW-token' })
    await forgetToken(env, S, TOKEN)
    expect((await store.load(S))?.token).toBe('plt_NEW-token')
    await forgetToken(env, S, 'plt_NEW-token')
    expect(await store.load(S)).toBeNull()
  })

  it('activeLine names the sign-in, what the model uses, and the variable that sets the server', async () => {
    const { env, store } = setup()
    const at = `at ${S}, which STELLARATOR_POLYTROPE_URL sets`
    expect(await activeLine({ ...env, ANTHROPIC_API_KEY: 'k' }, 'anthropic/claude-haiku-5-5')).toBe(
      `Not signed in to Polytrope (${at}). anthropic/claude-haiku-5-5 uses ANTHROPIC_API_KEY from the environment.`,
    )
    await store.save(S, cred)
    expect(await activeLine(env, 'polytrope/m')).toBe(
      `Signed in to Polytrope on ada-laptop (${at}). polytrope/m runs on this sign-in.`,
    )
    expect(await activeLine(env, 'openai-chat/m')).toBe(
      `Signed in to Polytrope on ada-laptop (${at}). openai-chat/m needs OPENAI_API_KEY, which is not set.`,
    )
    const { env: plain } = setup(DEFAULT)
    expect(await activeLine(plain, 'demo/script')).toBe('Not signed in to Polytrope.')
  })

  it('login at the default server does not name it, and escapes what the server sends', async () => {
    const { io } = setup(DEFAULT)
    stub((url) =>
      url.endsWith('/v1/device/code')
        ? json(200, {
            userCode: 'BCDF\x1b[2K',
            pollToken: POLL,
            verificationUri: 'https://polytrope.ai/device\u202e',
            expiresIn: 600,
            interval: 5,
          })
        : json(200, { token: TOKEN, device: { id: 'dev-1', name: 'ada\x07' }, scopes: [] }),
    )
    expect(await polytropeCommand(['login'], io)).toBe(0)
    expect(io.stderr).toBe(
      'Open https://polytrope.ai/device\\u202e and enter the code BCDF\\x1b[2K. It expires in 10 minutes.\n' +
        `Signed in to Polytrope on ada\\x07. The token is in ${join(io.env.STELLARATOR_HOME, 'auth', 'credentials.json')}.\n${REACH}`,
    )
  })

  it('login that cannot save the token signs the new device out before it fails', async () => {
    const { io, env } = setup()
    // A folder where the file goes: the rename that would save the token fails.
    mkdirSync(join(env.STELLARATOR_HOME, 'auth', 'credentials.json'), { recursive: true })
    const calls = stub((url) => {
      if (url.endsWith('/v1/device/code'))
        return json(200, {
          userCode: 'BCDF-GHJK',
          pollToken: POLL,
          verificationUri: 'https://polytrope.ai/device',
          expiresIn: 600,
          interval: 5,
        })
      if (url.endsWith('/v1/devices/current')) return new Response(null, { status: 204 })
      return json(200, { token: TOKEN, device: { id: 'dev-1', name: 'ada-laptop' }, scopes: [] })
    })
    await expect(polytropeCommand(['login'], io)).rejects.toThrow()
    const last = calls[calls.length - 1]
    expect(last.url).toBe(`${S}/v1/devices/current`)
    expect(last.init.method).toBe('DELETE')
    expect((last.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`)
    expect(io.stderr).not.toContain('Signed in')
  })

  it('every Polytrope command refuses inside a command an agent runs, before any request', async () => {
    const { io, env, store } = setup()
    await store.save(S, cred)
    const calls = stub(() => json(200, {}))
    for (const argv of [
      ['login'],
      ['logout'],
      ['whoami'],
      ['models'],
      ['agents'],
      ['agent', 'ada', 'hi'],
    ]) {
      const r = { ...io, env: { ...env, STELLARATOR_SESSION: '1' }, stderr: '' }
      r.err = (x: string) => {
        r.stderr += x
      }
      expect(await polytropeCommand(argv, r)).toBe(1)
      expect(r.stderr).toBe(GUARD)
    }
    expect(calls).toHaveLength(0)
    expect(await store.load(S)).toEqual(cred)
  })

  it('login signs the previous credential out after saving the new one', async () => {
    const { io, store } = setup()
    await store.save(S, { token: 'plt_OLD', deviceId: 'dev-0', deviceName: 'old' })
    const calls = stub((url) => {
      if (url.endsWith('/v1/device/code'))
        return json(200, {
          userCode: 'BCDF-GHJK',
          pollToken: POLL,
          verificationUri: 'https://polytrope.ai/device',
          expiresIn: 600,
          interval: 5,
        })
      if (url.endsWith('/v1/devices/current')) return err(500, 'internal', 'Broke.')
      return json(200, { token: TOKEN, device: { id: 'dev-1', name: 'ada-laptop' }, scopes: [] })
    })
    expect(await polytropeCommand(['login'], io)).toBe(0)
    const last = calls[calls.length - 1]
    expect(last.url).toBe(`${S}/v1/devices/current`)
    expect((last.init.headers as Record<string, string>).authorization).toBe('Bearer plt_OLD')
    expect(await store.load(S)).toEqual(cred)
    expect(io.stderr).not.toContain('plt_OLD')
  })

  it("login signs out a crashed save's token before it deletes the copy", async () => {
    const { io, env } = setup()
    const tmp = join(env.STELLARATOR_HOME, 'auth', 'credentials.json.999999999.tmp')
    mkdirSync(join(env.STELLARATOR_HOME, 'auth'), { recursive: true })
    writeFileSync(tmp, JSON.stringify({ [S]: { ...cred, token: 'plt_LOST' } }))
    // whoami reads; the copy stays until login or logout signs its token out.
    stub(() => json(200, { email: 'ada@example.com', balanceLeftUsd: 1 }))
    await polytropeCommand(['whoami'], io)
    expect(readdirSync(join(env.STELLARATOR_HOME, 'auth'))).toContain(
      'credentials.json.999999999.tmp',
    )
    const calls = stub((url) => {
      if (url.endsWith('/v1/device/code'))
        return json(200, {
          userCode: 'BCDF-GHJK',
          pollToken: POLL,
          verificationUri: 'https://polytrope.ai/device',
          expiresIn: 600,
          interval: 5,
        })
      if (url.endsWith('/v1/devices/current')) return new Response(null, { status: 204 })
      return json(200, { token: TOKEN, device: { id: 'dev-1', name: 'ada-laptop' }, scopes: [] })
    })
    expect(await polytropeCommand(['login'], io)).toBe(0)
    const last = calls[calls.length - 1]
    expect(last.url).toBe(`${S}/v1/devices/current`)
    expect((last.init.headers as Record<string, string>).authorization).toBe('Bearer plt_LOST')
    expect(readdirSync(join(env.STELLARATOR_HOME, 'auth'))).toEqual(['credentials.json'])
  })

  it('login prints a refusal on one line and exits 1', async () => {
    const { io, store } = setup()
    stub((url) =>
      url.endsWith('/v1/device/code')
        ? json(200, {
            userCode: 'BCDF-GHJK',
            pollToken: POLL,
            verificationUri: 'https://polytrope.ai/device',
            expiresIn: 600,
            interval: 5,
          })
        : err(403, 'access_denied', 'The sign-in was declined in Polytrope.'),
    )
    expect(await polytropeCommand(['login'], io)).toBe(1)
    expect(io.stderr.trim().split('\n').at(-1)).toBe('The sign-in was declined in Polytrope.')
    expect(await store.load(S)).toBeNull()
  })

  it("--help prints the command's one line and does nothing else; any other argument is a usage error", async () => {
    for (const cmd of ['login', 'logout', 'whoami', 'models', 'agents']) {
      for (const flag of ['--help', '-h']) {
        const { io, store } = setup()
        await store.save(S, cred)
        const calls = stub(() => new Response(null, { status: 204 }))
        expect(await polytropeCommand([cmd, flag], io)).toBe(0)
        expect(io.stdout).toMatch(new RegExp(`^Usage: stellarator ${cmd}\\b[^\\n]*\\n$`))
        expect(io.stderr).toBe('')
        expect(calls).toHaveLength(0)
        expect(await store.load(S)).toEqual(cred)
      }
      const { io, store } = setup()
      await store.save(S, cred)
      const calls = stub(() => new Response(null, { status: 204 }))
      expect(await polytropeCommand([cmd, 'extra'], io)).toBe(1)
      expect(io.stderr).toMatch(new RegExp(`^Usage: stellarator ${cmd}\\b[^\\n]*\\n$`))
      expect(calls).toHaveLength(0)
      expect(await store.load(S)).toEqual(cred)
    }
    const { io } = setup()
    const calls = stub(() => new Response(null, { status: 204 }))
    expect(await polytropeCommand(['agent', '--help'], io)).toBe(0)
    expect(io.stdout).toBe(
      'Usage: stellarator agent <name> "<message>", or - to read the message from stdin, or -- before a message that starts with -.\n',
    )
    expect(calls).toHaveLength(0)
  })

  it('logout sends DELETE /v1/devices/current and removes the credential', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = stub(() => new Response(null, { status: 204 }))
    expect(await polytropeCommand(['logout'], io)).toBe(0)
    expect(calls[0].url).toBe(`${S}/v1/devices/current`)
    expect(calls[0].init.method).toBe('DELETE')
    expect(io.stderr).toBe('Signed out of Polytrope.\n')
    expect(await store.load(S)).toBeNull()
  })

  it('logout removes the credential on 401 too', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    stub(() => err(401, 'unauthenticated', 'Sign in again.'))
    expect(await polytropeCommand(['logout'], io)).toBe(0)
    expect(io.stderr).toBe('Signed out of Polytrope.\n')
    expect(await store.load(S)).toBeNull()
  })

  it('logout removes the credential when Polytrope cannot be reached, and says Polytrope was not told, exit 1', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    stub(() => {
      throw new TypeError('fetch failed')
    })
    expect(await polytropeCommand(['logout'], io)).toBe(1)
    expect(io.stderr).toBe(
      'Removed the token from this machine; Polytrope was not told: sign this device out in Settings, Devices.\n',
    )
    expect(await store.load(S)).toBeNull()
  })

  it('logout removes the credential whatever Polytrope answers, and says to sign out in the app, exit 1', async () => {
    for (const answer of [
      () => err(500, 'internal', 'Something broke.'),
      () => err(429, 'rate_limited', 'Too many.'),
      () => err(403, 'account_deleted', 'This account was deleted.'),
      () => err(403, 'account_suspended', 'This account is suspended.'),
    ]) {
      const { io, store } = setup()
      await store.save(S, cred)
      stub(answer)
      expect(await polytropeCommand(['logout'], io)).toBe(1)
      expect(io.stderr).toBe(
        'Removed the token from this machine; Polytrope was not told: sign this device out in Settings, Devices.\n',
      )
      expect(await store.load(S)).toBeNull()
    }
  })

  it('logout that cannot remove the token says where it remains, exit 1', async () => {
    const { io, store, env } = setup()
    await store.save(S, cred)
    // A folder named as the temporary copy, with a file in it: the file cannot be rewritten.
    const tmp = join(env.STELLARATOR_HOME, 'auth', `credentials.json.${process.pid}.tmp`)
    mkdirSync(tmp)
    writeFileSync(join(tmp, 'x'), '')
    stub(() => new Response(null, { status: 204 }))
    expect(await polytropeCommand(['logout'], io)).toBe(1)
    expect(io.stderr).toBe(
      `Polytrope signed this device out, but the token could not be removed from ${join(env.STELLARATOR_HOME, 'auth', 'credentials.json')} and ${tmp}: delete it there.\n`,
    )
  })

  it('logout signs out the token a crashed save left in a temporary copy, and deletes the copy', async () => {
    const { io, store, env } = setup()
    await store.save(S, cred)
    const tmp = join(env.STELLARATOR_HOME, 'auth', 'credentials.json.999999999.tmp')
    writeFileSync(tmp, JSON.stringify({ [S]: { ...cred, token: 'plt_LOST' } }))
    const calls = stub(() => new Response(null, { status: 204 }))
    expect(await polytropeCommand(['logout'], io)).toBe(0)
    expect(calls.map((c) => (c.init.headers as Record<string, string>).authorization)).toEqual([
      `Bearer ${TOKEN}`,
      'Bearer plt_LOST',
    ])
    expect(io.stderr).toBe('Signed out of Polytrope.\n')
    expect(readdirSync(join(env.STELLARATOR_HOME, 'auth'))).toEqual(['credentials.json'])
  })

  it('logout with nothing stored says so and exits 0', async () => {
    const { io } = setup()
    const calls = stub(() => new Response(null, { status: 204 }))
    expect(await polytropeCommand(['logout'], io)).toBe(0)
    expect(io.stderr).toBe('Not signed in.\n')
    expect(calls.length).toBe(0)
  })

  it('whoami prints the email, device and balance', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = stub(() =>
      json(200, { email: 'ada@example.com', name: 'Ada', balanceLeftUsd: 4.2 }),
    )
    expect(await polytropeCommand(['whoami'], io)).toBe(0)
    expect(io.stdout).toBe(`ada@example.com on ada-laptop\nBalance: $4.20\nServer: ${S}\n`)
    expect(calls[0].url).toBe(`${S}/v1/me`)
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`)
    expect(io.stdout + io.stderr).not.toContain(TOKEN)
  })

  it('whoami shows no balance line value when there is none, and no server line for the default', async () => {
    const { io, store } = setup('https://api.polytrope.ai')
    await store.save('https://api.polytrope.ai', cred)
    stub(() => json(200, { email: 'ada@example.com', balanceLeftUsd: null }))
    expect(await polytropeCommand(['whoami'], io)).toBe(0)
    expect(io.stdout).toBe('ada@example.com on ada-laptop\nBalance: none shown\n')
  })

  it('whoami and a refusal escape what the server sends', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    stub(() => json(200, { email: 'ada@example.com\x1b[2K', balanceLeftUsd: 1 }))
    expect(await polytropeCommand(['whoami'], io)).toBe(0)
    expect(io.stdout.split('\n')[0]).toBe('ada@example.com\\x1b[2K on ada-laptop')
    const r = setup()
    await r.store.save(S, cred)
    stub(() => err(500, 'internal', 'Broke\x1b]52;c;aGk=\x07 now.'))
    expect(await polytropeCommand(['whoami'], r.io)).toBe(1)
    expect(r.io.stderr).toBe('Broke\\x1b]52;c;aGk=\\x07 now.\n')
  })

  it('whoami with nothing stored exits 1', async () => {
    const { io } = setup()
    stub(() => json(200, {}))
    expect(await polytropeCommand(['whoami'], io)).toBe(1)
    expect(io.stderr).toBe('Not signed in to Polytrope. Run stellarator login.\n')
  })

  it('an unauthenticated answer removes the stored token and says to sign in', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    stub(() => err(401, 'unauthenticated', 'Sign in again.'))
    expect(await polytropeCommand(['whoami'], io)).toBe(1)
    expect(io.stderr).toBe('Sign in again. Run stellarator login.\n')
    expect(await store.load(S)).toBeNull()
  })

  const model = (id: string, prompt: number | null, completion: number | null) => ({
    id,
    name: id,
    provider: 'x',
    contextLength: 1000,
    inputModalities: ['text'],
    outputModalities: ['text'],
    pricing: { promptPerMillion: prompt, completionPerMillion: completion },
  })
  it("models lists the gateway's own list for the account as it is, sorted, with no note", async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = stub(() =>
      json(200, {
        models: [
          {
            id: 'maker/model',
            name: 'Maker: Model',
            provider: 'maker',
            contextLength: 1000000,
            inputModalities: ['text', 'image'],
            outputModalities: ['text'],
            pricing: { promptPerMillion: 0.8, completionPerMillion: 4 },
            created: 1767225600,
          },
          model('a/model', 3, 15),
        ],
      }),
    )
    expect(await polytropeCommand(['models'], io)).toBe(0)
    expect(io.stdout).toBe('a/model  $3/$15 per M\nmaker/model  $0.8/$4 per M\n')
    expect(io.stderr).toBe('')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(`${S}/v1/gateway/models`)
  })

  it('models escapes a model id', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    stub(() => json(200, { models: [model('a/m\x1b[2K', 1, 2)] }))
    expect(await polytropeCommand(['models'], io)).toBe(0)
    expect(io.stdout).toBe('a/m\\x1b[2K  $1/$2 per M\n')
  })

  it('models with the gateway switched off prints its message, exit 1', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const off =
      'The terminal gateway is switched off for now. Stellarator still works with your own provider key.'
    stub(() => err(409, 'feature_off', off))
    expect(await polytropeCommand(['models'], io)).toBe(1)
    expect(io.stdout).toBe('')
    expect(io.stderr).toBe(`${off}\n`)
  })

  it('models with nothing stored exits 1', async () => {
    const { io } = setup()
    stub(() => json(200, []))
    expect(await polytropeCommand(['models'], io)).toBe(1)
    expect(io.stderr).toBe('Not signed in to Polytrope. Run stellarator login.\n')
  })
})

describe('agents and agent', () => {
  const sse = (...events: [number, string, unknown][]) =>
    new Response(
      events
        .map(
          ([seq, type, payload]) =>
            `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`,
        )
        .join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  const run = {
    id: 'r1',
    model: 'x/model-a',
    modelUsed: 'x/model-a',
    startedAt: '2026-11-20T10:00:00.000Z',
    finishedAt: '2026-11-20T10:00:04.000Z',
    stepCount: 2,
    costUsd: 0.004,
    usage: { inputTokens: 900, outputTokens: 20, cachedTokens: 0, reasoningTokens: 0 },
  }
  const RECEIPT =
    "x/model-a · 2 steps · 900 in, 0% cached · 20 out · $0.004 · 4 s · cost is the provider's price, before Polytrope's markup"
  const approval = (name: string) => ({
    approvalId: 'ap1',
    callId: 'c1',
    name,
    category: 'send',
    summary: 'Send the email to Bo?',
    expiresAt: '2026-11-21T10:00:00.000Z',
  })
  /** A card as GET /v1/approvals lists it, from the event that opened it. */
  const cardOf = (p: Record<string, unknown>) => ({
    id: p.approvalId,
    toolName: p.name,
    category: p.category,
    summary: p.summary,
    expiresAt: p.expiresAt,
    status: 'pending',
  })
  /**
   * Polytrope with one agent, Ada, whose run streams `events` and, after a decision, `after`. GET
   * /v1/approvals answers `cards` (by how many times it was asked), else the cards `events` opened.
   */
  const polytrope = (
    events: [number, string, unknown][],
    o: {
      after?: [number, string, unknown][]
      send?: Response
      cards?: (n: number) => { pending: unknown[]; decided: unknown[] }
    } = {},
  ) => {
    let streams = 0
    let asked = 0
    return stub((url, init) => {
      if (url.endsWith('/v1/approvals'))
        return json(
          200,
          o.cards?.(asked++) ?? {
            pending: events
              .filter(([, type]) => type === 'approval.requested')
              .map(([, , p]) => cardOf(p as Record<string, unknown>)),
            decided: [],
          },
        )
      if (url.endsWith('/v1/agents'))
        return json(200, [{ id: 'ag1', name: 'Ada', state: 'idle', model: 'x/model-a' }])
      if (url.endsWith('/v1/agents/ag1/messages'))
        return o.send ?? json(201, { message: { id: 'm1' }, run: { id: 'r1' } })
      if (url.includes('/v1/runs/r1/events'))
        return streams++ === 0 ? sse(...events) : sse(...(o.after ?? []))
      if (/\/v1\/approvals\/ap\d$/.test(url)) return json(200, { id: 'ap1', body: init.body })
      if (url.endsWith('/v1/runs/r1')) return json(200, run)
      return err(404, 'not_found', 'Nothing here.')
    })
  }
  const tty = (answer?: string) => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true })
    if (answer !== undefined) stdin.write(answer)
    return stdin
  }
  /** A terminal where `typed` was typed before anything was asked, and `answer` after each question. */
  const answering = (io: ReturnType<typeof setup>['io'], answer: string, typed?: string) => {
    const stdin = tty(typed)
    return {
      ...io,
      stdin,
      errTTY: true,
      err: (s: string) => {
        io.err(s)
        if (s === 'Approve? [y/N] ') setTimeout(() => stdin.write(answer), 5)
      },
    }
  }

  it('agents lists name, state and id, or says there are none', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    stub(() =>
      json(200, [
        { id: 'ag1', name: 'Ada', state: 'idle' },
        { id: 'ag2', name: 'Bo', state: 'paused' },
      ]),
    )
    expect(await polytropeCommand(['agents'], io)).toBe(0)
    expect(io.stdout).toBe('Ada  idle  ag1\nBo  paused  ag2\n')
    const empty = setup()
    await empty.store.save(S, cred)
    stub(() => json(200, []))
    expect(await polytropeCommand(['agents'], empty.io)).toBe(0)
    expect(empty.io.stdout).toBe('No agents yet. Make one in Polytrope.\n')
    const odd = setup()
    await odd.store.save(S, cred)
    stub(() => json(200, [{ id: 'ag1', name: 'Ada\u202e', state: 'idle' }]))
    expect(await polytropeCommand(['agents'], odd.io)).toBe(0)
    expect(odd.io.stdout).toBe('Ada\\u202e  idle  ag1\n')
  })

  it('agent sends the message, streams the reply and ends with the receipt', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([
      [1, 'tool.call', { callId: 'c1', name: 'web_search', title: 'Searched the web' }],
      [2, 'text.delta', { messageId: 'm2', delta: 'Hi' }],
      [3, 'run.finished', { status: 'finished', costUsd: 0.004 }],
    ])
    expect(await polytropeCommand(['agent', 'ada', 'hello'], io)).toBe(0)
    expect(io.stdout).toBe('Hi\n')
    expect(io.stderr).toBe(`· Searched the web\n${RECEIPT}\n`)
    expect(calls[1].init.body).toBe('{"text":"hello"}')
    for (const c of calls)
      expect((c.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`)
    expect(io.stdout + io.stderr).not.toContain(TOKEN)
  })

  it('agent says when the run waits in Polytrope for the plan to refill, and exits 2', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const endsAt = '2026-11-24T09:00:00.000Z'
    const local = new Date(endsAt)
    const pad = (n: number) => String(n).padStart(2, '0')
    const at = `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())} ${pad(local.getHours())}:${pad(local.getMinutes())}`
    stub((url) => {
      if (url.endsWith('/v1/agents'))
        return json(200, [{ id: 'ag1', name: 'Ada', state: 'idle', model: 'x/model-a' }])
      if (url.endsWith('/v1/agents/ag1/messages'))
        return json(201, { message: { id: 'm1' }, run: { id: 'r1' } })
      if (url.includes('/v1/runs/r1/events'))
        return new Response(': ping\n\n'.repeat(5), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      if (url.endsWith('/v1/runs/r1')) return json(200, { ...run, status: 'waiting_window' })
      if (url.endsWith('/v1/billing'))
        return json(200, {
          usage: {
            window: { percentUsed: 100, tokensLeft: 0, endsAt },
            week: { percentUsed: 40, tokensLeft: 9, endsAt: '2026-11-29T09:00:00.000Z' },
          },
        })
      return err(404, 'not_found', 'Nothing here.')
    })
    let t = 0
    expect(
      await polytropeCommand(['agent', 'ada', 'hello'], { ...io, now: () => (t += 15_000) }),
    ).toBe(2)
    expect(io.stderr).toBe(
      `Your plan is used up, so the run waits in Polytrope until it refills at ${at}.\n`,
    )
  })

  it('agent says at once when run.window parks the run, with its refill time, and exits 2', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const refillsAt = '2026-11-24T09:00:00.000Z'
    const d = new Date(refillsAt)
    const pad = (n: number) => String(n).padStart(2, '0')
    const at = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    const calls = polytrope([[1, 'run.window', { state: 'waiting_window', refillsAt }]])
    expect(await polytropeCommand(['agent', 'ada', 'hello'], io)).toBe(2)
    expect(io.stderr).toBe(
      `Your plan is used up, so the run waits in Polytrope until it refills at ${at}.\n`,
    )
    expect(calls.some((c) => c.url.endsWith('/v1/billing'))).toBe(false)
  })

  it('agent <name> --help prints the help and sends nothing; after -- it is the message', async () => {
    for (const flag of ['--help', '-h']) {
      const { io, store } = setup()
      await store.save(S, cred)
      const calls = polytrope([[1, 'run.finished', {}]])
      expect(await polytropeCommand(['agent', 'ada', flag], io)).toBe(0)
      expect(io.stdout).toBe(
        'Usage: stellarator agent <name> "<message>", or - to read the message from stdin, or -- before a message that starts with -.\n',
      )
      expect(calls).toHaveLength(0)
    }
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([[1, 'run.finished', {}]])
    expect(await polytropeCommand(['agent', 'ada', '--', '--help'], io)).toBe(0)
    expect(calls[1]?.init.body).toBe('{"text":"--help"}')
    const extra = setup()
    await extra.store.save(S, cred)
    const none = polytrope([])
    expect(await polytropeCommand(['agent', 'ada', '--', 'a', 'b'], extra.io)).toBe(1)
    expect(none).toHaveLength(0)
  })

  it('agent - reads the message from stdin, and an empty one is a usage error', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([[1, 'run.finished', {}]])
    const stdin = new PassThrough()
    stdin.end('  from a pipe\n')
    expect(await polytropeCommand(['agent', 'ada', '-'], { ...io, stdin })).toBe(0)
    expect(calls[1].init.body).toBe('{"text":"from a pipe"}')
    const blank = new PassThrough()
    blank.end('\n')
    const e = setup()
    expect(await polytropeCommand(['agent', 'ada', '-'], { ...e.io, stdin: blank })).toBe(1)
    expect(e.io.stderr).toBe(
      'Usage: stellarator agent <name> "<message>", or - to read the message from stdin, or -- before a message that starts with -.\n',
    )
    expect(await polytropeCommand(['agent', 'ada'], e.io)).toBe(1)
  })

  it('agent leaves a credential card waiting in Polytrope, exit 2', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([[1, 'approval.requested', approval('request_credential')]])
    expect(await polytropeCommand(['agent', 'ada', 'hello'], { ...io, stdin: tty('y\n') })).toBe(2)
    expect(io.stderr).toBe(
      'Ada asks for a credential: open Polytrope to give it.\nThe run waits for you in Polytrope.\n',
    )
    expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
  })

  it('agent asks on a TTY and approves on y', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([[1, 'approval.requested', approval('send_email')]], {
      after: [
        [2, 'text.delta', { messageId: 'm2', delta: 'Sent.' }],
        [3, 'run.finished', {}],
      ],
    })
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'yes\n'))).toBe(0)
    const decision = calls.find((c) => c.url.endsWith('/v1/approvals/ap1'))
    expect(decision?.init.body).toBe('{"decision":"approve"}')
    expect(io.stderr).toBe(
      `Ada asks to send (send_email): Send the email to Bo?\nApprove? [y/N] ${RECEIPT}\n`,
    )
    expect(io.stdout).toBe('Sent.\n')
  })

  it("agent leaves the agent's own question for Polytrope, exit 2", async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([
      [
        1,
        'approval.requested',
        { ...approval('ask_user'), category: 'read', summary: 'Which day suits you?' },
      ],
    ])
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(2)
    expect(io.stderr).toBe(
      'Ada asks a question: answer it in Polytrope.\nThe run waits for you in Polytrope.\n',
    )
    expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
  })

  it('agent answers only send and post cards; a payment, a deletion or anything else goes to Polytrope', async () => {
    for (const [category, line] of [
      ['pay', 'Ada asks to pay (send_email): Send the email to Bo?'],
      ['delete', 'Ada asks to delete (send_email): Send the email to Bo?'],
      ['run', 'Ada asks to run (send_email): Send the email to Bo?'],
      [undefined, 'Ada asks to use send_email: Send the email to Bo?'],
    ] as const) {
      const { io, store } = setup()
      await store.save(S, cred)
      const calls = polytrope([[1, 'approval.requested', { ...approval('send_email'), category }]])
      expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(2)
      expect(io.stderr).toBe(
        `${line}\nAnswer it in Polytrope.\nThe run waits for you in Polytrope.\n`,
      )
      expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
    }
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope(
      [[1, 'approval.requested', { ...approval('notion_post_page'), category: 'post' }]],
      {
        after: [[2, 'run.finished', {}]],
      },
    )
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(0)
    expect(io.stderr.split('\n')[0]).toBe(
      'Ada asks to post (notion_post_page): Send the email to Bo?',
    )
    expect(calls.find((c) => c.url.endsWith('/v1/approvals/ap1'))?.init.body).toBe(
      '{"decision":"approve"}',
    )
  })

  it('agent cuts the approval line at 300 characters, so the question stays in sight', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    polytrope(
      [[1, 'approval.requested', { ...approval('send_email'), summary: 'é'.repeat(2000) }]],
      {
        after: [[2, 'run.finished', {}]],
      },
    )
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'n\n'))).toBe(0)
    const line = io.stderr.split('\n')[0] as string
    expect(line).toHaveLength(300)
    expect(line.endsWith('é…')).toBe(true)
    expect(io.stderr).toContain('\nApprove? [y/N] ')
  })

  it('agent does not ask when stderr is not a terminal', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([[1, 'approval.requested', approval('send_email')]])
    expect(
      await polytropeCommand(['agent', 'ada', 'hello'], {
        ...io,
        stdin: tty('y\n'),
        errTTY: false,
      }),
    ).toBe(2)
    expect(io.stderr).toBe(
      'Ada asks to send (send_email): Send the email to Bo?\nAnswer it in Polytrope.\nThe run waits for you in Polytrope.\n',
    )
    expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
  })

  it('agent denies every later question at once after the input ends (^D)', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope(
      [
        [1, 'approval.requested', approval('send_email')],
        [2, 'approval.requested', { ...approval('send_email'), approvalId: 'ap2', callId: 'c2' }],
      ],
      { after: [[3, 'run.finished', {}]] },
    )
    calls.length = 0
    const stdin = tty()
    const r = {
      ...io,
      stdin,
      errTTY: true,
      err: (x: string) => {
        io.err(x)
        if (x === 'Approve? [y/N] ') setTimeout(() => stdin.end(), 5)
      },
    }
    expect(await polytropeCommand(['agent', 'ada', 'hello'], r)).toBe(0)
    const decided = calls.filter((c) => c.url.includes('/v1/approvals/'))
    expect(decided.map((c) => c.init.body)).toEqual(['{"decision":"deny"}', '{"decision":"deny"}'])
    expect(io.stderr.split('Approve? [y/N] \n')).toHaveLength(3)
  })

  it('agent drops a partial line typed before the question', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([[1, 'approval.requested', approval('send_email')]], {
      after: [[2, 'run.finished', {}]],
    })
    // A terminal in line mode: what is typed reaches the program on Enter, or at once in raw mode.
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      raw: false,
      held: '',
      setRawMode(on: boolean) {
        stdin.raw = on
        if (on && stdin.held) stdin.write(stdin.held)
        if (on) stdin.held = ''
        return stdin
      },
      type(text: string) {
        if (stdin.raw) stdin.write(text)
        else {
          stdin.held += text
          if (text.includes('\n')) {
            stdin.write(stdin.held)
            stdin.held = ''
          }
        }
      },
    })
    stdin.type('y')
    const r = {
      ...io,
      stdin,
      errTTY: true,
      err: (x: string) => {
        io.err(x)
        if (x === 'Approve? [y/N] ') setTimeout(() => stdin.type('\n'), 5)
      },
    }
    expect(await polytropeCommand(['agent', 'ada', 'hello'], r)).toBe(0)
    expect(calls.find((c) => c.url.endsWith('/v1/approvals/ap1'))?.init.body).toBe(
      '{"decision":"deny"}',
    )
    expect(stdin.raw).toBe(false)
  })

  it('agent leaves a card with no id for Polytrope, even on a TTY', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([
      [1, 'approval.requested', { ...approval('send_email'), approvalId: '' }],
    ])
    expect(await polytropeCommand(['agent', 'ada', 'hello'], { ...io, stdin: tty('y\n') })).toBe(2)
    expect(io.stderr).toBe(
      'Ada asks to send (send_email): Send the email to Bo?\nAnswer it in Polytrope.\nThe run waits for you in Polytrope.\n',
    )
    expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
  })

  it('agent denies on anything else', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([[1, 'approval.requested', approval('send_email')]], {
      after: [[2, 'run.finished', {}]],
    })
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'sure\n'))).toBe(0)
    const decision = calls.find((c) => c.url.endsWith('/v1/approvals/ap1'))
    expect(decision?.init.body).toBe('{"decision":"deny"}')
  })

  it('agent with no TTY leaves the card for Polytrope, exit 2', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([
      [1, 'elicitation.requested', { approvalId: 'q1' }],
      [2, 'approval.requested', approval('send_email')],
    ])
    expect(
      await polytropeCommand(['agent', 'ada', 'hello'], { ...io, stdin: new PassThrough() }),
    ).toBe(2)
    expect(io.stderr).toBe(
      'Ada asks a question: answer it in Polytrope.\n' +
        'Ada asks to send (send_email): Send the email to Bo?\nAnswer it in Polytrope.\n' +
        'The run waits for you in Polytrope.\n',
    )
    expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
  })

  it('agent says how a run failed or was cancelled, exit 1', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    polytrope([[1, 'run.failed', { code: 'model_error', message: 'The model broke.' }]])
    expect(await polytropeCommand(['agent', 'ada', 'hello'], io)).toBe(1)
    expect(io.stderr).toBe('The run failed: The model broke.\n')
    const c = setup()
    await c.store.save(S, cred)
    polytrope([[1, 'run.cancelled', {}]])
    expect(await polytropeCommand(['agent', 'ada', 'hello'], c.io)).toBe(1)
    expect(c.io.stderr).toBe('The run was cancelled.\n')
  })

  it('agent shows a refusal to send as Polytrope words it, exit 1', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    polytrope([], { send: err(409, 'agent_paused', 'Ada is paused. Resume her in Polytrope.') })
    expect(await polytropeCommand(['agent', 'ada', 'hello'], io)).toBe(1)
    expect(io.stderr).toBe('Ada is paused. Resume her in Polytrope.\n')
  })

  it('agent names an agent that is not there', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    polytrope([])
    expect(await polytropeCommand(['agent', 'cy', 'hello'], io)).toBe(1)
    expect(io.stderr).toBe('No agent is named cy. stellarator agents lists them.\n')
  })

  it('agent takes no answer typed before the question', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([[1, 'approval.requested', approval('send_email')]], {
      after: [[2, 'run.finished', {}]],
    })
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'n\n', 'y\n'))).toBe(0)
    const decision = calls.find((c) => c.url.endsWith('/v1/approvals/ap1'))
    expect(decision?.init.body).toBe('{"decision":"deny"}')
  })

  it('agent says when the card was already decided in Polytrope', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    let streams = 0
    stub((url) => {
      if (url.endsWith('/v1/agents')) return json(200, [{ id: 'ag1', name: 'Ada', state: 'idle' }])
      if (url.endsWith('/messages')) return json(201, { run: { id: 'r1' } })
      if (url.includes('/v1/runs/r1/events'))
        return streams++ === 0
          ? sse([1, 'approval.requested', approval('send_email')])
          : sse([2, 'run.finished', {}])
      if (url.endsWith('/v1/approvals'))
        return json(200, { pending: [cardOf(approval('send_email'))], decided: [] })
      if (url.endsWith('/v1/approvals/ap1'))
        return err(409, 'already_decided', 'This card was already decided.')
      return json(200, run)
    })
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(0)
    expect(io.stderr).toBe(
      'Ada asks to send (send_email): Send the email to Bo?\nApprove? [y/N] ' +
        `It was already decided in Polytrope.\n${RECEIPT}\n`,
    )
  })

  it('agent decides a card only as it was shown: one changed meanwhile is shown again and asked again, or sent to the app', async () => {
    const shown = approval('send_email')
    const paying = {
      ...cardOf(shown),
      toolName: 'stripe_create_payment',
      category: 'pay',
      summary: 'Pay Bo $500?',
    }
    {
      const { io, store } = setup()
      await store.save(S, cred)
      const calls = polytrope([[1, 'approval.requested', shown]], {
        cards: () => ({ pending: [paying], decided: [] }),
      })
      expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(2)
      expect(io.stderr).toBe(
        'Ada asks to send (send_email): Send the email to Bo?\nApprove? [y/N] ' +
          'The card changed in Polytrope.\nAda asks to pay (stripe_create_payment): Pay Bo $500?\n' +
          'Answer it in Polytrope.\nThe run waits for you in Polytrope.\n',
      )
      expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
    }
    {
      // Another send: asked again, and decided once it reads the same.
      const { io, store } = setup()
      await store.save(S, cred)
      const other = { ...cardOf(shown), summary: 'Send the email to Cy?' }
      const calls = polytrope([[1, 'approval.requested', shown]], {
        after: [[2, 'run.finished', {}]],
        cards: () => ({ pending: [other], decided: [] }),
      })
      expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(0)
      expect(io.stderr).toBe(
        'Ada asks to send (send_email): Send the email to Bo?\nApprove? [y/N] ' +
          'The card changed in Polytrope.\nAda asks to send (send_email): Send the email to Cy?\n' +
          `Approve? [y/N] ${RECEIPT}\n`,
      )
      expect(
        calls.filter((c) => c.url.endsWith('/v1/approvals/ap1')).map((c) => c.init.body),
      ).toEqual(['{"decision":"approve"}'])
    }
    for (const [what, expires] of [
      ['a later expiry', '2026-11-21T11:00:00.000Z'],
      ['another category', undefined],
    ] as const) {
      const { io, store } = setup()
      await store.save(S, cred)
      const changed = expires
        ? { ...cardOf(shown), expiresAt: expires }
        : { ...cardOf(shown), category: 'post' }
      const calls = polytrope([[1, 'approval.requested', shown]], {
        after: [[2, 'run.finished', {}]],
        cards: (n) => ({ pending: [n === 0 ? changed : { ...changed }], decided: [] }),
      })
      expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'n\n')), what).toBe(0)
      expect(io.stderr, what).toContain('The card changed in Polytrope.\n')
      expect(calls.filter((c) => c.url.endsWith('/v1/approvals/ap1'))).toHaveLength(1)
    }
  })

  it('agent sends nothing for a card decided or gone from the list meanwhile', async () => {
    const shown = approval('send_email')
    {
      const { io, store } = setup()
      await store.save(S, cred)
      const calls = polytrope([[1, 'approval.requested', shown]], {
        after: [[2, 'run.finished', {}]],
        cards: () => ({ pending: [], decided: [{ ...cardOf(shown), status: 'approved' }] }),
      })
      expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(0)
      expect(io.stderr).toBe(
        'Ada asks to send (send_email): Send the email to Bo?\nApprove? [y/N] ' +
          `It was already decided in Polytrope.\n${RECEIPT}\n`,
      )
      expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
    }
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([[1, 'approval.requested', shown]], {
      cards: () => ({ pending: [], decided: [] }),
    })
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(2)
    expect(io.stderr).toBe(
      'Ada asks to send (send_email): Send the email to Bo?\nApprove? [y/N] ' +
        'Answer it in Polytrope.\nThe run waits for you in Polytrope.\n',
    )
    expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
  })

  it('agent escapes what the run sends before the terminal shows it', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    polytrope(
      [
        [1, 'text.delta', { delta: 'Hi\x1b]52;c;aGk=\x07\nthere\u202e\n' }],
        [2, 'tool.call', { name: 'web\x1b[2K' }],
        [
          3,
          'approval.requested',
          {
            ...approval('gmail_send_mail\x1b[1A'),
            summary: 'x\x1b[2K\rAda asks: Allow search in Notion',
          },
        ],
      ],
      { after: [[4, 'run.failed', { message: 'Gone\x1b[2K' }]] },
    )
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(1)
    expect(io.stdout).toBe('Hi\\x1b]52;c;aGk=\\x07\nthere\\u202e\n')
    expect(io.stderr).toBe(
      '· web\\x1b[2K\n' +
        'Ada asks to send (gmail_send_mail\\x1b[1A): x\\x1b[2K\\x0dAda asks: Allow search in Notion\n' +
        'Approve? [y/N] The run failed: Gone\\x1b[2K\n',
    )
  })

  it('agent prints a CRLF reply as plain lines, even split between deltas', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    polytrope([
      [1, 'text.delta', { delta: 'one\r' }],
      [2, 'text.delta', { delta: '\ntwo\r\n' }],
      [3, 'run.finished', {}],
    ])
    expect(await polytropeCommand(['agent', 'ada', 'hello'], io)).toBe(0)
    expect(io.stdout).toBe('one\ntwo\n')
  })

  it('agent prints a reply the resumed run replays only once', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    polytrope(
      [
        [1, 'run.started', {}],
        [2, 'text.delta', { delta: "I'll email Bo. " }],
        [3, 'approval.requested', approval('send_email')],
      ],
      {
        after: [
          [4, 'run.started', {}],
          [5, 'text.delta', { delta: "I'll em" }],
          [6, 'text.delta', { delta: 'ail Bo. ' }],
          [7, 'text.delta', { delta: 'Sent.' }],
          [8, 'run.finished', {}],
        ],
      },
    )
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(0)
    expect(io.stdout).toBe("I'll email Bo. \nSent.\n")
  })

  it('agent says when a resumed run starts its reply over', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    polytrope(
      [
        [1, 'run.started', {}],
        [2, 'text.delta', { delta: "I'll email Bo." }],
        [3, 'approval.requested', approval('send_email')],
      ],
      {
        after: [
          [4, 'run.started', {}],
          [5, 'text.delta', { delta: 'Done instead.' }],
          [6, 'run.finished', {}],
        ],
      },
    )
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(0)
    expect(io.stdout).toBe("I'll email Bo.\nDone instead.\n")
    expect(io.stderr).toBe(
      'Ada asks to send (send_email): Send the email to Bo?\nApprove? [y/N] ' +
        `The reply starts over.\n${RECEIPT}\n`,
    )
  })

  it("agent shows a delegated agent's card and leaves it for Polytrope, exit 2", async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([
      [
        1,
        'delegate.approval',
        {
          callId: 'c1',
          runId: 'r2',
          agentId: 'ag2',
          agentName: 'Bo\x1b[2K',
          approvalId: 'ap9',
          status: 'pending',
          title: `Send the email to Cy?${'é'.repeat(400)}`,
        },
      ],
    ])
    expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(2)
    const [line, ...rest] = io.stderr.split('\n')
    expect(line?.startsWith('Bo\\x1b[2K asks (for Ada): Send the email to Cy?é')).toBe(true)
    expect(Array.from(line as string)).toHaveLength(300)
    expect(rest.join('\n')).toBe('Answer it in Polytrope.\nThe run waits for you in Polytrope.\n')
    expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
  })

  it('agent answers in the terminal only cards whose tool names a send or post verb, never one that runs code', async () => {
    for (const [name, category] of [
      ['browser_do', 'post'],
      ['shell_exec', 'post'],
      ['run_command', 'post'],
      ['github_execute_workflow', 'post'],
      ['send_and_run', 'send'],
      ['frobnicate', 'post'],
      ['notion_page', 'post'],
      // A pasted connector's slug is not the tool's own name: its verbless tools are posts too.
      ['share-box_python', 'post'],
      ['email_sql', 'post'],
      ['updates_apply_migration', 'post'],
      ['mark-s-tools_shell', 'post'],
      ['send_query', 'post'],
      // Polytrope's own memory, which later runs trust as instructions.
      ['update_memory', 'post'],
    ]) {
      const { io, store } = setup()
      await store.save(S, cred)
      const calls = polytrope([[1, 'approval.requested', { ...approval(name), category }]])
      expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(2)
      expect(io.stderr).toContain('\nAnswer it in Polytrope.\n')
      expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
    }
    for (const [name, category] of [
      ['gmail_send_email', 'send'],
      ['slackPostMessage', 'send'],
      ['create_note', 'post'],
      ['append_to_note', 'post'],
      ['update_note', 'post'],
      ['notion-update-pages', 'post'],
      ['share-box_share_file', 'post'],
    ]) {
      const { io, store } = setup()
      await store.save(S, cred)
      const calls = polytrope([[1, 'approval.requested', { ...approval(name), category }]], {
        after: [[2, 'run.finished', {}]],
      })
      expect(await polytropeCommand(['agent', 'ada', 'hello'], answering(io, 'y\n'))).toBe(0)
      expect(calls.find((c) => c.url.endsWith('/v1/approvals/ap1'))?.init.body).toBe(
        '{"decision":"approve"}',
      )
    }
  })

  /** A terminal that sends `bytes` the moment raw mode starts, as a key pressed then would. */
  const rawKey = (bytes: string) => {
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      raw: false,
      setRawMode(on: boolean) {
        stdin.raw = on
        if (on) stdin.write(bytes)
        return stdin
      },
    })
    return stdin
  }

  it('agent takes ^C pressed while the question opens as an interrupt: nothing decided, exit 130', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([[1, 'approval.requested', approval('send_email')]])
    const stdin = rawKey('\x03')
    expect(await polytropeCommand(['agent', 'ada', 'hello'], { ...io, stdin, errTTY: true })).toBe(
      130,
    )
    expect(calls.some((c) => c.url.includes('/v1/approvals/'))).toBe(false)
    expect(io.stderr.endsWith('\nThe run goes on in Polytrope.\n')).toBe(true)
    expect(io.stderr).not.toContain('Approve?')
    expect(stdin.raw).toBe(false)
  })

  it('agent takes ^D pressed while the question opens as the end of input: denied', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const calls = polytrope([[1, 'approval.requested', approval('send_email')]], {
      after: [[2, 'run.finished', {}]],
    })
    const stdin = rawKey('\x04')
    expect(await polytropeCommand(['agent', 'ada', 'hello'], { ...io, stdin, errTTY: true })).toBe(
      0,
    )
    expect(calls.find((c) => c.url.endsWith('/v1/approvals/ap1'))?.init.body).toBe(
      '{"decision":"deny"}',
    )
    expect(io.stderr).toContain('Approve? [y/N] \n')
  })

  it('agent on ^C says the run goes on, exit 130', async () => {
    const { io, store } = setup()
    await store.save(S, cred)
    const stop = new AbortController()
    polytrope([[1, 'approval.requested', approval('send_email')]])
    const stdin = tty()
    const done = polytropeCommand(['agent', 'ada', 'hello'], {
      ...io,
      stdin,
      errTTY: true,
      signal: stop.signal,
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(io.stderr).toContain('Approve? [y/N] ')
    stop.abort()
    expect(await done).toBe(130)
    expect(io.stderr.endsWith('Approve? [y/N] \nThe run goes on in Polytrope.\n')).toBe(true)
  })
})

describe('signedIn', () => {
  it('answers the server and credential, or throws not_signed_in', async () => {
    const { env, store } = setup()
    await expect(signedIn(env)).rejects.toMatchObject({
      status: 0,
      code: 'not_signed_in',
      message: 'Not signed in to Polytrope. Run stellarator login.',
    })
    await store.save(S, cred)
    expect(await signedIn(env)).toEqual({ server: S, credential: cred })
  })
})

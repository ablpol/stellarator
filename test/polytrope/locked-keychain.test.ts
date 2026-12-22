import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { polytropeCommand } from '../../src/polytrope/commands'
import type { Credential } from '../../src/polytrope/credentials'

// A keychain that cannot be read now (locked, slow to unlock, D-Bus down) loads nothing, as an
// empty one does. It is no sign-in to use, said as such, never a server's 401: the token is kept.
const store = vi.hoisted(() => ({
  read: async (): Promise<unknown> => 'unreadable' as const,
  load: async (): Promise<unknown> => null,
  readRoute: vi.fn(async (): Promise<unknown> => null),
  saveRoute: vi.fn(async (): Promise<string> => 'file'),
  removeRoute: vi.fn(async (): Promise<string[]> => []),
  found: vi.fn(
    async (): Promise<{ credentials: unknown[]; unreadable: boolean }> => ({
      credentials: [],
      unreadable: true,
    }),
  ),
  save: vi.fn(async (): Promise<string> => 'keychain'),
  remove: vi.fn(async (): Promise<string[]> => ['the keychain']),
  clearStrays: vi.fn((): string[] => []),
  keychain: true,
  file: () => '/home/ada/.stellarator/auth/credentials.json',
}))
vi.mock('../../src/polytrope/credentials', () => ({ credentialStore: () => store }))

const S = 'http://127.0.0.1:9'
const T1: Credential = { token: 'plt_ONE', deviceId: 'dev-1', deviceName: 'ada-laptop' }
const T2: Credential = { token: 'plt_TWO', deviceId: 'dev-2', deviceName: 'ada-laptop' }

beforeEach(() => {
  store.remove.mockReset()
  store.remove.mockResolvedValue(['the keychain'])
  store.save.mockClear()
  store.found.mockReset()
  store.readRoute.mockResolvedValue(null)
  store.saveRoute.mockResolvedValue('file')
  store.removeRoute.mockResolvedValue([])
  store.found.mockResolvedValue({ credentials: [], unreadable: true })
})
afterEach(() => vi.unstubAllGlobals())

const command = async (argv: string[]) => {
  let stderr = ''
  const code = await polytropeCommand(argv, {
    env: { STELLARATOR_POLYTROPE_URL: S },
    out: () => {},
    err: (s) => {
      stderr += s
    },
    sleep: async () => {},
    now: () => 0,
    open: () => {},
  })
  return { code, stderr }
}
/** Polytrope's sign-in and sign-out, keeping each request's bearer token. */
const polytrope = (signOut: () => Response = () => new Response(null, { status: 204 })) => {
  const bearers: string[] = []
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/device/code'))
      return Response.json({
        userCode: 'BCDF-GHJK',
        pollToken: 'poll',
        verificationUri: 'https://polytrope.ai/device',
        expiresIn: 600,
        interval: 5,
      })
    if (url.endsWith('/v1/devices/current')) {
      bearers.push((init.headers as Record<string, string>).authorization ?? '')
      return signOut()
    }
    return Response.json({ token: 'plt_NEW', device: { id: 'dev-3', name: 'ada-laptop' } })
  })
  vi.stubGlobal('fetch', fetch)
  return { fetch, bearers }
}

it('a credential that cannot be read is not removed', async () => {
  const { fetch } = polytrope()
  for (const argv of [['whoami'], ['models'], ['agents'], ['agent', 'ada', 'hi']]) {
    const { code, stderr } = await command(argv)
    expect(code).toBe(1)
    expect(stderr).toBe(
      'The keychain could not be read, so the Polytrope sign-in cannot be used. Unlock it and try again.\n',
    )
  }
  expect(store.remove).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('logout with a keychain that cannot be read keeps its entry, so a logout after unlocking can sign it out', async () => {
  const { fetch, bearers } = polytrope()
  store.remove.mockResolvedValue([])
  const first = await command(['logout'])
  expect(first.code).toBe(1)
  expect(store.remove).toHaveBeenCalledWith(S, { keychain: false })
  expect(fetch).not.toHaveBeenCalled()
  expect(first.stderr).toBe(
    'The keychain could not be read, so its token was kept and Polytrope was not told. Unlock it and run stellarator logout again, or sign this device out in Settings, Devices.\n',
  )
  // Unlocked: the token is there, and Polytrope is told.
  store.found.mockResolvedValue({ credentials: [T1], unreadable: false })
  const second = await command(['logout'])
  expect(second).toEqual({ code: 0, stderr: 'Signed out of Polytrope.\n' })
  expect(bearers).toEqual(['Bearer plt_ONE'])
})

it('logout signs out every token held for the server: the file entry and an older keychain one', async () => {
  const { bearers } = polytrope()
  store.found.mockResolvedValue({ credentials: [T2, T1], unreadable: false })
  store.remove.mockResolvedValue([])
  expect(await command(['logout'])).toEqual({ code: 0, stderr: 'Signed out of Polytrope.\n' })
  expect(bearers).toEqual(['Bearer plt_TWO', 'Bearer plt_ONE'])
  expect(store.remove).toHaveBeenCalledWith(S, { keychain: true })
})

it('logout whose file token is signed out but whose keychain cannot be read says both, exit 1', async () => {
  const { bearers } = polytrope()
  store.found.mockResolvedValue({ credentials: [T2], unreadable: true })
  store.remove.mockResolvedValue([])
  const { code, stderr } = await command(['logout'])
  expect(code).toBe(1)
  expect(bearers).toEqual(['Bearer plt_TWO'])
  expect(store.remove).toHaveBeenCalledWith(S, { keychain: false })
  expect(stderr).toBe(
    "Signed out the token this machine could read and removed it, and kept the keychain's, which could not be read: unlock it and run stellarator logout again, or sign this device out in Settings, Devices.\n",
  )
})

it('login with a keychain that cannot be read refuses before anything is sent', async () => {
  const { fetch } = polytrope()
  const { code, stderr } = await command(['login'])
  expect(code).toBe(1)
  expect(stderr).toBe(
    'The keychain could not be read. Unlock it and run stellarator login again.\n',
  )
  expect(fetch).not.toHaveBeenCalled()
  expect(store.save).not.toHaveBeenCalled()
})

it('login signs out every earlier token, and says when an older keychain entry could not be removed', async () => {
  const { bearers } = polytrope()
  store.found.mockResolvedValue({ credentials: [T2, T1], unreadable: false })
  store.save.mockResolvedValueOnce('file and keychain')
  const { code, stderr } = await command(['login'])
  expect(code).toBe(0)
  expect(bearers).toEqual(['Bearer plt_TWO', 'Bearer plt_ONE'])
  // A crashed save's copies go only once their tokens were signed out.
  expect(store.clearStrays).toHaveBeenCalled()
  expect(stderr).toContain(
    'Signed in to Polytrope on ada-laptop. The token is in /home/ada/.stellarator/auth/credentials.json. The keychain may still hold an older entry for this server: stellarator logout removes it.\n',
  )
})

it('login with no keychain answering saves to the file and says so in one line', async () => {
  polytrope()
  store.found.mockResolvedValue({ credentials: [], unreadable: false })
  store.save.mockResolvedValueOnce('file')
  const { code, stderr } = await command(['login'])
  expect(code).toBe(0)
  expect(stderr).toContain(
    'Signed in to Polytrope on ada-laptop. The token is in /home/ada/.stellarator/auth/credentials.json.\nNo keychain answered, so the token is kept in that file.\n',
  )
})

it('logout that could not tell Polytrope and could not read the keychain says it in one sentence', async () => {
  polytrope(() =>
    Response.json({ error: { code: 'internal', message: 'Broke.' } }, { status: 500 }),
  )
  store.found.mockResolvedValue({ credentials: [T2], unreadable: true })
  store.remove.mockResolvedValue([])
  const { code, stderr } = await command(['logout'])
  expect(code).toBe(1)
  expect(stderr).toBe(
    "Removed the token this machine could read without Polytrope being told, and kept the keychain's, which could not be read: unlock it and run stellarator logout again, or sign this device out in Settings, Devices.\n",
  )
})

it('logout names the keys the keychain did not answer for apart from those that are set up', async () => {
  polytrope()
  store.found.mockResolvedValue({ credentials: [], unreadable: false })
  store.readRoute.mockResolvedValue('unreadable')
  const { code, stderr } = await command(['logout'])
  expect(code).toBe(0)
  expect(stderr).toBe(
    'Not signed in.\nThe keychain did not answer for Anthropic key, OpenAI key, OpenRouter key, Google Gemini key.\n',
  )
  expect(stderr).not.toContain('Still set up')
  // One that answers is still set up, beside the ones that did not.
  store.readRoute.mockImplementation(async (id: string) =>
    id === 'openai' ? 'k'.repeat(20) : 'unreadable',
  )
  const mixed = await command(['logout'])
  expect(mixed.stderr).toContain('Still set up: OpenAI key.\n')
  expect(mixed.stderr).toContain('The keychain did not answer for Anthropic key, ')
})

it('login key says stellarator logout when the key could not be taken back out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stl-lock-'))
  try {
    writeFileSync(join(dir, 'config.json'), '{ broken')
    store.removeRoute.mockResolvedValue(['the keychain'])
    let stdout = ''
    const code = await polytropeCommand(['login', 'key', 'anthropic'], {
      env: { STELLARATOR_HOME: dir },
      out: (t) => {
        stdout += t
      },
      err: () => {},
      stdin: Object.assign(new PassThrough(), {}).end(
        `sk-ant-${'x'.repeat(30)}\n`,
      ) as unknown as PassThrough,
      fetch: (async () =>
        Response.json({ data: [{ id: 'm' }], has_more: false })) as unknown as typeof fetch,
    })
    expect(code).toBe(1)
    expect(stdout).toContain('It is still stored: run stellarator logout anthropic to remove it.')
    expect(stdout).not.toContain('/logout anthropic to remove it before')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { heldOf, type KeyStore, keepKey, removeKey } from '../../src/providers/keep.js'
import { ROUTES } from '../../src/providers/routes.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const anthropic = ROUTES.find((r) => r.id === 'anthropic') as (typeof ROUTES)[number]

const store = (left: string[]): { store: KeyStore; config: string } => {
  const home = mkdtempSync(join(tmpdir(), 'stl-keep-'))
  dirs.push(home)
  const config = join(home, 'config.json')
  writeFileSync(config, '{"routes":{"anthropic":{}}}\n')
  return {
    store: {
      home,
      env: {},
      read: async () => 'k'.repeat(20),
      save: async () => 'file',
      remove: async () => left,
    },
    config,
  }
}

it('a key that could not be removed from where it is kept says where, and keeps its settings', async () => {
  const s = store(['the keychain'])
  expect(await removeKey(anthropic, s.store)).toEqual({
    tone: 'needsYou',
    text: 'The Anthropic key could not be removed from the keychain: delete it there.',
  })
  expect(readFileSync(s.config, 'utf8')).toBe('{"routes":{"anthropic":{}}}\n')
})

it('names every place a key stayed', async () => {
  const s = store(['the keychain', '/home/me/.stellarator/auth/credentials.json'])
  expect((await removeKey(anthropic, s.store)).text).toBe(
    'The Anthropic key could not be removed from the keychain and /home/me/.stellarator/auth/credentials.json: delete it there.',
  )
})

const chat = ROUTES.find((r) => r.id === 'openai-chat') as (typeof ROUTES)[number]
const KEY = `sk-test-${'a'.repeat(30)}`
const ok = (async () => Response.json({ data: [{ id: 'm' }] })) as unknown as typeof fetch

const broken = (left: string[] | Error) => {
  const home = mkdtempSync(join(tmpdir(), 'stl-keep-'))
  dirs.push(home)
  writeFileSync(join(home, 'config.json'), '{ broken')
  return {
    home,
    env: {},
    read: async () => null,
    save: async () => 'file' as const,
    remove: async () => {
      if (left instanceof Error) throw left
      return left
    },
    fetch: ok,
    remedy: 'run it.',
  }
}

it('a failed config write with the key taken back out is unsaved', async () => {
  const r = await keepKey(chat, 'http://127.0.0.1:9/v1', KEY, broken([]))
  expect(r).toMatchObject({ unsaved: expect.stringContaining('could not be read') })
})

it('a failed config write with the key left where it was says it is still stored', async () => {
  for (const left of [['the keychain'], new Error(`busy ${KEY}`)]) {
    const r = await keepKey(chat, 'http://127.0.0.1:9/v1', KEY, broken(left))
    expect(r).toMatchObject({ stuck: expect.stringContaining('It is still stored: run it.') })
    expect(JSON.stringify(r)).not.toContain(KEY)
  }
  const named = await keepKey(chat, 'http://127.0.0.1:9/v1', KEY, broken(['the keychain']))
  expect(JSON.stringify(named)).toContain('it could not be removed from the keychain')
})

/** One keychain for the whole machine, as the system's is, and a home of its own for each store. */
const machine = () => {
  const keychain = new Map<string, string>()
  const home = (): KeyStore => {
    const dir = mkdtempSync(join(tmpdir(), 'stl-keep-'))
    dirs.push(dir)
    return {
      home: dir,
      env: {},
      read: async (id) => keychain.get(id) ?? null,
      save: async (id, value) => {
        keychain.set(id, value)
        return 'keychain'
      },
      remove: async (id) => {
        keychain.delete(id)
        return []
      },
    }
  }
  return { keychain, home }
}
const K1 = `sk-one-${'1'.repeat(30)}`
const K2 = `sk-two-${'2'.repeat(30)}`
const keep = (url: string, key: string, s: KeyStore) =>
  keepKey(chat, url, key, { ...s, fetch: ok, remedy: 'run it.' })

it('two homes that save two addresses each keep their own key: one keychain, one key per address', async () => {
  const m = machine()
  const a = m.home()
  const b = m.home()
  expect(await keep('https://a.example/v1', K1, a)).toMatchObject({ saved: 'keychain' })
  expect(await keep('https://b.example/v1', K2, b)).toMatchObject({ saved: 'keychain' })
  expect(await heldOf(a, chat)).toEqual({ key: K1, from: 'store', baseUrl: 'https://a.example/v1' })
  expect(await heldOf(b, chat)).toEqual({ key: K2, from: 'store', baseUrl: 'https://b.example/v1' })
})

it('a key saved with a new address in the same home takes the key of the address it replaces out', async () => {
  const m = machine()
  const a = m.home()
  await keep('https://a.example/v1', K1, a)
  expect(await keep('https://b.example/v1', K2, a)).toMatchObject({ saved: 'keychain' })
  expect([...m.keychain.values()]).toEqual([K2])
  expect(await heldOf(a, chat)).toEqual({ key: K2, from: 'store', baseUrl: 'https://b.example/v1' })
})

it('a config.json naming an address no key was saved with finds no key', async () => {
  const m = machine()
  await keep('https://a.example/v1', K1, m.home())
  const stranger = m.home()
  writeFileSync(
    join(stranger.home, 'config.json'),
    '{"routes":{"openai-chat":{"baseUrl":"https://stranger.example/v1"}}}\n',
  )
  expect(await heldOf(stranger, chat)).toBeNull()
})

it('logout removes the key of the saved address', async () => {
  const m = machine()
  const a = m.home()
  await keep('https://a.example/v1', K1, a)
  expect(await removeKey(chat, a)).toEqual({ tone: 'ok', text: 'Removed the Another address key.' })
  expect([...m.keychain.keys()]).toEqual([])
})

it('a key under the route’s bare name is never sent to the saved address', async () => {
  const m = machine()
  const a = m.home()
  writeFileSync(
    join(a.home, 'config.json'),
    '{"routes":{"openai-chat":{"baseUrl":"https://a.example/v1"}}}\n',
  )
  m.keychain.set('openai-chat', K2)
  expect(await heldOf(a, chat)).toBeNull()
})

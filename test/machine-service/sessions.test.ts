import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  diskSessions,
  SESSIONS_MAX,
  savedItems,
  titleOf,
} from '../../src/machine-service/sessions.js'
import { itemSchema } from '../../src/machines/index.js'
import { openSession, readSaved } from '../../src/session/session.js'

vi.mock('../../src/session/session.js', async (original) => {
  const real = await original<typeof import('../../src/session/session.js')>()
  return { ...real, readSaved: vi.fn(real.readSaved) }
})

// Real sessions, made with openSession in temporary folders; nothing here is a stand-in for the disk.

let home: string
let base: string
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-sessions-')))
  home = join(base, 'home')
  await mkdir(home)
  vi.mocked(readSaved).mockClear()
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(base, { recursive: true, force: true })
})

const folder = async (name: string) => {
  const path = join(base, name)
  await mkdir(path, { recursive: true })
  return path
}
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** A session of `cwd` that ran a turn: the prompt, the messages and the status it ended in. */
async function made(
  cwd: string,
  o: {
    prompt?: string | null
    status?: 'complete' | 'incomplete'
    messages?: unknown[]
    local?: true
    name?: string
  } = {},
) {
  const session = await openSession({ home, cwd, ...(o.local && { local: true as const }) })
  if (o.name) await session.setName(o.name)
  if (o.prompt !== null) await session.beginTurn(o.prompt ?? 'hello there')
  await session.save({
    ...session.state,
    messages: (o.messages ?? [
      { role: 'user', content: 'hello there' },
    ]) as typeof session.state.messages,
    status: o.status ?? 'complete',
  } as typeof session.state)
  const id = session.id
  await session.close()
  return id
}

it('lists sessions of approved folders and of folders below them, newest first, 50 at most', async () => {
  const shop = await folder('shop')
  const below = await folder('shop/web')
  const a = await made(shop, { prompt: 'first' })
  await wait(5)
  const b = await made(below, { prompt: 'second' })
  await wait(5)
  const c = await made(shop, { prompt: 'third' })
  const list = await diskSessions({ home, folders: [shop] })
  expect(list.map((s) => s.id)).toEqual([c, b, a])
  expect(list[1]).toMatchObject({ cwd: below, title: 'second', state: 'done', held: false })
  expect(list[0]?.at).toBeGreaterThan(0)
})

it('lists nothing of a folder that is not approved, of shop-old beside shop, or of a folder that is gone', async () => {
  const shop = await folder('shop')
  const old = await folder('shop-old')
  const other = await folder('other')
  const gone = await folder('gone')
  await made(old)
  await made(other)
  await made(gone)
  const mine = await made(shop)
  await rm(gone, { recursive: true })
  const list = await diskSessions({ home, folders: [shop, gone] })
  expect(list.map((s) => s.id)).toEqual([mine])
})

it('never lists a --local session', async () => {
  const shop = await folder('shop')
  await made(shop, { local: true })
  const open = await made(shop)
  expect((await diskSessions({ home, folders: [shop] })).map((s) => s.id)).toEqual([open])
})

it('stopped is a saved state that is not complete with a turn run; a finished one is done', async () => {
  const shop = await folder('shop')
  const stopped = await made(shop, { status: 'incomplete' })
  const done = await made(shop, { status: 'complete' })
  const noTurn = await made(shop, { status: 'incomplete', prompt: null })
  const by = Object.fromEntries(
    (await diskSessions({ home, folders: [shop] })).map((s) => [s.id, s.state]),
  )
  expect(by).toEqual({ [stopped]: 'stopped', [done]: 'done', [noTurn]: 'done' })
})

it('held says a live process has it', async () => {
  const shop = await folder('shop')
  const free = await made(shop)
  const session = await openSession({ home, cwd: shop })
  const list = await diskSessions({ home, folders: [shop] })
  expect(list.find((s) => s.id === session.id)?.held).toBe(true)
  expect(list.find((s) => s.id === free)?.held).toBe(false)
  await session.close()
})

it('titleOf is the name, else the first line, 120 characters at most', () => {
  expect(titleOf({ name: 'Fix it', firstLine: 'x' })).toBe('Fix it')
  expect(titleOf({ firstLine: 'one\ntwo' })).toBe('one')
  expect(titleOf({ firstLine: 'y'.repeat(300) })).toHaveLength(120)
  expect(titleOf({ name: 'n'.repeat(300), firstLine: '' })).toHaveLength(120)
})

it('savedItems is what resume would show, and takes no lock', async () => {
  const shop = await folder('shop')
  const id = await made(shop, {
    messages: [
      { role: 'user', content: 'what is here' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a file' }] },
    ],
  })
  const got = await savedItems({ home, cwd: shop, id })
  expect(got?.process).toMatch(/^saved-\d+$/)
  expect(got?.items.map((i) => i.kind)).toEqual(['user', 'text'])
  for (const item of got?.items ?? []) itemSchema.parse(item)
  // A second open of it still succeeds meanwhile.
  const again = await openSession({ home, cwd: shop, resume: id })
  await again.close()
  expect(await savedItems({ home, cwd: shop, id: 'nope' })).toBeUndefined()
})

it('savedItems of a --local session is nothing', async () => {
  const shop = await folder('shop')
  const id = await made(shop, { local: true })
  expect(await savedItems({ home, cwd: shop, id })).toBeUndefined()
})

const tree = async (dir: string): Promise<string> => {
  const hash = createHash('sha256')
  for (const name of (await readdir(dir, { recursive: true })).sort()) {
    const path = join(dir, name)
    const info = await stat(path)
    hash.update(`${name}:${info.mtimeMs}:${info.isFile() ? await readFile(path, 'utf8') : ''}`)
  }
  return hash.digest('hex')
}

it('reading changes nothing on disk', async () => {
  const shop = await folder('shop')
  const id = await made(shop, { status: 'incomplete' })
  const before = await tree(join(home, 'sessions'))
  await diskSessions({ home, folders: [shop] })
  await savedItems({ home, cwd: shop, id })
  expect(await tree(join(home, 'sessions'))).toBe(before)
})

it('reads the saved state of the newest 50 only', async () => {
  const shop = await folder('shop')
  const dirs: string[] = []
  for (let i = 0; i < 200; i++) {
    const session = await openSession({ home, cwd: shop })
    dirs.push(session.dir)
    await session.close()
  }
  // Each folder's time is its place in the line: the last made is the newest.
  const start = Date.now() / 1000 - 10_000
  await Promise.all(dirs.map((dir, i) => utimes(dir, start + i, start + i)))
  const list = await diskSessions({ home, folders: [shop] })
  expect(SESSIONS_MAX).toBe(50)
  expect(list).toHaveLength(50)
  expect(vi.mocked(readSaved)).toHaveBeenCalledTimes(50)
  expect(list[0]?.id).toBe(dirs.at(-1)?.split('/').at(-1))
})

it("a key that is in the environment now is masked in an old step's output", async () => {
  const key = 'zz-not-a-known-shape-0123456789abcdef'
  vi.stubEnv('OPENAI_API_KEY', key)
  const shop = await folder('shop')
  const id = await made(shop, {
    messages: [
      { role: 'user', content: 'run it' },
      { type: 'function_call', callId: 'c1', name: 'bash', arguments: '{"command":"env"}' },
      { type: 'function_call_output', callId: 'c1', output: `OPENAI_API_KEY=${key}` },
    ],
  })
  const got = await savedItems({ home, cwd: shop, id })
  const text = JSON.stringify(got)
  expect(text).not.toContain(key)
  expect(text).toContain('[redacted]')
})

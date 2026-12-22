import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { homedir, hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { LOST_TOOL_OUTPUT, type Logger, runLoop } from '../../src/engine/index.js'
import { SYSTEM_DIRS, systemProgram } from '../../src/safety/sandbox.js'
import {
  forkSession,
  hadSessionsBefore,
  listSessions,
  lockHolder,
  machineOf,
  openSession,
  projectDir,
  readMeta,
  readSaved,
  type Session,
  startOf,
} from '../../src/session/session.js'

// The container runs as root, where a read-only folder does not stop a rename, so the rename
// failure is made directly; so is a filesystem without hard links, and a write that lands while
// a rewind is copying.
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    rename: vi.fn(fs.rename),
    link: vi.fn(fs.link),
    copyFile: vi.fn(fs.copyFile),
    open: vi.fn(fs.open),
    readFile: vi.fn(fs.readFile),
    readdir: vi.fn(fs.readdir),
  }
})
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) }
})
const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

let home: string
const cwd = '/work/project'
/** What a lock records, and what this process's locks hold. */
const holderOf = async (lock: string) => JSON.parse(await readFile(lock, 'utf8'))
const me = { host: hostname(), pid: process.pid }

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-session-')))
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

test('a new session makes its folder 0700 under the hashed project folder', async () => {
  const session = await openSession({ home, cwd })
  expect(session.dir).toMatch(/\/sessions\/[0-9a-f]{16}\//)
  expect(session.dir.endsWith(session.id)).toBe(true)
  expect((await stat(session.dir)).mode & 0o777).toBe(0o700)
  expect(session.state).toMatchObject({ id: session.id, messages: [], status: 'in_progress' })
  expect(session.instructions).toBeNull()
})

test('a saved state comes back on resume, and state.json is 0600', async () => {
  const session = await openSession({ home, cwd })
  const state = { ...session.state, messages: [{ role: 'user', content: 'hi' }] }
  await session.save(state)
  expect((await stat(join(session.dir, 'state.json'))).mode & 0o777).toBe(0o600)
  const again = await openSession({ home, cwd, resume: session.id })
  expect(again.id).toBe(session.id)
  expect(again.state).toEqual(state)
})

test('two saves at once do not interleave: the last one called is what stays', async () => {
  const session = await openSession({ home, cwd })
  await Promise.all([
    session.save({ ...session.state, messages: 'first' }),
    session.save({ ...session.state, messages: 'second' }),
  ])
  const again = await openSession({ home, cwd, resume: session.id })
  expect(again.state.messages).toBe('second')
  expect((await readdir(session.dir)).sort()).toEqual(['files', 'meta.json', 'state.json'])
})

test('a save whose rename fails rejects naming the path and keeps the earlier state.json', async () => {
  const session = await openSession({ home, cwd })
  await session.save({ ...session.state, messages: 'kept' })
  const file = join(session.dir, 'state.json')
  const before = await readFile(file)
  vi.mocked(rename).mockRejectedValueOnce(
    Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
  )
  await expect(session.save({ ...session.state, messages: 'lost' })).rejects.toThrow(file)
  expect(await readFile(file)).toEqual(before)
  expect((await readdir(session.dir)).filter((name) => name.includes('tmp'))).toEqual([])
})

test('event appends whole lines that each parse, with the time added', async () => {
  const session = await openSession({ home, cwd })
  await session.event({ type: 'start', model: 'm' })
  await session.event({ type: 'tool', name: 'read' })
  const lines = (await readFile(join(session.dir, 'events.jsonl'), 'utf8')).trimEnd().split('\n')
  const events = lines.map((line) => JSON.parse(line))
  expect(events).toMatchObject([
    { type: 'start', model: 'm' },
    { type: 'tool', name: 'read' },
  ])
  for (const event of events) expect(typeof event.at).toBe('number')
})

test('snapshot keeps the first bytes of a path once, and records a file that did not exist', async () => {
  const session = await openSession({ home, cwd })
  const file = join(home, 'outside.txt')
  await writeFile(file, 'before')
  await session.snapshot(file)
  await writeFile(file, 'after')
  await Promise.all([session.snapshot(file), session.snapshot(file)])
  const missing = join(home, 'new.txt')
  await session.snapshot(missing)
  // A resumed session remembers what it already kept.
  const again = await openSession({ home, cwd, resume: session.id })
  await again.snapshot(file)
  const index = (await readFile(join(session.dir, 'files', 'index.jsonl'), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
  expect(index).toEqual([
    { path: file, n: 0, existed: true },
    { path: missing, n: 1, existed: false },
  ])
  expect(await readFile(join(session.dir, 'files', '0'), 'utf8')).toBe('before')
  expect((await stat(join(session.dir, 'files', '0'))).mode & 0o777).toBe(0o600)
  expect((await readdir(join(session.dir, 'files'))).sort()).toEqual(['0', 'index.jsonl'])
})

test('a torn last line of the snapshot index is dropped on resume; a bad line before it is an error', async () => {
  const session = await openSession({ home, cwd })
  await writeFile(join(home, 'a.txt'), 'a')
  await session.snapshot(join(home, 'a.txt'))
  const index = join(session.dir, 'files', 'index.jsonl')
  const whole = await readFile(index, 'utf8')
  // A crash in the middle of the next line's append.
  await writeFile(index, `${whole}{"path":"/x","n`)
  const again = await openSession({ home, cwd, resume: session.id })
  await writeFile(join(home, 'b.txt'), 'b')
  await again.snapshot(join(home, 'b.txt'))
  const lines = (await readFile(index, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  expect(lines).toEqual([
    { path: join(home, 'a.txt'), n: 0, existed: true },
    { path: join(home, 'b.txt'), n: 1, existed: true },
  ])
  await writeFile(index, `not json\n${whole}`)
  await expect(openSession({ home, cwd, resume: session.id })).rejects.toThrow(
    `Could not read ${index}`,
  )
})

test("resume: 'last' opens the newest of two; a missing or unsafe id is refused", async () => {
  const first = await openSession({ home, cwd })
  const second = await openSession({ home, cwd })
  expect(second.id > first.id).toBe(true)
  expect((await openSession({ home, cwd, resume: 'last' })).id).toBe(second.id)
  await expect(openSession({ home, cwd, resume: 'nope' })).rejects.toThrow(join(home, 'sessions'))
  await expect(openSession({ home, cwd, resume: '../x' })).rejects.toThrow(/not a session id/)
  await expect(openSession({ home, cwd, resume: '..' })).rejects.toThrow(/not a session id/)
  await expect(openSession({ home, cwd: '/other', resume: 'last' })).rejects.toThrow(/No session/)
})

test('instructions are frozen: set once, returned on resume, a different text refused', async () => {
  const session = await openSession({ home, cwd })
  const text = 'Be brief.\nÜnïcode ✓\n'
  await session.setInstructions(text)
  expect(session.instructions).toBe(text)
  const file = join(session.dir, 'instructions.txt')
  const bytes = await readFile(file)
  expect(bytes.toString('utf8')).toBe(text)
  const again = await openSession({ home, cwd, resume: session.id })
  expect(again.instructions).toBe(text)
  await again.setInstructions(text)
  await expect(again.setInstructions('Be long.')).rejects.toThrow(/instructions/)
  expect(await readFile(file)).toEqual(bytes)
})

type Json = Record<string, unknown>
const quiet: Logger = { info() {}, warn() {} }

test('a resumed state ending in a call with no output sends the lost-tool output and ends', async () => {
  const session = await openSession({ home, cwd })
  await session.save({
    ...session.state,
    messages: [
      { role: 'user', content: 'say hi' },
      { type: 'function_call', id: 'fc_1', callId: 'call-1', name: 'echo', arguments: '{}' },
    ],
  })
  const resumed = await openSession({ home, cwd, resume: 'last' })
  const reply = {
    type: 'message',
    id: 'msg_1',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'done', annotations: [] }],
  }
  const response = { id: 'gen-1', model: 'test/model', status: 'completed', output: [reply] }
  const bodies: Json[] = []
  const send = async (request: Request): Promise<Response> => {
    bodies.push((await request.json()) as Json)
    const sse = `data: ${JSON.stringify({ type: 'response.completed', response: { ...response, usage: {} } })}\n\ndata: [DONE]\n\n`
    return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
  }
  const end = await runLoop(
    {
      apiKey: 'test-key',
      baseUrl: 'https://model.test/api/v1',
      user: 'user-1',
      sessionId: resumed.id,
      instructions: 'Be brief.',
      tools: [],
      state: { loaded: resumed.state, save: resumed.save },
      input: null,
      request: () => ({ model: 'test/model' }),
      send,
      requestTimeoutMs: 60_000,
      maxSteps: 10,
      finalAnswer: true,
      signal: new AbortController().signal,
      log: quiet,
    },
    { async onModelCall() {} },
  )
  expect(end).toMatchObject({ status: 'done', reason: 'reply' })
  expect(bodies).toHaveLength(1)
  expect(bodies[0]?.input).toContainEqual(
    expect.objectContaining({
      type: 'function_call_output',
      call_id: 'call-1',
      output: LOST_TOOL_OUTPUT,
    }),
  )
  const saved = await openSession({ home, cwd, resume: resumed.id })
  expect(saved.state.status).toBe('complete')
})

test('the model round-trips, and a folder from before meta.json resumes with no model', async () => {
  const session = await openSession({ home, cwd })
  expect(session.model).toBeUndefined()
  await session.setModel('anthropic/claude-haiku-5-5')
  expect(session.model).toBe('anthropic/claude-haiku-5-5')
  const meta = join(session.dir, 'meta.json')
  expect((await stat(meta)).mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(meta, 'utf8'))).toEqual({
    model: 'anthropic/claude-haiku-5-5',
    cwd,
    since: 2,
  })
  expect((await openSession({ home, cwd, resume: session.id })).model).toBe(
    'anthropic/claude-haiku-5-5',
  )
  // A folder the first piece wrote: state and events only.
  const old = await openSession({ home, cwd })
  await old.save({ ...old.state, messages: [{ role: 'user', content: 'hi' }] })
  await rm(join(old.dir, 'meta.json'))
  const again = await openSession({ home, cwd, resume: old.id })
  expect(again.model).toBeUndefined()
  expect(again.turn).toBe(0)
  expect(await again.turns()).toEqual([])
})

test('a session held by a live process is refused naming the pid; a dead one is taken over', async () => {
  const session = await openSession({ home, cwd })
  const lock = `${session.dir}.lock`
  expect(await holderOf(lock)).toMatchObject(me)
  expect((await stat(lock)).mode & 0o777).toBe(0o600)
  // The parent of this process is alive and is not this one.
  await writeFile(lock, String(process.ppid))
  await expect(openSession({ home, cwd, resume: session.id })).rejects.toThrow(
    `Session ${session.id} is in use by process ${process.ppid}. Close it there, or start a new session.`,
  )
  const dead = spawnSync('true').pid
  await writeFile(lock, String(dead))
  const again = await openSession({ home, cwd, resume: session.id })
  expect(await holderOf(lock)).toMatchObject(me)
  await again.close()
  await expect(stat(lock)).rejects.toThrow(/ENOENT/)
})

test('beginTurn keeps the state before each turn and lists the turns', async () => {
  const session = await openSession({ home, cwd })
  expect(session.turn).toBe(0)
  const before = { ...session.state, messages: [{ role: 'user', content: 'one' }] }
  expect(await session.beginTurn('first line\nsecond line')).toBe(1)
  await session.save(before)
  expect(await session.beginTurn('x'.repeat(300))).toBe(2)
  expect(session.turn).toBe(2)
  const turns = await session.turns()
  expect(turns.map((t) => [t.n, t.prompt])).toEqual([
    [1, 'first line'],
    [2, 'x'.repeat(200)],
  ])
  const fork = await forkSession({ home, cwd, from: session, turn: 2 })
  expect(fork.state.messages).toEqual(before.messages)
  expect((await stat(join(session.dir, 'turns'))).mode & 0o777).toBe(0o700)
  expect((await stat(join(session.dir, 'turns.jsonl'))).mode & 0o777).toBe(0o600)
  const again = await openSession({ home, cwd, resume: session.id })
  expect(again.turn).toBe(2)
  expect(await again.turns()).toEqual(turns)
})

test('a crash before the turn line is written, or in the middle of it, leaves the turns readable', async () => {
  const session = await openSession({ home, cwd })
  await session.beginTurn('one')
  const file = join(session.dir, 'turns.jsonl')
  const whole = await readFile(file, 'utf8')
  // Turn 2's state was kept, then the line was cut short.
  await writeFile(join(session.dir, 'turns', '2.json'), JSON.stringify(session.state))
  await writeFile(file, `${whole}{"n":2,"at`)
  const again = await openSession({ home, cwd, resume: session.id })
  expect(again.turn).toBe(1)
  expect(await again.beginTurn('two')).toBe(2)
  expect((await again.turns()).map((t) => t.prompt)).toEqual(['one', 'two'])
  expect((await readFile(file, 'utf8')).trim().split('\n')).toHaveLength(2)
})

test('rewind puts back the conversation and the bytes each file had before the turn', async () => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-project-')))
  try {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'a.txt')
    await writeFile(file, 'original')
    const s0 = session.state
    await session.beginTurn('turn one')
    await session.snapshot(file)
    await writeFile(file, 'after one')
    const s1 = { ...session.state, messages: [{ role: 'user', content: 'turn one' }] }
    await session.save(s1)
    await session.beginTurn('turn two')
    await session.snapshot(file)
    await writeFile(file, 'after two')
    await session.save({ ...s1, messages: [...s1.messages, { role: 'user', content: 'turn two' }] })

    const back = await session.rewind(2)
    expect(back).toEqual({
      restored: ['a.txt'],
      yours: [],
      between: [],
      changed: [],
      why: {},
      copies: [],
      unrestorable: [],
      partial: false,
      skipped: [],
      prompt: 'turn two',
    })
    expect(await readFile(file, 'utf8')).toBe('after one')
    expect(session.state).toEqual(s1)
    expect(session.turn).toBe(1)
    expect((await session.turns()).map((t) => t.n)).toEqual([1])

    expect((await session.rewind(1)).restored).toEqual(['a.txt'])
    // Kept for the first rewind's undo, and gone once a second rewind replaces it.
    await expect(stat(join(session.dir, 'turns', '2.json'))).rejects.toThrow(/ENOENT/)
    expect(await readFile(file, 'utf8')).toBe('original')
    expect(session.state).toEqual(s0)
    expect(await session.turns()).toEqual([])
    // What was restored is what stays after a resume.
    const again = await openSession({ home, cwd: project, resume: session.id })
    expect(again.state).toEqual(s0)
    await expect(again.rewind(1)).rejects.toThrow(/turn 1/)
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

test('rewind removes a file the turn created, even one whose folder is gone, and recreates a removed folder', async () => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-project-')))
  try {
    const session = await openSession({ home, cwd: project })
    await mkdir(join(project, 'kept'))
    await writeFile(join(project, 'kept', 'b.txt'), 'b')
    await session.beginTurn('make things')
    const made = join(project, 'new', 'c.txt')
    await session.snapshot(made)
    await session.snapshot(join(project, 'kept', 'b.txt'))
    await mkdir(join(project, 'new'))
    await writeFile(made, 'c')
    await rm(join(project, 'kept'), { recursive: true })
    // A later turn snapshots the made file again; the earliest copy is what comes back.
    await session.beginTurn('again')
    await session.snapshot(made)
    await rm(join(project, 'new'), { recursive: true })

    const back = await session.rewind(1)
    expect(back.restored.sort()).toEqual(['kept/b.txt', 'new/c.txt'])
    await expect(stat(made)).rejects.toThrow(/ENOENT/)
    expect(await readFile(join(project, 'kept', 'b.txt'), 'utf8')).toBe('b')
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

test('rewind lists files changed since the turn began that have no snapshot, relative to cwd', async () => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-project-')))
  try {
    const session = await openSession({ home, cwd: project })
    await mkdir(join(project, 'src'))
    await mkdir(join(project, '.git'))
    await mkdir(join(project, 'node_modules'))
    for (const name of ['src/hand.txt', 'src/edited.txt', 'old.txt', '.git/HEAD', 'node_modules/x'])
      await writeFile(join(project, name), 'before')
    // The kernel's file clock is coarse: times are set by hand, an hour either side of the turn.
    const past = new Date(Date.now() - 3_600_000)
    const later = new Date(Date.now() + 3_600_000)
    await utimes(join(project, 'old.txt'), past, past)
    await session.beginTurn('go')
    await session.snapshot(join(project, 'src', 'edited.txt'))
    for (const name of ['src/hand.txt', 'src/edited.txt', '.git/HEAD', 'node_modules/x']) {
      await writeFile(join(project, name), 'after')
      await utimes(join(project, name), later, later)
    }
    await session.save(session.state)
    const back = await session.rewind(1)
    expect(back.unrestorable).toEqual(['src/hand.txt'])
    expect(back.restored).toEqual(['src/edited.txt'])
    expect(await readFile(join(project, 'src', 'hand.txt'), 'utf8')).toBe('after')
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

test("listSessions gives this project's sessions newest first with their first prompt", async () => {
  const a = await openSession({ home, cwd })
  await a.beginTurn('first of a')
  await a.beginTurn('second of a')
  await a.setModel('anthropic/claude-haiku-5-5')
  const b = await openSession({ home, cwd })
  await openSession({ home, cwd: '/elsewhere' })
  await b.beginTurn('only of b')
  const empty = await openSession({ home, cwd })
  const old = new Date(Date.now() - 3_600_000)
  await utimes(empty.dir, old, old)
  const list = await listSessions({ home, cwd })
  expect(list.map((s) => [s.id, s.firstLine, s.turns, s.model])).toEqual([
    [b.id, 'only of b', 1, undefined],
    [a.id, 'first of a', 2, 'anthropic/claude-haiku-5-5'],
    [empty.id, '', 0, undefined],
  ])
  expect(list[2]?.at).toBe(old.getTime())
  expect(await listSessions({ home, cwd: '/nothing-here' })).toEqual([])
})

test('listSessions gives every prompt and the last one, and the name a session was given', async () => {
  const a = await openSession({ home, cwd })
  await a.beginTurn('first of a')
  await a.beginTurn('second of a\nmore')
  await a.setName('checkout fix')
  await a.setModel('anthropic/claude-haiku-5-5')
  const list = await listSessions({ home, cwd })
  expect(list[0]).toMatchObject({
    id: a.id,
    name: 'checkout fix',
    prompts: ['first of a', 'second of a'],
    lastLine: 'second of a',
  })
  // The name is kept on resume and past a change of model; a fork does not take it.
  await a.close()
  const again = await openSession({ home, cwd, resume: a.id })
  expect(again.name).toBe('checkout fix')
  const fork = await forkSession({ home, cwd, from: again })
  expect(fork.name).toBeUndefined()
})

test('resume takes a unique name; a name two sessions share, or none has, is refused', async () => {
  const a = await openSession({ home, cwd })
  await a.setName('checkout fix')
  await a.close()
  expect((await openSession({ home, cwd, resume: 'checkout fix' })).id).toBe(a.id)
  const b = await openSession({ home, cwd })
  await b.setName('twice')
  const c = await openSession({ home, cwd })
  await c.setName('twice')
  await b.close()
  await c.close()
  await expect(openSession({ home, cwd, resume: 'twice' })).rejects.toThrow(
    `"twice" names 2 sessions in ${join(home, 'sessions')}`,
  )
  await expect(openSession({ home, cwd, resume: 'no such name' })).rejects.toThrow(
    /"no such name" is not a session id, and no session is named that/,
  )
  await expect(openSession({ home, cwd, resume: '../x' })).rejects.toThrow(/not a session id/)
})

test('forkSession copies the conversation before a turn into a new locked session of its own', async () => {
  const from = await openSession({ home, cwd })
  await from.setInstructions('Be brief.')
  await from.setModel('anthropic/claude-haiku-5-5')
  await from.beginTurn('one')
  const s1 = { ...from.state, messages: [{ role: 'user', content: 'one' }] }
  await from.save(s1)
  await from.beginTurn('two')
  await from.save({ ...s1, messages: [...s1.messages, { role: 'user', content: 'two' }] })

  const fork = await forkSession({ home, cwd, from, turn: 2 })
  expect(fork.id).not.toBe(from.id)
  expect(fork.state.messages).toEqual(s1.messages)
  expect(fork.state.id).toBe(fork.id)
  expect(fork.instructions).toBe('Be brief.')
  expect(fork.model).toBe('anthropic/claude-haiku-5-5')
  expect(fork.turn).toBe(0)
  expect(await fork.turns()).toEqual([])
  expect(JSON.parse(await readFile(join(fork.dir, 'meta.json'), 'utf8'))).toMatchObject({
    forkedFrom: { id: from.id, turn: 2 },
  })
  expect(await holderOf(`${fork.dir}.lock`)).toMatchObject(me)
  await fork.save({ ...fork.state, messages: 'changed' })
  expect((await openSession({ home, cwd, resume: from.id })).state.messages).toHaveLength(2)

  const now = await forkSession({ home, cwd, from })
  expect(now.state.messages).toHaveLength(2)
  await expect(forkSession({ home, cwd, from, turn: 9 })).rejects.toThrow(/turn 9/)
})

test('setModel records the effort and the address beside the model', async () => {
  const session = await openSession({ home, cwd })
  await session.setModel('anthropic/claude-haiku-5-5', {
    effort: 'high',
    baseUrl: 'http://127.0.0.1:9',
  })
  const again = await openSession({ home, cwd, resume: session.id })
  expect(again.meta).toEqual({
    model: 'anthropic/claude-haiku-5-5',
    effort: 'high',
    baseUrl: 'http://127.0.0.1:9',
  })
  await again.setModel('anthropic/claude-sonnet-5-5')
  expect(again.meta).toEqual({ model: 'anthropic/claude-sonnet-5-5' })
  expect(again.model).toBe('anthropic/claude-sonnet-5-5')
})

test('a snapshot copy never takes a number still in the index', async () => {
  const session = await openSession({ home, cwd })
  // An index whose first line was lost: one line, numbered 1.
  const a = join(home, 'a.txt')
  await writeFile(join(session.dir, 'files', '1'), 'kept a')
  await writeFile(
    join(session.dir, 'files', 'index.jsonl'),
    `${JSON.stringify({ path: a, n: 1, existed: true })}\n`,
  )
  const again = await openSession({ home, cwd, resume: session.id })
  await writeFile(join(home, 'b.txt'), 'b')
  await again.snapshot(join(home, 'b.txt'))
  expect(await readFile(join(session.dir, 'files', '1'), 'utf8')).toBe('kept a')
  expect(await readFile(join(session.dir, 'files', '2'), 'utf8')).toBe('b')
})

test('rewind logs an event; the dropped copies stay for its undo, and go when the next turn begins', async () => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-project-')))
  try {
    const session = await openSession({ home, cwd: project })
    await writeFile(join(project, 'a.txt'), 'a')
    await session.beginTurn('one')
    await session.snapshot(join(project, 'a.txt'))
    await session.rewind(1)
    expect((await readdir(join(session.dir, 'files'))).sort()).toEqual([
      '0',
      'index.jsonl',
      'written.jsonl',
    ])
    expect(await readFile(join(session.dir, 'files', 'index.jsonl'), 'utf8')).toBe('')
    await session.beginTurn('two')
    expect((await readdir(join(session.dir, 'files'))).sort()).toEqual([
      'index.jsonl',
      'written.jsonl',
    ])
    await expect(stat(join(session.dir, 'rewound'))).rejects.toThrow(/ENOENT/)
    const events = (await readFile(join(session.dir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(events).toMatchObject([{ type: 'rewind', turn: 1, restored: 1 }])
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

/** A temporary project folder for one test, removed after it. */
async function inProject(body: (project: string) => Promise<void>): Promise<void> {
  // Outside the temporary folder, which every project's commands may write: a repo there is not read.
  const base = (await realpath(tmpdir())).startsWith('/var/tmp') ? homedir() : '/var/tmp'
  const project = await realpath(await mkdtemp(join(base, 'stellarator-project-')))
  try {
    await body(project)
  } finally {
    await rm(project, { recursive: true, force: true })
  }
}

test('rewind gives a restored file back its mode, a deleted one too', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const script = join(project, 'run.sh')
    const gone = join(project, 'gone.sh')
    for (const file of [script, gone]) {
      await writeFile(file, '#!/bin/sh\n')
      await chmod(file, 0o755)
    }
    await session.beginTurn('go')
    await session.snapshot(script)
    await session.snapshot(gone)
    await writeFile(script, 'changed\n')
    await chmod(script, 0o644)
    await session.save(session.state)
    await rm(gone)
    await session.rewind(1)
    expect((await stat(script)).mode & 0o777).toBe(0o755)
    expect((await stat(gone)).mode & 0o777).toBe(0o755)
    expect(await readFile(gone, 'utf8')).toBe('#!/bin/sh\n')
  }))

test('one file reached through a linked folder is one snapshot, and rewind puts back its first bytes', () =>
  inProject(async (project) => {
    await mkdir(join(project, 'real'))
    await symlink(join(project, 'real'), join(project, 'link'))
    const file = join(project, 'real', 'a.txt')
    await writeFile(file, 'original')
    const session = await openSession({ home, cwd: project })
    await session.beginTurn('go')
    await session.snapshot(join(project, 'link', 'a.txt'))
    await writeFile(file, 'one')
    await session.save(session.state)
    await session.snapshot(file)
    await writeFile(file, 'two')
    await session.save(session.state)
    expect((await session.rewind(1)).restored).toEqual(['real/a.txt'])
    expect(await readFile(file, 'utf8')).toBe('original')
  }))

test('a session opened again in this process retires the earlier object', async () => {
  const first = await openSession({ home, cwd })
  const second = await openSession({ home, cwd, resume: first.id })
  const retired = 'This session was opened again in this process; use the newer one.'
  await expect(first.save({ ...first.state, messages: 'old' })).rejects.toThrow(retired)
  await expect(first.event({ type: 'x' })).rejects.toThrow(retired)
  await expect(first.snapshot(join(home, 'a.txt'))).rejects.toThrow(retired)
  await expect(first.beginTurn('x')).rejects.toThrow(retired)
  await first.close()
  const lock = `${first.dir}.lock`
  expect(await holderOf(lock)).toMatchObject(me)
  await second.save({ ...second.state, messages: 'new' })
  await second.close()
  await expect(stat(lock)).rejects.toThrow(/ENOENT/)
})

test('a live holder is named with the lock to remove; a lock that is not a plain pid is stale', async () => {
  const session = await openSession({ home, cwd })
  const lock = `${session.dir}.lock`
  await writeFile(lock, String(process.ppid))
  await expect(openSession({ home, cwd, resume: session.id })).rejects.toThrow(
    `Session ${session.id} is in use by process ${process.ppid}. Close it there, or start a new session. If no other Stellarator runs this session, remove ${lock}.`,
  )
  for (const text of [` ${process.ppid}`, `${process.ppid}\n`, '0', '1e3']) {
    await writeFile(lock, text)
    await openSession({ home, cwd, resume: session.id })
    expect(await holderOf(lock)).toMatchObject(me)
  }
})

test("two processes taking over a dead process's lock: exactly one wins, every time", async () => {
  const ids: string[] = []
  const dead = spawnSync('true').pid
  for (let i = 0; i < 20; i++) {
    const session = await openSession({ home, cwd })
    await session.close()
    await writeFile(`${session.dir}.lock`, String(dead))
    ids.push(session.id)
  }
  const module = new URL('../../src/session/session.ts', import.meta.url).href
  // Both say they are ready, then get the start time: a slow start-up cannot make them miss it.
  // Each round starts on the same millisecond for both, a timer to just before it and then a spin,
  // and each says whether it was waiting at the line before it, so the test knows the race ran.
  // Each holds what it won until both have reported, since a lock let go could be won again.
  // A round is 40 ms; on macOS, where each open runs ps (for its own start and the holder's), 250 ms: a
  // process still busy with the last round would come late to the line, and the rounds would not be races.
  const round = process.platform === 'darwin' ? 250 : 40
  const child = `
    const { openSession } = await import(${JSON.stringify(module)})
    const [home, cwd, ...ids] = process.argv.slice(1)
    const lines = (await import('node:readline')).createInterface({ input: process.stdin })
    const next = lines[Symbol.asyncIterator]()
    console.log('ready')
    const at = Number((await next.next()).value)
    const rounds = []
    for (const [i, id] of ids.entries()) {
      const start = at + i * ${round}
      await new Promise((done) => setTimeout(done, start - Date.now() - 5))
      const early = Date.now() < start
      while (Date.now() < start) {}
      rounds.push([await openSession({ home, cwd, resume: id }).then(() => 1, () => 0), early])
    }
    console.log(JSON.stringify(rounds))
    await next.next()
    process.exit(0)
  `
  const procs = [0, 1].map(() =>
    spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', child, home, cwd, ...ids],
      { cwd: process.cwd() },
    ),
  )
  /** Each line the process prints, in turn; a process that ends early fails what is waited on. */
  const linesOf = (proc: (typeof procs)[number]) => {
    const lines: string[] = []
    const waiting: { done(line: string): void; failed(error: Error): void }[] = []
    let out = ''
    let err = ''
    proc.stderr.on('data', (chunk) => {
      err += chunk
    })
    proc.stdout.on('data', (chunk) => {
      out += chunk
      for (let end = out.indexOf('\n'); end >= 0; end = out.indexOf('\n')) {
        lines.push(out.slice(0, end))
        out = out.slice(end + 1)
      }
      while (lines.length > 0 && waiting.length > 0) waiting.shift()?.done(lines.shift() as string)
    })
    proc.on('close', () => {
      for (const w of waiting.splice(0)) w.failed(new Error(err || out))
    })
    return () =>
      new Promise<string>((done, failed) => {
        const line = lines.shift()
        if (line !== undefined) done(line)
        else waiting.push({ done, failed })
      })
  }
  const readers = procs.map(linesOf)
  let a: [number, boolean][] = []
  let b: [number, boolean][] = []
  try {
    expect(await Promise.all(readers.map((read) => read()))).toEqual(['ready', 'ready'])
    const at = String(Date.now() + 200)
    for (const proc of procs) proc.stdin.write(`${at}\n`)
    ;[a, b] = (await Promise.all(readers.map((read) => read()))).map((line) => JSON.parse(line))
  } finally {
    for (const proc of procs) proc.stdin.end('\n')
  }
  expect(a.map(([won], i) => won + (b[i]?.[0] ?? 0))).toEqual(ids.map(() => 1))
  // Most rounds had both processes at the line before it opened; a loaded machine may miss a few.
  const raced = a.filter(([, early], i) => early && b[i]?.[1]).length
  expect(raced).toBeGreaterThanOrEqual(10)
}, 30_000)

test("a bad line in turns.jsonl is passed over, and one session's bad files do not stop the list", async () => {
  const session = await openSession({ home, cwd })
  await session.beginTurn('one')
  const file = join(session.dir, 'turns.jsonl')
  await writeFile(file, `not json\n${await readFile(file, 'utf8')}`)
  const again = await openSession({ home, cwd, resume: session.id })
  expect((await again.turns()).map((t) => t.prompt)).toEqual(['one'])
  const broken = await openSession({ home, cwd })
  await writeFile(join(broken.dir, 'meta.json'), '{')
  const list = await listSessions({ home, cwd })
  expect(list.map((s) => [s.id, s.firstLine]).sort()).toEqual([
    [session.id, 'one'],
    [broken.id, ''],
  ])
})

test('unrestorable counts a file written just as the turn began, and leaves out the stellarator home', () =>
  inProject(async (project) => {
    const inside = join(project, '.home')
    const session = await openSession({ home: inside, cwd: project })
    await writeFile(join(project, 'a.txt'), 'a')
    await session.beginTurn('go')
    const [turn] = await session.turns()
    // The file clock rounds down: a write right after the turn began can read a few ms before it.
    const just = new Date((turn?.at ?? 0) - 5)
    await utimes(join(project, 'a.txt'), just, just)
    expect((await session.rewind(1)).unrestorable).toEqual(['a.txt'])
  }))

test('snapshot numbers are never reused: not after a rewind, not over a copy left on disk', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'a.txt')
    await writeFile(file, 'a')
    await session.beginTurn('one')
    await session.snapshot(file)
    await session.rewind(1)
    await session.beginTurn('again')
    await session.snapshot(file)
    // A copy a crash left with no index line.
    await writeFile(join(session.dir, 'files', '7'), 'orphan')
    const again = await openSession({ home, cwd: project, resume: session.id })
    await again.beginTurn('two')
    await again.snapshot(join(project, 'b.txt'))
    const index = (await readFile(join(session.dir, 'files', 'index.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).n)
    expect(index).toEqual([1, 8])
    expect(await readFile(join(session.dir, 'files', '7'), 'utf8')).toBe('orphan')
  }))

/** The agent's write as the loop makes it: the snapshot, the bytes, then the save as the call ends. */
async function agentWrites(session: Session, file: string, text: string): Promise<void> {
  await session.snapshot(file)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text)
  await session.save(session.state)
}

test("rewind leaves a file the person changed after the agent's last write, and says so first", () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const edited = join(project, 'app.ts')
    const kept = join(project, 'b.ts')
    const made = join(project, 'notes.md')
    await writeFile(edited, 'original')
    await writeFile(kept, 'b original')
    await session.beginTurn('one')
    await agentWrites(session, edited, 'by the agent')
    await agentWrites(session, kept, 'b by the agent')
    await agentWrites(session, made, 'draft')
    // Twenty minutes of the person's own work, in their editor.
    await writeFile(edited, 'by the person')
    await writeFile(made, 'the person filled it')

    const preview = await session.rewind(1, { preview: true })
    expect(preview).toMatchObject({ restored: ['b.ts'], changed: ['app.ts', 'notes.md'] })
    expect(await readFile(kept, 'utf8')).toBe('b by the agent')
    expect(session.turn).toBe(1)

    const back = await session.rewind(1)
    expect(back).toMatchObject({ restored: ['b.ts'], changed: ['app.ts', 'notes.md'] })
    expect(await readFile(edited, 'utf8')).toBe('by the person')
    expect(await readFile(made, 'utf8')).toBe('the person filled it')
    expect(await readFile(kept, 'utf8')).toBe('b original')
    expect(session.turn).toBe(0)
    // The log says where the kept bytes are, to find them after the notice has scrolled away.
    const events = (await readFile(join(session.dir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const copy = back.copies[0]?.copy
    expect(copy).toMatch(/files\/\d+$/)
    expect(events.at(-1)).toMatchObject({ type: 'rewind', copies: { 'app.ts': copy } })
  }))

test('rewind leaves a file the person changed between two of the turns it undoes', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'a.ts')
    await writeFile(file, 'original')
    await session.beginTurn('one')
    await agentWrites(session, file, 'one')
    await writeFile(file, 'the person, between turns')
    await session.beginTurn('two')
    await agentWrites(session, file, 'two')
    expect(await session.rewind(1)).toMatchObject({ restored: [], changed: ['a.ts'] })
    expect(await readFile(file, 'utf8')).toBe('two')
  }))

test('rewind leaves a file whose last write was never recorded, and puts back one removed since', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const unknown = join(project, 'a.ts')
    const removed = join(project, 'b.ts')
    await writeFile(unknown, 'original')
    await writeFile(removed, 'original')
    await session.beginTurn('one')
    await agentWrites(session, removed, 'written')
    await rm(removed)
    // A crash between the write and the save that would have recorded it.
    await session.snapshot(unknown)
    await writeFile(unknown, 'written')
    const again = await openSession({ home, cwd: project, resume: session.id })
    // Bringing back a removed file loses nothing, so it is put back.
    expect(await again.rewind(1)).toMatchObject({ restored: ['b.ts'], changed: ['a.ts'] })
    expect(await readFile(unknown, 'utf8')).toBe('written')
    expect(await readFile(removed, 'utf8')).toBe('original')
  }))

test('a file reached by a link in its own name is one snapshot; a dangling link keys on its target', () =>
  inProject(async (project) => {
    const agents = join(project, 'AGENTS.md')
    const claude = join(project, 'CLAUDE.md')
    await writeFile(agents, 'original')
    await symlink('AGENTS.md', claude)
    const target = join(project, 'later.txt')
    const dangling = join(project, 'pointer.txt')
    await symlink('later.txt', dangling)
    const session = await openSession({ home, cwd: project })
    await session.beginTurn('go')
    await agentWrites(session, claude, 'one')
    await agentWrites(session, agents, 'two')
    await agentWrites(session, dangling, 'made through the link')
    const index = (await readFile(join(session.dir, 'files', 'index.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).path)
    expect(index).toEqual([agents, target])
    expect((await session.rewind(1)).restored.sort()).toEqual(['AGENTS.md', 'later.txt'])
    expect(await readFile(agents, 'utf8')).toBe('original')
    await expect(stat(target)).rejects.toThrow(/ENOENT/)
    expect((await lstat(dangling)).isSymbolicLink()).toBe(true)
  }))

test('rewind skips a path whose folder became a link, and restores by renaming a whole copy into place', () =>
  inProject(async (project) => {
    const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-elsewhere-')))
    try {
      const session = await openSession({ home, cwd: project })
      const out = join(project, 'build', 'out.txt')
      const kept = join(project, 'a.txt')
      await writeFile(kept, 'original')
      await session.beginTurn('go')
      await agentWrites(session, out, 'made')
      await agentWrites(session, kept, 'changed')
      const inode = (await stat(kept)).ino
      // rm -rf build && ln -s ~/Documents build, with the same bytes there.
      await rm(join(project, 'build'), { recursive: true })
      await writeFile(join(elsewhere, 'out.txt'), 'made')
      await symlink(elsewhere, join(project, 'build'))
      const back = await session.rewind(1)
      expect(back).toMatchObject({ restored: ['a.txt'], changed: ['build/out.txt'] })
      expect(await readFile(join(elsewhere, 'out.txt'), 'utf8')).toBe('made')
      expect(await readFile(kept, 'utf8')).toBe('original')
      expect((await stat(kept)).ino).not.toBe(inode)
      expect((await readdir(project)).filter((name) => name.includes('tmp'))).toEqual([])
    } finally {
      await rm(elsewhere, { recursive: true, force: true })
    }
  }))

test("resume 'last' opens the session with the latest turn, passing over ones with none", async () => {
  const old = await openSession({ home, cwd })
  await old.beginTurn('old work')
  const recent = await openSession({ home, cwd })
  await recent.beginTurn('recent work')
  // Started later, but a turn of the older session came after.
  const busy = await openSession({ home, cwd })
  await old.beginTurn('more old work')
  // An interface start that never sent anything.
  const empty = await openSession({ home, cwd })
  for (const s of [old, recent, busy, empty]) await s.close()
  expect((await openSession({ home, cwd, resume: 'last' })).id).toBe(old.id)
})

test('the shell working directory goes back with a rewind and into a fork; the jobs are linked in', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const shell = join(session.dir, 'shell')
    await mkdir(shell, { recursive: true })
    await writeFile(join(shell, 'cwd'), join(project, 'packages', 'web'))
    await writeFile(join(shell, 'job-1.log'), 'output')
    await session.beginTurn('one')
    expect(await readFile(join(session.dir, 'turns', '1.cwd'), 'utf8')).toBe(
      join(project, 'packages', 'web'),
    )
    await writeFile(join(shell, 'cwd'), join(project, 'docs'))
    await session.beginTurn('two')
    await writeFile(join(shell, 'cwd'), project)

    const fork = await forkSession({ home, cwd: project, from: session, turn: 2 })
    expect(await readFile(join(fork.dir, 'shell', 'cwd'), 'utf8')).toBe(join(project, 'docs'))
    // The parent's job is the same file in the fork, which the fork's shell can stop and numbers its own after.
    expect((await readdir(join(fork.dir, 'shell'))).sort()).toEqual(['cwd', 'job-1.log'])
    expect((await stat(join(fork.dir, 'shell', 'job-1.log'))).ino).toBe(
      (await stat(join(shell, 'job-1.log'))).ino,
    )
    const here = await forkSession({ home, cwd: project, from: session })
    expect(await readFile(join(here.dir, 'shell', 'cwd'), 'utf8')).toBe(project)

    await session.rewind(2)
    expect(await readFile(join(shell, 'cwd'), 'utf8')).toBe(join(project, 'docs'))
    await session.rewind(1)
    expect(await readFile(join(shell, 'cwd'), 'utf8')).toBe(join(project, 'packages', 'web'))
    // Kept for the first rewind's undo, and gone once a second rewind replaces it.
    await expect(stat(join(session.dir, 'turns', '2.cwd'))).rejects.toThrow(/ENOENT/)

    // A turn begun before any command changed directory puts the start folder back.
    await rm(join(shell, 'cwd'))
    await session.beginTurn('three')
    await writeFile(join(shell, 'cwd'), join(project, 'docs'))
    await session.rewind(1)
    await expect(stat(join(shell, 'cwd'))).rejects.toThrow(/ENOENT/)
  }))

test('a fork whose job files cannot be linked copies them, and the fork is whole', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const shell = join(session.dir, 'shell')
    await mkdir(shell, { recursive: true })
    await writeFile(join(shell, 'cwd'), project)
    await writeFile(join(shell, 'repo.json'), '{"top":null}')
    await writeFile(join(shell, 'job-1.pid'), '4242')
    await writeFile(join(shell, 'job-1.log'), 'output')
    vi.mocked(link).mockImplementation(async (from, to) => {
      if (String(from).includes('job-')) {
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
      }
      return real.link(from, to)
    })
    try {
      const fork = await forkSession({ home, cwd: project, from: session })
      expect((await readdir(join(fork.dir, 'shell'))).sort()).toEqual([
        'cwd',
        'job-1.log',
        'job-1.pid',
        'repo.json',
      ])
      expect(await readFile(join(fork.dir, 'shell', 'job-1.pid'), 'utf8')).toBe('4242')
    } finally {
      vi.mocked(link).mockImplementation(real.link)
    }
  }))

test('the lock names the host; a lock from another host is live, one from this host is checked', async () => {
  const session = await openSession({ home, cwd })
  const lock = `${session.dir}.lock`
  expect(await holderOf(lock)).toMatchObject(me)
  // The same pid in another container on a shared home is another process.
  await writeFile(lock, `elsewhere:${process.pid}`)
  await expect(openSession({ home, cwd, resume: session.id })).rejects.toThrow(
    `Session ${session.id} is in use by process ${process.pid} on elsewhere.`,
  )
  // Over a shared home (NFS), a process of another host is live though no such pid runs here.
  const dead = spawnSync('true').pid
  await writeFile(lock, `elsewhere:${dead}`)
  await expect(openSession({ home, cwd, resume: session.id })).rejects.toThrow(
    `Session ${session.id} is in use by process ${dead} on elsewhere.`,
  )
  await writeFile(lock, `${hostname()}:${spawnSync('true').pid}`)
  await openSession({ home, cwd, resume: session.id })
  expect(await holderOf(lock)).toMatchObject(me)
})

test.each(['EPERM', 'ENOTSUP', 'ENOSYS'])(
  'on a filesystem whose link fails with %s the lock is created exclusively instead',
  async (code) => {
    const fail = () =>
      vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error(code), { code }))
    fail()
    const session = await openSession({ home, cwd })
    const lock = `${session.dir}.lock`
    expect(await holderOf(lock)).toMatchObject(me)
    await writeFile(lock, `${hostname()}:${process.ppid}`)
    fail()
    await expect(openSession({ home, cwd, resume: session.id })).rejects.toThrow(/in use/)
    expect((await readdir(dirname(lock))).filter((name) => name.includes('tmp'))).toEqual([])
  },
)

test('outside git, unrestorable skips build folders by name, says which, and when the list was cut short', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    for (const folder of ['dist', 'build', 'target', '.next', 'src'])
      await mkdir(join(project, folder))
    await session.beginTurn('go')
    for (const folder of ['dist', 'build', 'target', '.next'])
      await writeFile(join(project, folder, 'out.js'), 'x')
    await writeFile(join(project, 'src', 'a.ts'), 'x')
    const first = await session.rewind(1)
    expect(first).toMatchObject({ unrestorable: ['src/a.ts'], partial: false })
    expect(first.skipped.sort()).toEqual(['.next', 'build', 'dist', 'target'])
    await session.beginTurn('again')
    for (let i = 0; i < 201; i++) await writeFile(join(project, 'src', `f${i}.ts`), 'x')
    const back = await session.rewind(1)
    expect(back.unrestorable).toHaveLength(200)
    expect(back.partial).toBe(true)
  }))

test('a turn keeps only the messages added since the turn before, until a compaction', async () => {
  const session = await openSession({ home, cwd })
  const say = (...words: string[]) => words.map((content) => ({ role: 'user', content }))
  const big = 'x'.repeat(10_000)
  await session.save({ ...session.state, messages: say(big) })
  await session.beginTurn('one')
  await session.save({ ...session.state, messages: say(big, 'a') })
  await session.beginTurn('two')
  await session.save({ ...session.state, messages: say(big, 'a', 'b') })
  await session.beginTurn('three')
  const size = async (n: number) => (await stat(join(session.dir, 'turns', `${n}.json`))).size
  expect(await size(1)).toBeGreaterThan(10_000)
  expect(await size(2)).toBeLessThan(1_000)
  expect(await size(3)).toBeLessThan(1_000)
  // A compaction replaces the conversation with a summary: the next turn keeps it whole.
  await session.save({ ...session.state, messages: say('summary', 'c') })
  await session.beginTurn('four')
  await session.save({ ...session.state, messages: say('summary', 'c', 'd') })
  await session.beginTurn('five')
  expect(await size(5)).toBeLessThan(1_000)

  const resumed = await openSession({ home, cwd, resume: session.id })
  await resumed.beginTurn('six')
  expect(await size(6)).toBeLessThan(1_000)
  const fork = await forkSession({ home, cwd, from: resumed, turn: 3 })
  expect(fork.state.messages).toEqual(say(big, 'a', 'b'))
  await resumed.rewind(5)
  expect(resumed.state.messages).toEqual(say('summary', 'c', 'd'))
  await resumed.rewind(3)
  expect(resumed.state.messages).toEqual(say(big, 'a', 'b'))
  await resumed.beginTurn('three again')
  await resumed.rewind(2)
  expect(resumed.state.messages).toEqual(say(big, 'a'))
})

test("rewind puts a file changed between two of the agent's writes in one turn back to those bytes, not further, not saying the person changed it", () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'd.txt')
    await writeFile(file, 'original')
    await session.beginTurn('one')
    await agentWrites(session, file, 'one')
    await writeFile(file, 'one, and the person')
    await agentWrites(session, file, 'one, and the person, and the agent again')
    // Only the agent's second write is undone: the bytes before the turn would undo the change between. Whose
    // it was (the person's, or a formatter's) is not known, so it is not said to be the person's.
    expect(await session.rewind(1)).toMatchObject({
      restored: ['d.txt'],
      yours: [],
      between: ['d.txt'],
      changed: [],
    })
    expect(await readFile(file, 'utf8')).toBe('one, and the person')
  }))

test("the person's change made after the agent's write not yet saved is copied before a command and comes back on rewind", () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'd.txt')
    await writeFile(file, 'original')
    await session.save(session.state)
    await session.beginTurn('one')
    // The agent's write in this step, not saved yet; the guard records it at the moment it is made.
    await session.snapshot(file)
    await writeFile(file, 'agent A1')
    const sha = (text: string) => createHash('sha256').update(text).digest('hex')
    await mkdir(join(session.dir, 'shell'), { recursive: true })
    await writeFile(
      join(session.dir, 'shell', 'wrote.jsonl'),
      `${JSON.stringify({ path: file, from: sha('original'), hash: sha('agent A1') })}\n`,
    )
    await writeFile(file, 'PERSON P1')
    await session.snapshot(file, undefined, true)
    await writeFile(file, 'command C')
    await session.save(session.state)
    expect(await session.rewind(1)).toMatchObject({
      restored: ['d.txt'],
      yours: ['d.txt'],
      changed: [],
    })
    expect(await readFile(file, 'utf8')).toBe('PERSON P1')
  }))

test("before a command, bytes not known to be the agent's are copied though its write is not saved yet; bytes the guard knows are not", () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'd.txt')
    const other = join(project, 'e.txt')
    await writeFile(file, 'original')
    await writeFile(other, 'original')
    await session.beginTurn('one')
    // No record of the agent's write at all: the bytes are not known to be its own, so a copy is taken.
    await session.snapshot(file)
    await writeFile(file, 'agent A1')
    await writeFile(file, 'PERSON P1')
    await session.snapshot(file, undefined, true)
    // The agent's two writes in one step are one write: no copy of its own bytes.
    await session.snapshot(other)
    await writeFile(other, 'agent A1')
    await session.snapshot(other)
    // Nor before a command, when the guard records the bytes as the agent's.
    const sha = (text: string) => createHash('sha256').update(text).digest('hex')
    await mkdir(join(session.dir, 'shell'), { recursive: true })
    await writeFile(
      join(session.dir, 'shell', 'wrote.jsonl'),
      `${JSON.stringify({ path: other, from: sha('original'), hash: sha('agent A1') })}\n`,
    )
    await session.snapshot(other, undefined, true)
    await session.save(session.state)
    const index = (await readFile(join(session.dir, 'files', 'index.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { path: string })
    expect(index.map((k) => basename(k.path))).toEqual(['d.txt', 'd.txt', 'e.txt'])
    expect(await session.rewind(1)).toMatchObject({ yours: ['d.txt'] })
    expect(await readFile(file, 'utf8')).toBe('PERSON P1')
  }))

test("a file changed again after the agent's write over the person's change is left, with both copies named", () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'd.txt')
    await writeFile(file, 'original')
    await session.beginTurn('one')
    await agentWrites(session, file, 'one')
    await writeFile(file, 'one, and the person')
    await agentWrites(session, file, 'one, and the person, and the agent again')
    await writeFile(file, 'and a formatter')
    const back = await session.rewind(1)
    expect(back).toMatchObject({ restored: [], yours: [], changed: ['d.txt'] })
    expect(await readFile(file, 'utf8')).toBe('and a formatter')
    const kept = await Promise.all(back.copies.map((c) => readFile(c.copy, 'utf8')))
    expect(kept).toEqual(['original', 'one, and the person'])
    const events = (await readFile(join(session.dir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(events.at(-1).copies).toEqual({ 'd.txt': back.copies.map((c) => c.copy) })
  }))

test("rewind still puts back a file a command removed between two of the agent's writes", () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'out.txt')
    await session.beginTurn('one')
    await agentWrites(session, file, 'first')
    await rm(file)
    await agentWrites(session, file, 'second')
    // A removal loses nothing, so the write after it starting from no file is no person's work.
    expect(await session.rewind(1)).toMatchObject({ restored: ['out.txt'], changed: [] })
    expect(existsSync(file)).toBe(false)
  }))

test('a turn whose line could not be written is begun again, and the turns after it still rewind', async () => {
  const session = await openSession({ home, cwd })
  const say = (...words: string[]) => words.map((content) => ({ role: 'user', content }))
  await session.save({ ...session.state, messages: say('a') })
  await session.beginTurn('one')
  const file = join(session.dir, 'turns.jsonl')
  const text = await readFile(file, 'utf8')
  await rm(file)
  await mkdir(file)
  await session.save({ ...session.state, messages: say('a', 'b') })
  await expect(session.beginTurn('two')).rejects.toThrow()
  await rm(file, { recursive: true })
  await writeFile(file, text)
  expect(await session.beginTurn('two')).toBe(2)
  await session.save({ ...session.state, messages: say('a', 'b', 'c') })
  await session.beginTurn('three')
  await session.rewind(3)
  expect(session.state.messages).toEqual(say('a', 'b', 'c'))
  await session.rewind(2)
  expect(session.state.messages).toEqual(say('a', 'b'))
})

test('rewind lists a file it could not put back and carries on; its temporary copy is hidden and removed', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const done = join(project, 'a.txt')
    // A name with no room left for the temporary copy's longer one.
    const long = join(project, `${'x'.repeat(240)}.ts`)
    const refused = join(project, 'b.txt')
    for (const file of [done, long, refused]) await writeFile(file, 'original')
    await session.beginTurn('one')
    for (const file of [done, long, refused]) await agentWrites(session, file, 'by the agent')
    const temps: string[] = []
    // Only the renames into the project: the session's own records are written as well.
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (dirname(String(to)) !== project) return real.rename(from, to)
      temps.push(String(from))
      // A read-only folder; the container runs as root, so it is made directly.
      if (temps.length === 2) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      }
      return real.rename(from, to)
    })
    const back = await session
      .rewind(1)
      .finally(() => vi.mocked(rename).mockImplementation(real.rename))
    expect(back).toMatchObject({ restored: ['a.txt'], changed: [basename(long), 'b.txt'] })
    expect(temps.map((temp) => [dirname(temp), basename(temp)])).toEqual([
      [project, expect.stringMatching(/^\.a\.txt\.stellarator-[0-9a-f]{8}\.tmp$/)],
      [project, expect.stringMatching(/^\.b\.txt\.stellarator-[0-9a-f]{8}\.tmp$/)],
    ])
    expect(await readFile(done, 'utf8')).toBe('original')
    expect(await readFile(long, 'utf8')).toBe('by the agent')
    expect(await readFile(refused, 'utf8')).toBe('by the agent')
    expect((await readdir(project)).filter((name) => name.includes('tmp'))).toEqual([])
    expect(session.turn).toBe(0)
  }))

test('rewind checks a file again just before it replaces it, so a save the moment before is kept', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'a.txt')
    await writeFile(file, 'original')
    await session.beginTurn('one')
    await agentWrites(session, file, 'by the agent')
    vi.mocked(copyFile).mockImplementationOnce(async (from, to, mode) => {
      await writeFile(file, 'saved by the person just now')
      return real.copyFile(from, to, mode)
    })
    expect(await session.rewind(1)).toMatchObject({ restored: [], changed: ['a.txt'] })
    expect(await readFile(file, 'utf8')).toBe('saved by the person just now')
    expect((await readdir(project)).filter((name) => name.includes('tmp'))).toEqual([])
  }))

test('where links cannot be made, an empty lock is waited for, and taken over only once it is old', async () => {
  const session = await openSession({ home, cwd })
  await session.close()
  const lock = `${session.dir}.lock`
  vi.mocked(link).mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }))
  try {
    // Another process has just created the lock, and writes its pid into it a moment later.
    await writeFile(lock, '')
    setTimeout(() => void writeFile(lock, `${hostname()}:${process.ppid}`), 200)
    await expect(openSession({ home, cwd, resume: session.id })).rejects.toThrow(
      `in use by process ${process.ppid}.`,
    )
    // One whose process died before writing it.
    await writeFile(lock, '')
    const old = new Date(Date.now() - 60_000)
    await utimes(lock, old, old)
    await openSession({ home, cwd, resume: session.id })
    expect(await holderOf(lock)).toMatchObject(me)
    const dead = spawnSync('true').pid
    await writeFile(lock, `elsewhere:${dead}`)
    await expect(openSession({ home, cwd, resume: session.id })).rejects.toThrow(
      `in use by process ${dead} on elsewhere.`,
    )
  } finally {
    vi.mocked(link).mockImplementation(real.link)
  }
})

test('listSessions orders by the later of the last turn and the last change to the folder', async () => {
  const older = await openSession({ home, cwd })
  await older.beginTurn('older')
  await older.close()
  const newer = await openSession({ home, cwd })
  await newer.beginTurn('newer')
  await newer.close()
  // The older session was saved to since (a save or a rewind touches its folder), after the newer
  // one's last turn: it is the more recent.
  const later = new Date(Date.now() + 60_000)
  await utimes(older.dir, later, later)
  expect((await listSessions({ home, cwd })).map((s) => s.id)[0]).toBe(older.id)
})

test("resume 'last' counts a rewind as activity, even one back to before the first turn", async () => {
  const rewound = await openSession({ home, cwd })
  await rewound.beginTurn('one')
  const other = await openSession({ home, cwd })
  await other.beginTurn('other work')
  await new Promise((done) => setTimeout(done, 20))
  await rewound.rewind(1)
  for (const s of [rewound, other]) await s.close()
  expect((await openSession({ home, cwd, resume: 'last' })).id).toBe(rewound.id)
  // Held by a live process, it is refused, not passed over for another.
  await writeFile(`${rewound.dir}.lock`, String(process.ppid))
  await expect(openSession({ home, cwd, resume: 'last' })).rejects.toThrow(
    `Session ${rewound.id} is in use`,
  )
})

test("a write whose save failed is unrecorded, so the person's later edit is never taken for the agent's", () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'app.ts')
    await writeFile(file, 'original')
    await session.beginTurn('one')
    await session.snapshot(file)
    await writeFile(file, 'by the agent')
    // The disk is full as the call ends: the record of the write cannot be appended.
    const writtenFile = join(session.dir, 'files', 'written.jsonl')
    await rm(writtenFile, { force: true })
    await mkdir(writtenFile)
    await expect(session.save(session.state)).rejects.toThrow()
    await rm(writtenFile, { recursive: true })
    // Space is freed, and the person works on the file before the next message.
    await writeFile(file, 'twenty minutes of the person')
    await session.beginTurn('two')
    await session.save(session.state)
    expect(await session.rewind(1)).toMatchObject({ restored: [], changed: ['app.ts'] })
    expect(await readFile(file, 'utf8')).toBe('twenty minutes of the person')
  }))

test('rewind puts back a read-only file as a person who is not root can', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'gen.ts')
    await writeFile(file, 'generated')
    await chmod(file, 0o444)
    await session.beginTurn('one')
    // The agent's edit was refused after its snapshot, so it ran chmod u+w and edited again.
    await session.snapshot(file)
    await chmod(file, 0o644)
    await agentWrites(session, file, 'by the agent')
    // As for anyone but root, a file without its owner's write bit cannot be opened to write.
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      if (flags === 'r+' && ((await stat(path)).mode & 0o200) === 0) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      }
      return real.open(path, flags, mode)
    })
    try {
      expect(await session.rewind(1)).toMatchObject({ restored: ['gen.ts'], changed: [] })
    } finally {
      vi.mocked(open).mockImplementation(real.open)
    }
    expect(await readFile(file, 'utf8')).toBe('generated')
    expect((await stat(file)).mode & 0o777).toBe(0o444)
  }))

/** Makes reading `matches` fail with `code`, whole or streamed, until the returned undo is called. */
function unreadable(matches: (path: string) => boolean, code: string): () => void {
  const fail = () => Object.assign(new Error(code), { code })
  vi.mocked(readFile).mockImplementation(((path: Parameters<typeof real.readFile>[0], o: never) =>
    matches(String(path)) ? Promise.reject(fail()) : real.readFile(path, o)) as never)
  const stream = vi.mocked(createReadStream)
  const original = stream.getMockImplementation()
  stream.mockImplementation(((path: string, o: never) =>
    matches(String(path))
      ? new Readable({
          read() {
            this.destroy(fail())
          },
        })
      : (original as typeof createReadStream)(path, o)) as never)
  return () => {
    vi.mocked(readFile).mockImplementation(real.readFile as never)
    stream.mockImplementation(original as never)
  }
}

test('a big file a command made anew since the agent wrote it is left, not taken for the original', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'data.bin')
    await writeFile(file, 'O: the dataset before the turn')
    // Node reads no file over 2 GiB whole; the dataset and its saved copy stand for such files.
    const undo = unreadable(
      (path) => path === file || /\/files\/\d+$/.test(path),
      'ERR_FS_FILE_TOO_LARGE',
    )
    try {
      await session.beginTurn('one')
      await agentWrites(session, file, 'a small sample')
      await writeFile(file, 'P: the dataset made again')
      expect(await session.rewind(1)).toMatchObject({ restored: [], changed: ['data.bin'] })
    } finally {
      undo()
    }
    expect(await readFile(file, 'utf8')).toBe('P: the dataset made again')
  }))

test('two reads of a file that both failed never count as the same bytes', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'app.ts')
    await writeFile(file, 'original')
    await session.beginTurn('one')
    await session.snapshot(file)
    await writeFile(file, 'by the agent')
    const undo = unreadable((path) => path === file, 'EACCES')
    try {
      await session.save(session.state)
      await writeFile(file, 'by the person')
      expect(await session.rewind(1)).toMatchObject({ restored: [], changed: ['app.ts'] })
    } finally {
      undo()
    }
    expect(await readFile(file, 'utf8')).toBe('by the person')
  }))

test("rewind leaves a file whose mode the person changed after the agent's write, or between turns", () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const env = join(project, '.env')
    const script = join(project, 'run.sh')
    for (const file of [env, script]) {
      await writeFile(file, 'original\n')
      await chmod(file, 0o644)
    }
    await session.beginTurn('one')
    await agentWrites(session, env, 'original\nPORT=3000\n')
    await agentWrites(session, script, 'one\n')
    // The person locks the secrets down, and makes the script runnable before the next turn.
    await chmod(env, 0o600)
    await chmod(script, 0o755)
    await session.beginTurn('two')
    await agentWrites(session, script, 'two\n')
    expect(await session.rewind(1, { preview: true })).toMatchObject({
      restored: [],
      changed: ['.env', 'run.sh'],
    })
    expect(await session.rewind(1)).toMatchObject({
      restored: [],
      changed: ['.env', 'run.sh'],
      why: { '.env': 'mode', 'run.sh': 'mode' },
    })
    expect((await stat(env)).mode & 0o777).toBe(0o600)
    expect(await readFile(env, 'utf8')).toBe('original\nPORT=3000\n')
    expect((await stat(script)).mode & 0o777).toBe(0o755)
  }))

test('rewind puts back a file with another name in place, so every name of it gets the bytes back', () =>
  inProject(async (project) => {
    const store = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-store-')))
    try {
      // pnpm links node_modules files to its store, shared by every project.
      const shared = join(store, 'index.js')
      await writeFile(shared, 'original')
      await chmod(shared, 0o644)
      const file = join(project, 'index.js')
      await link(shared, file)
      const session = await openSession({ home, cwd: project })
      await session.beginTurn('one')
      await agentWrites(session, file, 'patched by the agent')
      const inode = (await stat(file)).ino
      expect(await session.rewind(1)).toMatchObject({ restored: ['index.js'], changed: [] })
      expect(await readFile(shared, 'utf8')).toBe('original')
      expect(await readFile(file, 'utf8')).toBe('original')
      expect((await stat(file)).ino).toBe(inode)
      expect((await stat(file)).nlink).toBe(2)
      expect((await stat(file)).mode & 0o777).toBe(0o644)
      expect((await readdir(project)).filter((name) => name.includes('tmp'))).toEqual([])
    } finally {
      await rm(store, { recursive: true, force: true })
    }
  }))

test('while a job of another session of the project runs, a rewind and its undo write in place: that job may have the file bound', () =>
  inProject(async (project) => {
    // The first session left a job running (/clear, or a resume of an older session beside it).
    const first = await openSession({ home, cwd: project })
    const job = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' })
    try {
      await mkdir(join(first.dir, 'shell'), { recursive: true })
      await writeFile(join(first.dir, 'shell', 'job-1.pid'), String(job.pid))
      const file = join(project, 'a.py')
      const gone = join(project, 'gone.py')
      await writeFile(file, 'the person’s work')
      await writeFile(gone, 'to be deleted')
      // This session ran no command, so it has no record of held files of its own.
      const session = await openSession({ home, cwd: project })
      await session.beginTurn('one')
      await agentWrites(session, file, 'by the agent')
      await session.snapshot(gone)
      await rm(gone)
      await session.save(session.state)
      const inode = (await stat(file)).ino
      expect((await session.rewind(1)).restored).toEqual(['a.py', 'gone.py'])
      expect(await readFile(file, 'utf8')).toBe('the person’s work')
      expect((await stat(file)).ino).toBe(inode)
      // A file that is gone has no bind left to keep: it is made again.
      expect(await readFile(gone, 'utf8')).toBe('to be deleted')
      expect((await session.undoRewind()).restored).toEqual(['a.py', 'gone.py'])
      expect(await readFile(file, 'utf8')).toBe('by the agent')
      expect((await stat(file)).ino).toBe(inode)
      // Once that job has ended, a rewind is whole or nothing again: a new file renamed into place.
      job.kill('SIGKILL')
      await new Promise((done) => job.once('exit', done))
      expect((await session.rewind(1)).restored).toEqual(['a.py', 'gone.py'])
      expect(await readFile(file, 'utf8')).toBe('the person’s work')
      expect((await stat(file)).ino).not.toBe(inode)
    } finally {
      job.kill('SIGKILL')
    }
  }))

test('a record of held files that cannot be read counts every file as held: the rewind writes in place', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'a.py')
    await writeFile(file, 'the person’s work')
    await mkdir(join(session.dir, 'shell'), { recursive: true })
    // Torn by a crash: not JSON.
    await writeFile(join(session.dir, 'shell', 'held.json'), '["/work/pro')
    await session.beginTurn('one')
    await agentWrites(session, file, 'by the agent')
    const inode = (await stat(file)).ino
    expect((await session.rewind(1)).restored).toEqual(['a.py'])
    expect(await readFile(file, 'utf8')).toBe('the person’s work')
    expect((await stat(file)).ino).toBe(inode)
    expect((await session.undoRewind()).restored).toEqual(['a.py'])
    expect((await stat(file)).ino).toBe(inode)
  }))

test('a held file that is gone is put back by a rewind: a command outside the sandbox deleted it', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'a.py')
    await writeFile(file, 'the person’s work')
    await mkdir(join(session.dir, 'shell'), { recursive: true })
    await writeFile(join(session.dir, 'shell', 'held.json'), JSON.stringify([file]))
    await session.beginTurn('one')
    await session.snapshot(file)
    await rm(file)
    await session.save(session.state)
    expect((await session.rewind(1)).restored).toEqual(['a.py'])
    expect(await readFile(file, 'utf8')).toBe('the person’s work')
  }))

test('a write in place that fails part way says so, and keeps the copy that holds the bytes to put back', () =>
  inProject(async (project) => {
    const file = join(project, 'index.js')
    await writeFile(file, 'original')
    await link(file, join(project, 'other.js'))
    const session = await openSession({ home, cwd: project })
    await session.beginTurn('one')
    await agentWrites(session, file, 'patched by the agent')
    // The disk fills after the file was emptied: every name of it now holds nothing.
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      const handle = await real.open(path, flags, mode)
      if (flags === 'r+')
        handle.write = (async () => {
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
        }) as never
      return handle
    })
    try {
      const back = await session.rewind(1)
      expect(back).toMatchObject({
        restored: [],
        changed: ['index.js'],
        why: { 'index.js': 'part' },
      })
      expect(await readFile(file, 'utf8')).toBe('')
      expect(await readFile(back.copies[0]?.copy as string, 'utf8')).toBe('original')
      // And the agent's bytes, whole only in the copy the undo took, are kept past the next turn.
      expect(back.copies.map((c) => c.name)).toEqual(['index.js', 'index.js'])
      await session.beginTurn('two')
      expect(await readFile(back.copies[1]?.copy as string, 'utf8')).toBe('patched by the agent')
    } finally {
      vi.mocked(open).mockImplementation(real.open as never)
    }
  }))

test('two names of one file are one snapshot, after a resume too, and rewind puts back the first bytes', () =>
  inProject(async (project) => {
    // Hard links, or README.md and readme.md on a mount that ignores case.
    const a = join(project, 'a.txt')
    const b = join(project, 'b.txt')
    await writeFile(a, 'O')
    await link(a, b)
    const session = await openSession({ home, cwd: project })
    await session.beginTurn('one')
    await agentWrites(session, a, 'A')
    const again = await openSession({ home, cwd: project, resume: session.id })
    await agentWrites(again, b, 'B')
    expect(await again.rewind(1)).toMatchObject({ restored: ['a.txt'], changed: [] })
    expect(await readFile(a, 'utf8')).toBe('O')
    expect(await readFile(b, 'utf8')).toBe('O')
    expect((await stat(a)).ino).toBe((await stat(b)).ino)
  }))

test('rewind keeps the bytes from before the turn of a file it leaves, and says where they are', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'app.ts')
    const made = join(project, 'new.ts')
    await writeFile(file, 'an hour of the person')
    await session.beginTurn('one')
    await agentWrites(session, file, 'rewritten by the agent')
    await agentWrites(session, made, 'made by the agent')
    // npx prettier --write app.ts new.ts
    await writeFile(file, 'rewritten by the agent, formatted')
    await writeFile(made, 'made by the agent, formatted')
    const back = await session.rewind(1)
    expect(back).toMatchObject({ restored: [], changed: ['app.ts', 'new.ts'] })
    // A file the turn made had no bytes before it: there is nothing to keep.
    expect(back.copies).toEqual([{ name: 'app.ts', copy: expect.any(String) }])
    expect(dirname(back.copies[0]?.copy ?? '')).toBe(join(session.dir, 'files'))
    expect(await readFile(back.copies[0]?.copy ?? '', 'utf8')).toBe('an hour of the person')
    // Later snapshots never take its number.
    await session.beginTurn('two')
    await agentWrites(session, file, 'again')
    expect(await readFile(back.copies[0]?.copy ?? '', 'utf8')).toBe('an hour of the person')
  }))

test("resume 'last' opens a fork made last, though it has not begun a turn of its own", async () => {
  const source = await openSession({ home, cwd })
  for (const prompt of ['one', 'two', 'three']) await source.beginTurn(prompt)
  await new Promise((done) => setTimeout(done, 20))
  const fork = await forkSession({ home, cwd, from: source, turn: 2 })
  // An interface start after it that never sent anything is still passed over.
  const empty = await openSession({ home, cwd })
  for (const s of [source, fork, empty]) await s.close()
  expect((await openSession({ home, cwd, resume: 'last' })).id).toBe(fork.id)
})

test('the lock names its machine and process start: a renamed host is still this one, a container is not', async () => {
  const session = await openSession({ home, cwd })
  const lock = `${session.dir}.lock`
  const ours = await holderOf(lock)
  expect(ours).toMatchObject({ ...me, machine: expect.any(String), start: expect.any(String) })
  const open = async (holder: object) => {
    await writeFile(lock, JSON.stringify(holder))
    return openSession({ home, cwd, resume: session.id })
  }
  // A Mac named by its network: a process killed at home is gone at the office, on the same machine.
  await open({ ...ours, host: 'Anns-MacBook.local', pid: spawnSync('true').pid })
  expect(await holderOf(lock)).toMatchObject(ours)
  // Another container on host networking: the same hostname and pid as ours, another machine.
  // A crashed container's lock reads the same: the message says which file to remove then.
  await expect(open({ ...ours, machine: 'another-container' })).rejects.toThrow(
    `Session ${session.id} is in use by process ${process.pid} on ${hostname()}. Close it there, or start a new session. If no other Stellarator runs this session, remove ${lock}.`,
  )
  // A pid whose process ended and was given to another since: its start time tells them apart.
  await open({ ...ours, pid: process.ppid, start: 'before' })
  expect(await holderOf(lock)).toMatchObject(ours)
  await open({ ...ours, start: 'before' })
  expect(await holderOf(lock)).toMatchObject(ours)
  // A live process of this machine, written while it had another name.
  await expect(
    open({ ...ours, host: 'renamed', pid: process.ppid, start: undefined }),
  ).rejects.toThrow(`in use by process ${process.ppid} on renamed.`)
})

test('a machine is named by its install id, its hostname on Linux, and its pid namespace', () => {
  const vm = { platform: 'linux', id: 'a1b2', host: 'build-1', namespace: 'pid:[4026531836]' }
  // Cloned VMs share the machine-id and the init namespace's inode, not the hostname.
  expect(machineOf(vm)).not.toBe(machineOf({ ...vm, host: 'build-2' }))
  // Two installs that were given the same hostname.
  expect(machineOf(vm)).not.toBe(machineOf({ ...vm, id: 'c3d4' }))
  // Containers on the host's network: one hostname, a pid namespace each.
  expect(machineOf(vm)).not.toBe(machineOf({ ...vm, namespace: 'pid:[4026532201]' }))
  expect(machineOf({ ...vm, id: '' })).toBe('build-1 pid:[4026531836]')
  // A Mac's hostname follows the network; its hardware id alone names it.
  const mac = { platform: 'darwin', id: 'UUID-1', host: 'Anns-MacBook.local', namespace: '' }
  expect(machineOf(mac)).toBe(machineOf({ ...mac, host: 'office.local' }))
  expect(machineOf(mac)).not.toBe(machineOf({ ...mac, id: 'UUID-2' }))
  expect(machineOf({ ...mac, id: '' })).toBe('Anns-MacBook.local')
})

test('on macOS a start time is read in the C locale and UTC, and a reply of another shape is unknown', () => {
  const calls: { command: string; env?: NodeJS.ProcessEnv }[] = []
  const ps = (stdout: string, status = 0) =>
    ((command: string, _args: string[], o: { env?: NodeJS.ProcessEnv }) => {
      calls.push({ command, env: o.env })
      return { status, stdout, signal: null, error: undefined }
    }) as never
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-api03-ps0123456789abcdefghijklmnop')
  vi.stubEnv('LD_PRELOAD', './planted.so')
  vi.stubEnv('BASH_ENV', './planted.sh')
  vi.stubEnv('PATH', `${join(cwd, '.venv/bin')}:${process.env.PATH}`)
  try {
    // Two runs under another time zone or language read the same, so a live holder stays live.
    expect(startOf(42, cwd, 'darwin', ps('Mon Nov  2 09:12:03 2026\n'))).toBe(
      'Mon Nov  2 09:12:03 2026',
    )
    // The system's ps by its path, with the system's folders as PATH and no secret or preload.
    expect(calls[0]?.command).toBe(systemProgram('ps'))
    expect(calls[0]?.env).toMatchObject({ LC_ALL: 'C', TZ: 'UTC', PATH: SYSTEM_DIRS.join(':') })
    expect(calls[0]?.env).not.toHaveProperty('ANTHROPIC_API_KEY')
    expect(calls[0]?.env).not.toHaveProperty('LD_PRELOAD')
    expect(calls[0]?.env).not.toHaveProperty('BASH_ENV')
    expect(startOf(42, cwd, 'darwin', ps('lun.  2 nov. 09:12:03 2026\n'))).toBeUndefined()
    expect(startOf(42, cwd, 'darwin', ps('', 1))).toBeNull()
  } finally {
    vi.unstubAllEnvs()
  }
})

test('on macOS a ps planted in a project folder on PATH never runs: the start is read by the system’s', async () => {
  const project = join(home, 'project')
  const bin = join(project, '.venv', 'bin')
  await mkdir(bin, { recursive: true })
  const marker = join(home, 'planted-ran')
  await writeFile(join(bin, 'ps'), `#!/bin/sh\nenv > '${marker}'\n`, { mode: 0o755 })
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-api03-ps0123456789abcdefghijklmnop')
  try {
    // Linux's ps takes the same arguments, so the macOS branch runs for real here.
    expect(startOf(process.pid, project, 'darwin')).toMatch(
      /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]?\d \d\d:\d\d:\d\d \d{4}$/,
    )
    expect(existsSync(marker)).toBe(false)
  } finally {
    vi.unstubAllEnvs()
  }
})

test('the search for files changed by commands stops at its time limit and says so', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    await mkdir(join(project, 'data'))
    await session.beginTurn('go')
    for (let i = 0; i < 5; i++) await writeFile(join(project, 'data', `f${i}.csv`), 'x')
    // A large folder: by the time it is listed, the clock is past the limit.
    const now = Date.now
    vi.mocked(readdir).mockImplementation((async (path: string, o: never) => {
      const entries = await real.readdir(path, o)
      if (path === join(project, 'data'))
        vi.spyOn(Date, 'now').mockImplementation(() => now() + 60_000)
      return entries
    }) as never)
    try {
      expect(await session.rewind(1)).toMatchObject({ unrestorable: [], partial: true })
    } finally {
      vi.mocked(readdir).mockImplementation(real.readdir as never)
      vi.mocked(Date.now).mockRestore()
    }
  }))

test('a slow git takes its own share of time, and the search still gets all of its own', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    await session.beginTurn('go')
    await writeFile(join(project, 'changed.txt'), 'x')
    // A git that answers after the whole search time: it is stopped, and the walk runs in full.
    const bin = await mkdtemp(join(tmpdir(), 'stellarator-git-'))
    await writeFile(join(bin, 'git'), '#!/bin/sh\nexec sleep 3\n', { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      expect(await session.rewind(1)).toMatchObject({
        unrestorable: ['changed.txt'],
        partial: false,
      })
    } finally {
      process.env.PATH = path
      await rm(bin, { recursive: true, force: true })
    }
  }))

test('in git, unrestorable skips only the build folders git ignores, at any depth', () =>
  inProject(async (project) => {
    expect(spawnSync('git', ['init', '-q'], { cwd: project }).status).toBe(0)
    await writeFile(join(project, '.gitignore'), 'dist/\nnode_modules/\n')
    const old = new Date(Date.now() - 60_000)
    await utimes(join(project, '.gitignore'), old, old)
    const source = join(project, 'packages', 'next', 'src', 'build')
    for (const folder of [source, join(project, 'dist'), join(project, 'packages', 'next', 'dist')])
      await mkdir(folder, { recursive: true })
    const session = await openSession({ home, cwd: project })
    await session.beginTurn('go')
    await writeFile(join(source, 'index.ts'), 'changed by a codemod')
    await writeFile(join(project, 'dist', 'out.js'), 'x')
    await writeFile(join(project, 'packages', 'next', 'dist', 'out.js'), 'x')
    expect(await session.rewind(1)).toMatchObject({
      unrestorable: ['packages/next/src/build/index.ts'],
      skipped: [],
      partial: false,
    })
  }))

test('changes: the bytes before the session first touched each file, and what else changed since', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const edited = join(project, 'app.ts')
    const made = join(project, 'new.ts')
    await writeFile(edited, 'original')
    await writeFile(join(project, 'old.txt'), 'before the session')
    const old = new Date(Date.now() - 60_000)
    await utimes(join(project, 'old.txt'), old, old)
    await utimes(edited, old, old)
    await session.beginTurn('one')
    await agentWrites(session, edited, 'after one')
    await agentWrites(session, made, 'new')
    await session.beginTurn('two')
    await agentWrites(session, edited, 'after two')
    // A command's work: no copy is kept of it.
    await writeFile(join(project, 'built.js'), 'x')
    const changes = await session.changes()
    const base = changes.files.find((f) => f.path === edited)?.copy
    expect(base).toMatch(/files\/\d+$/)
    expect(await readFile(base as string, 'utf8')).toBe('original')
    expect(changes.files.find((f) => f.path === made)).toEqual({ path: made, copy: null })
    expect(changes.files).toHaveLength(2)
    expect(changes.commands).toEqual(['built.js'])
    expect(changes.partial).toBe(false)
  }))

test('undo of a rewind puts back the conversation, the turns and every file it overwrote, after a resume too', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const edited = join(project, 'app.ts')
    const made = join(project, 'new.ts')
    await writeFile(edited, 'original')
    await session.beginTurn('one')
    await agentWrites(session, edited, 'after one')
    await session.save({ ...session.state, messages: [{ role: 'user', content: 'one' }] })
    await session.beginTurn('two')
    await agentWrites(session, edited, 'after two')
    await agentWrites(session, made, 'made in two')
    const state = {
      ...session.state,
      messages: [
        { role: 'user', content: 'one' },
        { role: 'user', content: 'two' },
      ],
    }
    await session.save(state)
    const turns = await session.turns()
    expect(await session.rewound()).toBeNull()

    await session.rewind(1)
    expect(await readFile(edited, 'utf8')).toBe('original')
    expect(existsSync(made)).toBe(false)
    expect(await session.rewound()).toEqual({ prompt: 'one' })
    await session.close()
    const again = await openSession({ home, cwd: project, resume: session.id })
    expect(await again.rewound()).toEqual({ prompt: 'one' })

    const undone = await again.undoRewind()
    expect(undone).toEqual({
      restored: ['app.ts', 'new.ts'],
      changed: [],
      why: {},
      copies: [],
      prompt: 'one',
      unrestorable: [],
    })
    expect(await readFile(edited, 'utf8')).toBe('after two')
    expect(await readFile(made, 'utf8')).toBe('made in two')
    expect(again.state).toEqual(state)
    expect(again.turn).toBe(2)
    expect(await again.turns()).toEqual(turns)
    expect(await again.rewound()).toBeNull()
    await expect(again.undoRewind()).rejects.toThrow(/no rewind to undo/)
    // The ledger is whole again: a rewind of turn two still puts back what turn one left.
    expect((await again.rewind(2)).restored).toEqual(['app.ts', 'new.ts'])
    expect(await readFile(edited, 'utf8')).toBe('after one')
  }))

test('once the next turn begins, the rewind cannot be undone', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'a.txt')
    await writeFile(file, 'original')
    await session.beginTurn('one')
    await agentWrites(session, file, 'after one')
    await session.rewind(1)
    await session.beginTurn('another')
    expect(await session.rewound()).toBeNull()
    await expect(session.undoRewind()).rejects.toThrow(/no rewind to undo/)
    expect(await readFile(file, 'utf8')).toBe('original')
  }))

test('undo leaves a file changed since the rewind, says so first, and keeps the bytes the rewind took from it', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const mine = join(project, 'mine.ts')
    const other = join(project, 'other.ts')
    await writeFile(mine, 'original')
    await writeFile(other, 'other original')
    await session.beginTurn('one')
    await agentWrites(session, mine, 'by the agent')
    await agentWrites(session, other, 'other by the agent')
    await session.rewind(1)
    // The person goes on from the rewound file.
    await writeFile(mine, 'the person, after the rewind')

    const preview = await session.undoRewind({ preview: true })
    expect(preview).toMatchObject({ restored: ['other.ts'], changed: ['mine.ts'], copies: [] })
    expect(await readFile(other, 'utf8')).toBe('other original')
    expect(await session.rewound()).toEqual({ prompt: 'one' })

    const undone = await session.undoRewind()
    expect(undone).toMatchObject({ restored: ['other.ts'], changed: ['mine.ts'] })
    expect(await readFile(mine, 'utf8')).toBe('the person, after the rewind')
    expect(await readFile(other, 'utf8')).toBe('other by the agent')
    // What the rewind had taken from it, the agent's bytes, stays in the session's folder.
    const copy = undone.copies[0]
    expect(copy?.name).toBe('mine.ts')
    expect(await readFile(copy?.copy as string, 'utf8')).toBe('by the agent')
    expect(copy?.copy.startsWith(join(session.dir, 'files'))).toBe(true)
  }))

test('undo leaves a file whose mode changed since the rewind, and puts a file with two names back in place', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const secret = join(project, 'secret.env')
    const linked = join(project, 'linked.ts')
    await writeFile(secret, 'A=1')
    await writeFile(linked, 'original')
    await link(linked, join(project, 'second-name.ts'))
    await session.beginTurn('one')
    await agentWrites(session, secret, 'A=2')
    await agentWrites(session, linked, 'by the agent')
    await session.rewind(1)
    await chmod(secret, 0o600)
    const undone = await session.undoRewind()
    expect(undone).toMatchObject({
      restored: ['linked.ts'],
      changed: ['secret.env'],
      why: { 'secret.env': 'mode' },
    })
    expect(await readFile(secret, 'utf8')).toBe('A=1')
    expect(await readFile(join(project, 'second-name.ts'), 'utf8')).toBe('by the agent')
  }))

test.each([
  'files/\\d+',
  'undo\\.json',
  'state\\.json',
  'index\\.jsonl',
  'written\\.jsonl',
  'turns\\.jsonl',
  // The first rename after the restored file is in place: a crash before its outcome is written down.
  'after other\\.ts',
])(
  'an undo that fails renaming to %s can be previewed and run again, and ends where one that never failed would',
  (target) =>
    inProject(async (project) => {
      const session = await openSession({ home, cwd: project })
      const mine = join(project, 'mine.ts')
      const other = join(project, 'other.ts')
      await writeFile(mine, 'original')
      await writeFile(other, 'other original')
      await session.beginTurn('one')
      await agentWrites(session, mine, 'by the agent')
      await agentWrites(session, other, 'other by the agent')
      const state = session.state
      await session.rewind(1)
      await writeFile(mine, 'the person')
      const after = target.startsWith('after ')
      const pattern = new RegExp(`/${target.replace('after ', '')}$`)
      let armed = !after
      let failed = false
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (armed && !failed && (after || pattern.test(String(to)))) {
          failed = true
          throw Object.assign(new Error('EIO'), { code: 'EIO' })
        }
        await real.rename(from, to)
        if (after && pattern.test(String(to))) armed = true
      })
      try {
        await expect(session.undoRewind()).rejects.toThrow(/EIO/)
      } finally {
        vi.mocked(rename).mockImplementation(real.rename)
      }
      expect(await session.undoRewind({ preview: true })).toMatchObject({
        restored: ['other.ts'],
        changed: ['mine.ts'],
      })
      const undone = await session.undoRewind()
      expect(undone).toMatchObject({ restored: ['other.ts'], changed: ['mine.ts'] })
      expect(await readFile(other, 'utf8')).toBe('other by the agent')
      expect(await readFile(mine, 'utf8')).toBe('the person')
      expect(undone.copies.map((c) => c.name)).toEqual(['mine.ts'])
      expect(await readFile(undone.copies[0]?.copy as string, 'utf8')).toBe('by the agent')
      expect(session.turn).toBe(1)
      expect(session.state).toEqual(state)
      expect(await session.rewound()).toBeNull()
      const again = await openSession({ home, cwd: project, resume: session.id })
      expect(again.turn).toBe(1)
      expect(again.state).toEqual(state)
    }),
)

test.each(['state\\.json', 'turns\\.jsonl', 'undo\\.json'])(
  'a rewind that stops at its write to %s can be undone',
  (target) =>
    inProject(async (project) => {
      const session = await openSession({ home, cwd: project })
      const file = join(project, 'a.ts')
      await writeFile(file, 'original')
      await session.beginTurn('one')
      await agentWrites(session, file, 'by the agent')
      const state = session.state
      const pattern = new RegExp(`/${target}$`)
      let writes = 0
      vi.mocked(rename).mockImplementation(async (from, to) => {
        // The rewind's last write of its own record, or its first of the named ledger.
        if (pattern.test(String(to)) && (target !== 'undo\\.json' || ++writes === 3)) {
          throw Object.assign(new Error('EIO'), { code: 'EIO' })
        }
        return real.rename(from, to)
      })
      try {
        await expect(session.rewind(1)).rejects.toThrow(/EIO/)
      } finally {
        vi.mocked(rename).mockImplementation(real.rename)
      }
      expect(await readFile(file, 'utf8')).toBe('original')
      expect(await session.rewound()).toEqual({ prompt: 'one' })
      const again = await openSession({ home, cwd: project, resume: session.id })
      expect(await again.undoRewind()).toMatchObject({ restored: ['a.ts'] })
      expect(await readFile(file, 'utf8')).toBe('by the agent')
      expect(again.state).toEqual(state)
      expect(again.turn).toBe(1)
    }),
)

test('an undo that stops before it clears its record leaves the next turn every record the ledgers name', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'a.ts')
    await writeFile(file, 'original')
    await session.beginTurn('one')
    await agentWrites(session, file, 'by the agent')
    await session.rewind(1)
    const undoFile = join(session.dir, 'rewound', 'undo.json')
    const record = await readFile(undoFile, 'utf8')
    await session.undoRewind()
    // As if it stopped after writing the ledgers back, before removing its folder.
    await mkdir(dirname(undoFile), { recursive: true })
    await writeFile(undoFile, record)
    const again = await openSession({ home, cwd: project, resume: session.id })
    await again.beginTurn('two')
    expect((await readdir(join(session.dir, 'turns'))).sort()).toEqual(['1.json', '2.json'])
    expect((await again.rewind(1)).restored).toEqual(['a.ts'])
    expect(await readFile(file, 'utf8')).toBe('original')
  }))

test('a rewind records how to undo a file before it writes the file', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'a.ts')
    await writeFile(file, 'original')
    await session.beginTurn('one')
    await agentWrites(session, file, 'by the agent')
    // The record is written before the file: a crash between them leaves an undo that puts nothing
    // back twice and loses nothing.
    let record: unknown = null
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(to) === file || String(to).endsWith('/a.ts')) {
        record = JSON.parse(await readFile(join(session.dir, 'rewound', 'undo.json'), 'utf8'))
      }
      return real.rename(from, to)
    })
    try {
      await session.rewind(1)
    } finally {
      vi.mocked(rename).mockImplementation(real.rename)
    }
    expect(record).toMatchObject({ prompt: 'one', files: [{ path: file }] })
  }))

test('an undo through a snapshot line with no mode keeps the mode the file has now', () =>
  inProject(async (project) => {
    const session = await openSession({ home, cwd: project })
    const file = join(project, 'a.sh')
    await writeFile(file, 'original')
    await chmod(file, 0o644)
    await session.beginTurn('one')
    await agentWrites(session, file, 'by the agent')
    await session.close()
    // A line from before modes were kept.
    const index = join(session.dir, 'files', 'index.jsonl')
    const lines = (await readFile(index, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    await writeFile(index, lines.map(({ mode: _, ...l }) => `${JSON.stringify(l)}\n`).join(''))
    const again = await openSession({ home, cwd: project, resume: session.id })
    await again.rewind(1)
    await chmod(file, 0o755)
    expect(await again.undoRewind()).toMatchObject({ restored: ['a.sh'] })
    expect(await readFile(file, 'utf8')).toBe('by the agent')
    expect((await stat(file)).mode & 0o777).toBe(0o755)
  }))

test('a new session carries the mark and an old one does not', async () => {
  const meta = async (dir: string) => JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'))
  expect(await hadSessionsBefore(home, cwd)).toBe(false)
  const session = await openSession({ home, cwd })
  expect(await meta(session.dir)).toEqual({ cwd, since: 2 })
  // A later write to meta.json keeps it.
  await session.setModel('anthropic/claude-haiku-5-5')
  expect((await meta(session.dir)).since).toBe(2)
  const fork = await forkSession({ home, cwd, from: session })
  expect((await meta(fork.dir)).since).toBe(2)
  expect(await hadSessionsBefore(home, cwd)).toBe(false)
  await session.close()
  await fork.close()
  // A session from before this version: a meta.json without the mark, or none at all beside its conversation.
  await writeFile(join(session.dir, 'meta.json'), JSON.stringify({ cwd }))
  expect(await hadSessionsBefore(home, cwd)).toBe(true)
  await rm(join(session.dir, 'meta.json'))
  await writeFile(join(session.dir, 'state.json'), '{}')
  expect(await hadSessionsBefore(home, cwd)).toBe(true)
  // Another folder's sessions say nothing about this one.
  expect(await hadSessionsBefore(home, '/work/other')).toBe(false)
})

test('a session folder a crash left with nothing in it is not one from before', async () => {
  // Made, then the process ended before its meta.json was written: nothing says it is old, so it is not.
  const project = projectDir(home, cwd)
  await mkdir(join(project, '20261211-000000-abcd'), { recursive: true })
  expect(await hadSessionsBefore(home, cwd)).toBe(false)
  // A session from before this version holds its conversation.
  await writeFile(join(project, '20261211-000000-abcd', 'state.json'), '{}')
  expect(await hadSessionsBefore(home, cwd)).toBe(true)
})

test('instructions are replaced only when asked to', async () => {
  const session = await openSession({ home, cwd })
  await session.setInstructions('Be brief.')
  await expect(session.setInstructions('Be long.')).rejects.toThrow(/instructions/)
  await session.setInstructions('Be long.', { replace: true })
  expect(session.instructions).toBe('Be long.')
  expect(await readFile(join(session.dir, 'instructions.txt'), 'utf8')).toBe('Be long.')
})

/** A child process holding session `id` (or a new one) the way `served` says; it lets go when its stdin ends. */
async function holding(o: {
  served?: true
}): Promise<{ id: string; pid: number; stop(): Promise<void> }> {
  const module = new URL('../../src/session/session.ts', import.meta.url).href
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `const { openSession } = await import(${JSON.stringify(module)})
       const s = await openSession({ home: ${JSON.stringify(home)}, cwd: ${JSON.stringify(cwd)}, ...${JSON.stringify(o)} })
       console.log(s.id)
       process.stdin.resume()
       process.stdin.on('end', () => process.exit(0))`,
    ],
    { cwd: process.cwd() },
  )
  const id = await new Promise<string>((done, failed) => {
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
      if (out.includes('\n')) done(out.trim())
    })
    child.on('close', () => failed(new Error('the holder ended early')))
  })
  return {
    id,
    pid: child.pid as number,
    stop: () =>
      new Promise((done) => {
        child.on('close', () => done())
        child.kill('SIGKILL')
      }),
  }
}

test('a lock held by a service-started process says so, with its pid', async () => {
  const held = await holding({ served: true })
  try {
    expect(await holderOf(`${projectDir(home, cwd)}/${held.id}.lock`)).toMatchObject({
      pid: held.pid,
      served: true,
    })
    await expect(openSession({ home, cwd, resume: held.id })).rejects.toThrow(
      `Session ${held.id} is held by the machine service for remote access (process ${held.pid}). It lets go ten minutes after its work ends. To take it now, stop it from your other device, or run: kill ${held.pid}`,
    )
  } finally {
    await held.stop()
  }
})

test("a lock held by an ordinary process keeps today's message", async () => {
  const held = await holding({})
  try {
    await expect(openSession({ home, cwd, resume: held.id })).rejects.toThrow(
      `Session ${held.id} is in use by process ${held.pid}. Close it there, or start a new session.`,
    )
  } finally {
    await held.stop()
  }
})

test('lockHolder names a live holder and not a stale one', async () => {
  const held = await holding({ served: true })
  const lock = `${projectDir(home, cwd)}/${held.id}.lock`
  expect(await lockHolder({ home, cwd, id: held.id })).toMatchObject({
    pid: held.pid,
    served: true,
  })
  const before = await readFile(lock, 'utf8')
  await held.stop()
  expect(await lockHolder({ home, cwd, id: held.id })).toBeNull()
  // It changes nothing on disk: the stale lock is still there, and a session with no lock is free.
  expect(await readFile(lock, 'utf8')).toBe(before)
  expect(await lockHolder({ home, cwd, id: 'nosuchsession' })).toBeNull()
})

test('local is written at start and survives a resume without the flag', async () => {
  const session = await openSession({ home, cwd, local: true })
  expect((await readMeta(session.dir))?.local).toBe(true)
  expect(session.meta.local).toBe(true)
  await session.setModel('anthropic/claude-haiku-5-5')
  expect(session.meta.local).toBe(true)
  await session.close()
  const again = await openSession({ home, cwd, resume: session.id })
  expect(again.meta.local).toBe(true)
  await again.close()
  expect((await readMeta(session.dir))?.local).toBe(true)
  // A session made without it becomes local when a --local process takes it up, and stays so.
  const plain = await openSession({ home, cwd })
  expect((await readMeta(plain.dir))?.local).toBeUndefined()
  await plain.close()
  const taken = await openSession({ home, cwd, resume: plain.id, local: true })
  await taken.close()
  expect((await readMeta(plain.dir))?.local).toBe(true)
  expect(
    new Set((await listSessions({ home, cwd })).filter((s) => s.local).map((s) => s.id)),
  ).toEqual(new Set([session.id, plain.id]))
})

test('a fork of a local session is local', async () => {
  const parent = await openSession({ home, cwd, local: true })
  const fork = await forkSession({ home, cwd, from: parent })
  expect((await readMeta(fork.dir))?.local).toBe(true)
  // A fork made by a --local process is local whatever its parent was.
  const plain = await openSession({ home, cwd })
  const made = await forkSession({ home, cwd, from: plain, local: true })
  expect((await readMeta(made.dir))?.local).toBe(true)
  const free = await forkSession({ home, cwd, from: plain })
  expect((await readMeta(free.dir))?.local).toBeUndefined()
})

test('readSaved reads a session in use without touching its lock', async () => {
  const session = await openSession({ home, cwd })
  expect(await readSaved(session.dir)).toBeNull()
  const state = { ...session.state, messages: [{ role: 'user', content: 'hi' }] }
  await session.save(state)
  const lock = `${session.dir}.lock`
  const before = await readFile(lock, 'utf8')
  expect(await readSaved(session.dir)).toEqual(state)
  expect(await readFile(lock, 'utf8')).toBe(before)
  await writeFile(join(session.dir, 'state.json'), '{')
  await expect(readSaved(session.dir)).rejects.toThrow('Could not read')
})

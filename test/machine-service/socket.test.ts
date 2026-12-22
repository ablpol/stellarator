import { mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  controlSchema,
  fromSessionSchema,
  LINK_STATES,
  lineStream,
  SOCKET_LINE_MAX,
  SOCKET_VERSION,
  socketPath,
  statusSchema,
  toSessionSchema,
} from '../../src/machine-service/socket.js'
import { MAX_MESSAGE_BYTES } from '../../src/machines/index.js'

const card = {
  id: 'ab12-3',
  kind: 'write_outside',
  title: 'Write outside the folder',
  command: 'touch ../x',
  target: '/tmp/x',
  details: ['one'],
  sources: [],
  options: ['once', 'no'],
}
const live = {
  busy: true,
  streaming: 'Hel',
  streamBlock: 2,
  running: { callId: 'c1', name: 'bash', summary: 'ls', startedAt: 1 },
  thinking: null,
  waiting: null,
  card,
  queue: [{ text: 'next', steer: true, images: 0 }],
  status: { model: 'anthropic/x', contextPct: 3, costUsd: 0.01, effort: 'high', jobs: 1 },
}
const fromSession = [
  {
    type: 'hello',
    v: 1,
    session: 's1',
    cwd: '/work',
    process: 'ab12',
    pid: 42,
    served: true,
    version: '0.2.0',
    ticket: 't1',
  },
  {
    type: 'summary',
    title: 'Fix it',
    state: 'waiting',
    at: 5,
    startedAt: 4,
    costUsd: null,
    card: { id: 'ab12-3', title: 'Write outside the folder' },
  },
  { type: 'live', live },
  {
    type: 'page',
    re: 'r1',
    from: 0,
    items: [{ kind: 'user', text: 'hi', images: 0, from: 'iPhone' }],
    total: 1,
  },
  { type: 'done', re: 'd:1', error: 'card_gone' },
]
const toSession = [
  { type: 'attached', online: true },
  { type: 'refused', reason: 'folder' },
  { type: 'reach', on: false },
  { type: 'watch', on: true },
  { type: 'read', id: 'r1', from: 0 },
  {
    type: 'send',
    id: 'd:1',
    from: 'iPhone',
    text: 'hi',
    images: [{ mediaType: 'image/png', base64: 'AA==' }],
  },
  { type: 'answer', id: 'd:2', card: 'ab12-3', answer: 'no', note: 'not that' },
  { type: 'interrupt', id: 'd:3' },
  { type: 'stopJobs', id: 'd:4' },
  { type: 'leave' },
]
const status = {
  type: 'status',
  pid: 7,
  version: '0.2.0',
  since: 1,
  link: 'online',
  name: 'Studio Mac',
  modelAccess: 'key',
  shell: 'read',
  sessions: 2,
  apps: 1,
}

const types = (schema: { options: readonly { shape: { type: { value: string } } }[] }) =>
  schema.options.map((o) => o.shape.type.value)

it('names the socket in the machine folder of the home', () => {
  expect(socketPath('/h')).toBe('/h/machine/service.sock')
  // No message the protocol allows can end a session's connection.
  expect(SOCKET_LINE_MAX).toBeGreaterThan(MAX_MESSAGE_BYTES)
})

it('parses one of every line each way, and refuses an unknown type and a wrong version', () => {
  for (const m of fromSession) expect(fromSessionSchema.parse(m)).toEqual(m)
  for (const m of toSession) expect(toSessionSchema.parse(m)).toEqual(m)
  for (const type of ['status', 'reload', 'stop'])
    expect(controlSchema.parse({ type })).toEqual({ type })
  expect(statusSchema.parse(status)).toEqual(status)
  for (const link of LINK_STATES) expect(statusSchema.parse({ ...status, link }).link).toBe(link)

  expect(SOCKET_VERSION).toBe(1)
  expect(fromSessionSchema.safeParse({ ...fromSession[0], v: 2 }).success).toBe(false)
  expect(fromSessionSchema.safeParse({ type: 'folders', folders: ['/'] }).success).toBe(false)
  expect(toSessionSchema.safeParse({ type: 'pair', code: '123456' }).success).toBe(false)
  expect(controlSchema.safeParse({ type: 'setRemember', on: true }).success).toBe(false)
  expect(statusSchema.safeParse({ ...status, link: 'maybe' }).success).toBe(false)
  expect(
    toSessionSchema.safeParse({ type: 'answer', id: 'x', card: 'c', answer: 'yes' }).success,
  ).toBe(false)
})

it('no line of the socket can change a folder, a pairing or a setting', () => {
  expect(types(toSessionSchema).sort()).toEqual(
    [
      'attached',
      'refused',
      'reach',
      'watch',
      'read',
      'send',
      'answer',
      'interrupt',
      'stopJobs',
      'leave',
    ].sort(),
  )
  expect(types(fromSessionSchema).sort()).toEqual(
    ['hello', 'summary', 'live', 'page', 'done'].sort(),
  )
  expect(types(controlSchema).sort()).toEqual(['reload', 'status', 'stop'])
})

const dirs: string[] = []
const servers: Server[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A server whose one connection reads lines with `lineStream`; what it read, and whether it ended. */
async function server() {
  const dir = mkdtempSync(join(tmpdir(), 'stellarator-sock-'))
  dirs.push(dir)
  const path = join(dir, 's.sock')
  const got: unknown[] = []
  let bad = 0
  let ended = false
  let peer: ReturnType<typeof lineStream<unknown>> | undefined
  const s = createServer((socket: Socket) => {
    socket.on('close', () => {
      ended = true
    })
    peer = lineStream(
      socket,
      toSessionSchema,
      (m) => got.push(m),
      () => bad++,
    )
  })
  servers.push(s)
  await new Promise<void>((done) => s.listen(path, done))
  const client = connect(path)
  await new Promise<void>((done) => client.on('connect', done))
  let clientEnded = false
  client.on('close', () => {
    clientEnded = true
  })
  client.on('error', () => {})
  return {
    client,
    got,
    bad: () => bad,
    ended: () => ended && clientEnded,
    peer: () => peer,
  }
}

const until = async (check: () => boolean) => {
  const end = Date.now() + 5000
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 5))
  }
}

it('reads lines split across writes, and sends one object a line', async () => {
  const s = await server()
  const line = `${JSON.stringify(toSession[4])}\n${JSON.stringify(toSession[3])}\n`
  s.client.write(line.slice(0, 7))
  s.client.write(line.slice(7))
  await until(() => s.got.length === 2)
  expect(s.got).toEqual([toSession[4], toSession[3]])
  let heard = ''
  s.client.on('data', (chunk) => {
    heard += chunk
  })
  expect(s.peer()?.send({ type: 'done', re: 'x' })).toBe(true)
  await until(() => heard.endsWith('\n'))
  expect(heard).toBe('{"type":"done","re":"x"}\n')
  expect(s.bad()).toBe(0)
})

it('a line over SOCKET_LINE_MAX, or one that is not JSON, ends the connection', async () => {
  const notJson = await server()
  notJson.client.write(`${JSON.stringify(toSession[2])}\nnot json\n`)
  await until(() => notJson.ended())
  expect(notJson.got).toEqual([toSession[2]])
  expect(notJson.bad()).toBe(1)
  expect(notJson.peer()?.send({ type: 'done', re: 'x' })).toBe(false)

  const unknown = await server()
  unknown.client.write(`${JSON.stringify({ type: 'addFolder', path: '/' })}\n`)
  await until(() => unknown.ended())
  expect(unknown.got).toEqual([])
  expect(unknown.bad()).toBe(1)

  const long = await server()
  // No line end: the connection ends once more than the most a line may hold has come.
  long.client.write(Buffer.alloc(SOCKET_LINE_MAX + 1, 0x61))
  await until(() => long.ended())
  expect(long.bad()).toBe(1)
})

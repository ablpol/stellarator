import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { machineDir } from '../../src/machine-service/config.js'
import { socketPath } from '../../src/machine-service/socket.js'
import { openSession } from '../../src/session/session.js'

// The built command in plain mode, with a service listening on the home's socket: which sessions say
// hello to it. Nothing is typed, so no request reaches a model. The build goes to its own folder.

const PKG = fileURLToPath(new URL('../..', import.meta.url))
const OUT = join(PKG, 'node_modules', '.remote-dist')
const CLI = join(OUT, 'cli.js')
const KEY = 'sk-ant-fake-0123456789-remote-view'
vi.setConfig({ testTimeout: 30_000 })

beforeAll(() => {
  const tsc = createRequire(join(PKG, 'package.json')).resolve('typescript/bin/tsc')
  execFileSync(process.execPath, [tsc, '-p', PKG, '--outDir', OUT])
}, 120_000)

let home: string
let work: string
let server: Server | undefined
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'st-rh-')))
  work = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-remote-work-')))
})
afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()))
  server = undefined
  await rm(home, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
})

/** Starts the interface, a service listening; after a second and a half, ends its input. What said hello. */
async function hellos(args: string[], env: Record<string, string> = {}) {
  machineDir(home)
  const said: { type: string }[] = []
  server = createServer((socket) => {
    let rest = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      rest += chunk
      for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
        const line = JSON.parse(rest.slice(0, at))
        rest = rest.slice(at + 1)
        if (line.type !== 'hello') continue
        said.push(line)
        socket.write(`${JSON.stringify({ type: 'attached', online: true })}\n`)
      }
    })
    socket.on('error', () => {})
  })
  await new Promise<void>((done) => server?.listen(socketPath(home), done))
  const { ANTHROPIC_BASE_URL: _unused, STELLARATOR_SESSION: _nested, ...rest } = process.env
  const child = spawn(
    process.execPath,
    [
      CLI,
      ...args,
      '--plain',
      '--model',
      'anthropic/claude-haiku-5-5',
      '--base-url',
      'http://127.0.0.1:9',
    ],
    {
      cwd: work,
      env: {
        ...rest,
        ANTHROPIC_API_KEY: KEY,
        STELLARATOR_HOME: home,
        STELLARATOR_KEYCHAIN: 'off',
        ...env,
      } as NodeJS.ProcessEnv,
    },
  )
  let stdout = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const code = new Promise<number | null>((done) => child.on('close', done))
  await new Promise((done) => setTimeout(done, 1500))
  child.stdin.end()
  expect(await code, stderr).toBe(0)
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()))
  server = undefined
  return { said, stdout }
}

it("the home's socket path fits a Mac's 103 bytes, whose temporary folder takes 56", async () => {
  const tmp = await realpath(tmpdir())
  expect(socketPath(home).startsWith(tmp)).toBe(true)
  expect(Buffer.byteLength(socketPath(home).slice(tmp.length))).toBeLessThanOrEqual(103 - 56)
})

it('a session at the terminal says hello to the service, in Full access and in the home folder too', async () => {
  const plain = await hellos([])
  expect(plain.said).toHaveLength(1)
  expect(plain.said[0]).toMatchObject({ type: 'hello', v: 1, cwd: work, served: false })
  expect(plain.stdout).toContain('Remote on.')
  expect((await hellos(['--mode', 'full'])).said).toHaveLength(1)
  expect((await hellos([], { HOME: work })).said).toHaveLength(1)
})

it('a --local, a demo, a nested session and a session kept local never connect to the socket', async () => {
  expect((await hellos(['--local'])).said).toEqual([])
  expect((await hellos(['--demo'], { ANTHROPIC_API_KEY: '' })).said).toEqual([])
  expect((await hellos([], { STELLARATOR_SESSION: '1' })).said).toEqual([])
  const kept = await openSession({ home, cwd: work, local: true })
  await kept.close()
  expect((await hellos(['resume', kept.id])).said).toEqual([])
})

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { LOST_TOOL_OUTPUT } from '../../src/engine/saved-items.js'
import type { Send } from '../../src/providers/shared.js'
import type { AskAnswer, Asker } from '../../src/safety/ask.js'
import { reachedWithoutAsking } from '../../src/safety/containment.js'
import { requestId } from '../../src/safety/policy.js'
import { openSession } from '../../src/session/session.js'
import { DEMO_CARD, demoProject, demoSend } from '../../src/tui/demo.js'
import { createStore, type State, type Store } from '../../src/tui/store.js'

// The demo's scripted model, driven through the real store and tools in its sample project, with
// the network made to throw: the demo must never reach for it.

let home: string
let work: string
let store: Store | undefined

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-demo-home-')))
  work = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-demo-work-')))
  vi.stubEnv('STELLARATOR_HOME', home)
})
afterEach(async () => {
  await store?.quit(true)
  store = undefined
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
})

// The sample project's tests, run as the demo's script runs them: with node alone, which needs no
// network (npm's update check would reach its registry).
const nodeTest = (cwd: string) => spawnSync('node', ['--test'], { cwd, encoding: 'utf8' }).status

/**
 * A preload that makes every way out of the machine fail loudly and leaves a line in `log` for
 * each attempt: TCP and TLS (fetch, http and https all connect through net.Socket), UDP and name
 * lookups. Set through NODE_OPTIONS, it is loaded by every node process a command starts, the test
 * files that `node --test` runs included. Each process that loads it says so in `log.loaded`, so a
 * test can show the guard was there, not merely that nothing was logged.
 */
async function noNetwork(dir: string, log: string): Promise<string> {
  const hook = join(dir, 'no-network.mjs')
  await writeFile(
    hook,
    `import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(`${log}.loaded`)}, process.argv.slice(1).join(' ') + '\\n')
import dgram from 'node:dgram'
import dns from 'node:dns'
import net from 'node:net'
const refuse = (what) => () => {
  appendFileSync(${JSON.stringify(log)}, what + '\\n')
  throw new Error('no network in the demo: ' + what)
}
net.Socket.prototype.connect = refuse('connect')
dgram.Socket.prototype.send = refuse('udp')
dns.lookup = refuse('lookup')
dns.promises.lookup = refuse('lookup')
`,
  )
  return `--import=${hook}`
}

function waitFor(s: Store, check: (state: State) => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), 20_000)
    const stop = s.subscribe(() => {
      if (!check(s.get())) return
      clearTimeout(timer)
      stop()
      resolve()
    })
  })
}

test('the sample project has a real failing test, and an empty --cwd folder gets the project', async () => {
  const made = await demoProject(work)
  expect(made).toBe(work)
  expect(nodeTest(work)).toBe(1)
  // The demo's own project is opened again as it is, so a second process can open the same session.
  await writeFile(join(work, 'src/checkout/total.js'), 'changed\n')
  expect(await demoProject(work)).toBe(work)
  expect(await readFile(join(work, 'src/checkout/total.js'), 'utf8')).toBe('changed\n')
})

test('a --cwd folder holding anything but the demo is refused: the script runs commands and edits there', async () => {
  await writeFile(join(work, 'notes.txt'), 'mine\n')
  await expect(demoProject(work)).rejects.toThrow(/is not empty and holds no demo project/)
  expect(await readdir(work)).toEqual(['notes.txt'])
})

test('the preload that checks the demo for network use does catch a request', async () => {
  const log = join(home, 'network.log')
  const ran = spawnSync('node', ['-e', "fetch('http://example.invalid/').catch(() => {})"], {
    env: { ...process.env, NODE_OPTIONS: await noNetwork(home, log) },
    encoding: 'utf8',
  })
  expect(ran.status).toBe(0)
  expect(await readFile(log, 'utf8')).toMatch(/connect|lookup/)
})

test('the checkout session: four steps, the real fix and the receipt, and no network', async () => {
  await demoProject(work)
  // Each command the script runs, and each node process it starts, would log a connection here.
  const log = join(home, 'network.log')
  vi.stubEnv('NODE_OPTIONS', await noNetwork(home, log))
  // A fresh home and npm cache, so a command that reached for npm would run its update check here
  // rather than skip it for a check this machine made earlier.
  vi.stubEnv('HOME', home)
  vi.stubEnv('npm_config_cache', join(home, 'npm'))
  // npm skips that check where it reads CI (GitHub Actions sets CI and GITHUB_ACTIONS); CI=false
  // makes it run here too, so the guard sees it on the CI that gates releases.
  vi.stubEnv('CI', 'false')
  const session = await openSession({ home, cwd: work })
  const s: Store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session,
    model: 'demo/scripted',
    demo: true,
    sendFor: () => demoSend(s.asker),
    secrets: () => [],
  })
  store = s
  s.submit('fix the failing checkout test')
  await waitFor(s, (state) => !state.busy && state.items.some((i) => i.kind === 'receipt'))
  const items = s.get().items
  const steps = items.flatMap((i) =>
    i.kind === 'step' ? [`${i.step.name} ${i.step.summary}`] : [],
  )
  expect(steps).toEqual([
    'bash node --test',
    'read src/checkout/total.js',
    'edit src/checkout/total.js',
    'bash node --test',
  ])
  const results = items.flatMap((i) => (i.kind === 'step' ? [i.step.result] : []))
  expect(results[0]).toBe('exit 1')
  expect(results[3]).toBe('exit 0')
  const receipt = items.find((i) => i.kind === 'receipt')
  expect(receipt?.kind === 'receipt' && receipt.line).toMatch(
    /^scripted · 4 steps · 41\.8k in, 88% cached · 1\.2k out · \$0\.006 · \d+ s · 1 file \+1 −1$/,
  )
  expect(await readFile(join(work, 'src/checkout/total.js'), 'utf8')).toContain(
    'item.price * item.qty',
  )
  expect(nodeTest(work)).toBe(0)
  // The guard reached the script's own test runs, and none of them tried to leave the machine.
  expect(await readFile(`${log}.loaded`, 'utf8')).toMatch(/checkout\.test\.js/)
  expect(existsSync(log)).toBe(false)
}, 30_000)

test('tidy the tests: one write with two changes far apart, which leaves the tests as they ran', async () => {
  await demoProject(work)
  const session = await openSession({ home, cwd: work })
  const s: Store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session,
    model: 'demo/scripted',
    demo: true,
    sendFor: () => demoSend(s.asker),
    secrets: () => [],
  })
  store = s
  s.submit('tidy the tests')
  await waitFor(s, (state) => !state.busy && state.items.some((i) => i.kind === 'receipt'))
  const items = s.get().items
  const step = items.findLast((i) => i.kind === 'step')
  expect(step?.kind === 'step' && step.step).toMatchObject({
    name: 'write',
    summary: 'test/checkout.test.js',
    result: '+2 −1',
  })
  const kinds = step?.kind === 'step' ? step.step.diff?.lines.map((l) => l.kind) : []
  expect(kinds).toContain('gap')
  const receipt = items.find((i) => i.kind === 'receipt')
  expect(receipt?.kind === 'receipt' && receipt.line).toMatch(/ · 1 file \+2 −1$/)
  // Only names changed: the quantity test still fails, left for the checkout session to fix.
  expect(nodeTest(work)).toBe(1)
}, 30_000)

/** The whole text of the demo's answer to a conversation. */
async function replyTo(
  input: unknown[],
  o: { answer?: AskAnswer; send?: Send; signal?: AbortSignal } = {},
): Promise<string> {
  const asker: Asker = { ask: async () => o.answer ?? 'no' }
  const response = await (o.send ?? demoSend(asker))(
    new Request('http://demo.invalid/responses', {
      method: 'POST',
      body: JSON.stringify({ input }),
      signal: o.signal,
    }),
  )
  const text = await response.text()
  return [...text.matchAll(/"delta":"((?:[^"\\]|\\.)*)"/g)]
    .map((m) => JSON.parse(`"${m[1]}"`) as string)
    .join('')
}

const call = { type: 'function_call', call_id: 'c1', name: 'bash', arguments: '{}' }

test('the script follows the message that began the turn; a steer is quoted, not obeyed', async () => {
  const input = [
    { role: 'user', content: 'slow' },
    call,
    { type: 'function_call_output', call_id: 'c1', output: 'one' },
    { ...call, call_id: 'c2' },
    { type: 'function_call_output', call_id: 'c2', output: 'two' },
    { role: 'user', content: 'use two spaces' },
  ]
  expect(await replyTo(input)).toContain('You said: use two spaces')
})

test('after a call a stopped process lost, the next message begins a new turn', async () => {
  const input = [
    { role: 'user', content: 'slow' },
    call,
    { type: 'function_call_output', call_id: 'c1', output: LOST_TOOL_OUTPUT },
    { role: 'user', content: 'hello' },
  ]
  expect(await replyTo(input)).toContain('You wrote: hello.')
})

test('after an interrupt during a tool, the next message begins a new turn', async () => {
  const send = demoSend({ ask: async () => 'no' })
  const stop = new AbortController()
  const first = [{ role: 'user', content: 'slow' }]
  await replyTo(first, { send, signal: stop.signal })
  // The answer came; the person interrupted while its command ran.
  stop.abort()
  const input = [
    ...first,
    call,
    { type: 'function_call_output', call_id: 'c1', output: 'interrupted: the run was stopped' },
    { role: 'user', content: 'hello' },
  ]
  expect(await replyTo(input, { send })).toContain('You wrote: hello.')
})

/** The engine's own collector, for a test of what a collection may drop. */
setFlagsFromString('--expose-gc')
const gc = runInNewContext('gc') as () => void

test('after an interrupt, the new turn keeps its own script past its first request', async () => {
  const send = demoSend({ ask: async () => 'no' })
  const stop = new AbortController()
  const first = [{ role: 'user', content: 'slow' }]
  await replyTo(first, { send, signal: stop.signal })
  // A collection before the stop, as a busy process may make: the request is gone by then, and the
  // stop must still reach the script.
  for (let i = 0; i < 3; i++) {
    gc()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  stop.abort()
  const asked = [
    ...first,
    call,
    { type: 'function_call_output', call_id: 'c1', output: 'interrupted: the run was stopped' },
    { role: 'user', content: 'fix the failing checkout test' },
  ]
  expect(await replyTo(asked, { send })).toContain("I'll run the tests first")
  // Its four calls made, the checkout turn ends with its own summary, not the slow script's.
  const steps = [2, 3, 4, 5].flatMap((n) => [
    { ...call, call_id: `c${n}` },
    { type: 'function_call_output', call_id: `c${n}`, output: 'done' },
  ])
  expect(await replyTo([...asked, ...steps], { send })).toMatch(/^Fixed: the total ignored/)
})

test('the fallback reply quotes the first line with words, and adds no second stop', async () => {
  expect(await replyTo([{ role: 'user', content: 'hello?' }])).toMatch(/^You wrote: hello\? /)
  expect(await replyTo([{ role: 'user', content: '\nhello' }])).toMatch(/^You wrote: hello\. /)
})

test('the demo card asks about a host real use asks about', () => {
  const [host, port] = (DEMO_CARD.target as string).split(':')
  expect(reachedWithoutAsking('registry.npmjs.org', 443)).toBe(true)
  expect(reachedWithoutAsking(host as string, Number(port))).toBe(false)
  expect(DEMO_CARD.kind).toBe('network_host')
  expect(DEMO_CARD.id).toBe(requestId('network_host', DEMO_CARD.target as string))
  expect(DEMO_CARD.title).toBe(`Let a command of this session reach ${DEMO_CARD.target}.`)
  expect(DEMO_CARD.command).toContain(`https://${host}/`)
})

test('the card: the reply says what the person answered', async () => {
  const input = [{ role: 'user', content: 'add a .gitignore for node' }]
  expect(await replyTo(input, { answer: 'once' })).toBe(
    'Allowed once: raw.githubusercontent.com:443 for this one command. The demo fetches nothing, so no file was written.',
  )
  expect(await replyTo(input, { answer: 'always' })).toBe(
    'Allowed for this project: raw.githubusercontent.com:443 stays reachable for its commands. The demo fetches nothing, so no file was written.',
  )
  expect(await replyTo(input, { answer: 'no' })).toBe('Left the .gitignore out: you said no.')
})

test("a card refused with a note: the next request holds the note as the person's message, and the reply follows it", async () => {
  await demoProject(work)
  const inputs: unknown[][] = []
  const session = await openSession({ home, cwd: work })
  const s: Store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session,
    model: 'demo/scripted',
    demo: true,
    sendFor: () => {
      const send = demoSend(s.asker)
      return async (request) => {
        const body = (await request.clone().json()) as { input: unknown[] }
        inputs.push(body.input)
        return send(request)
      }
    },
    secrets: () => [],
  })
  store = s
  s.submit('add a .gitignore for node')
  await waitFor(s, (state) => state.card)
  s.answer('no', 'use the local mirror')
  await waitFor(
    s,
    (state) => !state.busy && state.items.filter((i) => i.kind === 'receipt').length === 2,
  )
  // The request after the refusal carries the note as what the person said.
  const after = inputs.at(-1) ?? []
  expect(after.at(-1)).toMatchObject({ role: 'user', content: 'use the local mirror' })
  expect(JSON.stringify(after)).toContain('Left the .gitignore out: you said no.')
  const said = s.get().items.flatMap((i) => (i.kind === 'text' ? [i.markdown] : []))
  expect(said.at(-1)).toBe(
    'Going on as you said instead: use the local mirror. The demo changes nothing, so nothing ran.',
  )
})

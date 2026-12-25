import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Send } from '../../src/providers/shared.js'
import type { AskAnswer, Asker, AskRequest } from '../../src/safety/ask.js'
import { findChecks } from '../../src/section/checks.js'
import { lineAsker, type RaceOptions, startRace } from '../../src/section/race.js'
import { call, reply, scripted } from '../tui/helpers.js'

const request = (over: Partial<AskRequest> = {}): AskRequest =>
  ({
    id: 'r1',
    kind: 'network_host',
    title: 'Let a command of this session reach api.example.com:443',
    target: 'api.example.com:443',
    options: ['once', 'always', 'no'],
    sources: [],
    ...over,
  }) as AskRequest

describe("a line's questions", () => {
  const asked = (answer: AskAnswer = 'no', auto = false) => {
    const ask = vi.fn(async (_: AskRequest) => answer)
    return { ask, asker: { ask, auto } as unknown as Asker }
  }
  const signal = new AbortController().signal

  it('go to the same person, name the line, and never offer an always that would be kept for a folder that goes', async () => {
    const { ask, asker } = asked()
    const line = lineAsker(asker, 2, '○ opus', () => [])
    expect(await line.ask(request(), signal)).toBe('no')
    const seen = ask.mock.calls[0]?.[0] as AskRequest
    expect(seen.options).toEqual(['once', 'no'])
    expect(seen.id).toBe('○ opus: r1')
    // What is said on the card is this line's.
    expect(seen.line).toBe(2)
    expect(seen.details?.at(-1)).toBe('asked by ○ opus')
  })
  it('are not asked again of a host this project always allows, and are of any other', async () => {
    const { ask, asker } = asked()
    const line = lineAsker(asker, 2, '○', () => ['api.example.com:443'])
    expect(await line.ask(request(), signal)).toBe('once')
    expect(ask).not.toHaveBeenCalled()
    await line.ask(request({ target: 'evil.example.com:443' }), signal)
    await line.ask(request({ kind: 'write_outside', target: '/etc/hosts' }), signal)
    expect(ask).toHaveBeenCalledTimes(2)
  })
  it('are answered by Auto only where a turn here is', () => {
    expect(lineAsker(asked('no', true).asker, 2, '○', () => []).auto).toBe(true)
    expect(lineAsker(asked().asker, 2, '○', () => []).auto).toBe(false)
  })
})

it("a yes after a refusal is read as the person's own for the line that asked", () => {
  const permitted = vi.fn((id: string) => id === '○ opus: r1')
  const line = lineAsker({ permitted } as unknown as Asker, 2, '○ opus', () => [])
  expect([line.permitted?.('r1'), line.permitted?.('r2')]).toEqual([true, false])
})

describe('a race', { timeout: 30_000 }, () => {
  let base: string
  let top: string
  beforeEach(() => {
    base = realpathSync(mkdtempSync('/var/tmp/stellarator-race-'))
    top = join(base, 'shop')
    mkdirSync(join(top, 'src'), { recursive: true })
    writeFileSync(join(top, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
    writeFileSync(join(top, 'src/a.txt'), '0')
    writeFileSync(
      join(top, 'a.test.js'),
      "require('node:test').test('a', () => require('node:assert').equal(require('node:fs').readFileSync('src/a.txt', 'utf8'), '1'))\n",
    )
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', top, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
    git('init', '-q')
    git('add', '.')
    git('commit', '-q', '-m', 'x')
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  const race = (sendFor: (model: string) => Send, over: Partial<RaceOptions> = {}) =>
    startRace({
      cwd: top,
      home: join(base, 'home'),
      shellDir: join(base, 'home/shell'),
      models: ['anthropic/claude-haiku-5-5', 'anthropic/claude-opus-5'],
      task: 'make it 1',
      checks: findChecks((name) =>
        name === 'package.json' ? readFileSync(join(top, name), 'utf8') : null,
      ),
      rest: { open: [{ check: 'node --test', name: 'a', file: 'a.test.js' }], ms: 1 },
      folderFiles: true,
      secrets: [],
      sendFor,
      contain: async () => null,
      hosts: () => [],
      asker: { ask: async () => 'no' } as unknown as Asker,
      now: Date.now,
      signal: new AbortController().signal,
      spent: async () => {},
      onStep: () => {},
      onChange: () => {},
      ...over,
    })
  const edit = (from: string, to: string) =>
    call('edit', { path: 'src/a.txt', old_string: from, new_string: to })

  it('gives each line an equal share of what is left, and stops one that has spent its own', async () => {
    // A call costs $0.001, so a share of $0.0015 is two calls, and the turn's last word after them as with
    // --budget: the line ends there, though it asks for more.
    const lines = [0, 1].map(() =>
      scripted(
        Array.from({ length: 9 }, (_, i) => [
          edit(String(i), String(i + 1) === '1' ? '5' : String(i + 1)),
        ]),
      ),
    )
    const calls: string[] = []
    const r = await race(
      (model) => (lines[model.includes('opus') ? 1 : 0] as (typeof lines)[number]).send,
      {
        budgetUsd: 0.003,
        spent: async (model) => void calls.push(model),
      },
    )
    await r.ended
    expect(r.get().lines.map((l) => [l.is, l.why])).toEqual([
      ['done', 'its budget is spent'],
      ['done', 'its budget is spent'],
    ])
    for (const { bodies } of lines) expect(bodies.length).toBeLessThanOrEqual(3)
    expect(calls).toHaveLength(lines.reduce((n, l) => n + l.bodies.length, 0))
    for (const n of [1, 2]) await r.remove(n)
  })

  it('takes what is said to a line, stops them all at once, and removes only its own worktrees', async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const slow = scripted([{ output: [edit('0', '1')], hold: held }, [reply('Done.')]])
    const stuck = scripted([{ output: [reply('…')], hold: new Promise(() => {}) }])
    const r = await race((model) => (model.includes('opus') ? stuck.send : slow.send))
    expect(r.tell(1, 'Leave the test alone.')).toBe(true)
    release()
    await vi.waitFor(() => expect(r.get().lines[0]?.is).toBe('on axis'), 15_000)
    expect(JSON.stringify(slow.bodies.at(-1))).toContain('Leave the test alone.')
    expect(r.tell(1, 'more')).toBe(false)
    await r.stop()
    expect(r.get().lines[1]?.is).toBe('stopped')
    // The project is as it was; the work is in the worktree alone, until it is kept or dropped.
    expect(readFileSync(join(top, 'src/a.txt'), 'utf8')).toBe('0')
    expect(await r.changes(1)).toEqual(['src/a.txt'])
    expect(await r.changes(2)).toEqual([])
    const other = join(base, 'shop.race-9')
    mkdirSync(other)
    for (const n of [1, 2]) await r.remove(n)
    expect([1, 2].map((n) => existsSync(r.tree(n).dir))).toEqual([false, false])
    expect(existsSync(other)).toBe(true)
  })

  it('tells each step, and that a command ran with no wall around it', async () => {
    const one = scripted([[edit('0', '1'), call('bash', { command: 'true' })], [reply('Done.')]])
    const told: unknown[] = []
    const r = await race(() => one.send, {
      models: ['anthropic/claude-haiku-5-5'],
      onStep: (n, crossings, step) => void told.push([n, crossings.map((c) => c.to), step]),
    })
    await r.ended
    expect(told).toEqual([
      [1, [], 'src/a.txt'],
      [1, ['outside the sandbox'], 'true'],
    ])
    await r.remove(1)
  })

  it('ends the server a line left running as the line goes', async () => {
    const serve = 'sleep 300 >/dev/null 2>&1 & echo $! > pid.txt'
    const one = scripted([[edit('0', '1'), call('bash', { command: serve })], [reply('It runs.')]])
    const r = await race(() => one.send, { models: ['anthropic/claude-haiku-5-5'] })
    await r.ended
    const pid = Number(readFileSync(join(r.tree(1).dir, 'pid.txt'), 'utf8'))
    const state = () => {
      try {
        return /\) (\S)/.exec(readFileSync(`/proc/${pid}/stat`, 'utf8'))?.[1]
      } catch {
        return 'gone'
      }
    }
    if (process.platform === 'linux') expect(state()).toBe('S')
    await r.remove(1)
    // Gone, or a dead entry where nothing reaps it.
    expect(['gone', 'Z']).toContain(state())
  })

  it('stopped while its worktrees are made, begins nothing and leaves none', async () => {
    const stop = new AbortController()
    const begun = race(() => scripted([]).send, { signal: stop.signal })
    stop.abort(new Error('stopped'))
    await expect(begun).rejects.toThrow('stopped')
    expect(existsSync(join(base, 'shop.race-1'))).toBe(false)
  })

  it('a line whose model cannot be reached fails alone', async () => {
    const good = scripted([[edit('0', '1')], [reply('Done.')]])
    const r = await race((model) => {
      if (model.includes('opus')) throw new Error('no key for it')
      return good.send
    })
    await r.ended
    expect(r.get().lines.map((l) => l.is)).toEqual(['on axis', 'failed'])
    expect(r.get().lines[1]?.why).toBe('no key for it')
    for (const n of [1, 2]) await r.remove(n)
  })
})

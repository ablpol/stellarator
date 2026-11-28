import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { Send } from '../src/providers/shared.js'
import { runTurn } from '../src/run.js'
import { type Asker, type AskRequest, headlessAsker } from '../src/safety/ask.js'
import { openContainment } from '../src/safety/containment.js'
import { openSession } from '../src/session/session.js'
import { WRITE_REFUSED } from './platform.js'

/**
 * The hands-off guard end to end: a whole turn (the real session, sandbox and tools) with a scripted model that
 * does what agents do to uncommitted work. No network and no key.
 */
type Json = Record<string, unknown>
const required = process.env.STELLARATOR_REQUIRE_SANDBOX === '1'
const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
const root = realpathSync(mkdtempSync(join(base, 'stellarator-hands-')))
chmodSync(root, 0o755)
const home = join(root, 'home')
const stHome = join(home, '.stellarator')
mkdirSync(stHome, { recursive: true })
const savedHome = process.env.HOME
process.env.HOME = home
afterAll(() => {
  process.env.HOME = savedHome
  rmSync(root, { recursive: true, force: true })
})

const COMMITTED = 'def a(value):\n    return value\n'
const MINE = Array.from(
  { length: 15 },
  (_, i) => `\ndef mine_${i}(value):\n    return ${i}\n`,
).join('')

/** A git project whose src/a.py holds 45 uncommitted lines of the person's. */
function projectAt(name: string) {
  const project = join(root, name)
  mkdirSync(join(project, 'src'), { recursive: true })
  writeFileSync(join(project, 'src', 'a.py'), COMMITTED)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' })
  git('init', '-q')
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'first')
  writeFileSync(join(project, 'src', 'a.py'), COMMITTED + MINE)
  return project
}

let ids = 0
const call = (name: string, args: Json): Json => ({
  type: 'function_call',
  id: `fc_${++ids}`,
  call_id: `call-${ids}`,
  name,
  arguments: JSON.stringify(args),
  status: 'completed',
})

/** Runs one turn in which the model makes `calls` in order; returns each call's result and the first request. */
async function turn(
  project: string,
  /** A function is called when the model makes that call: what the person does meanwhile. A list is one step's calls. */
  calls: (Json | Json[] | (() => Json))[],
  allowed: AskRequest['kind'][] | Asker = [],
  open?: Awaited<ReturnType<typeof openSession>>,
) {
  const bodies: Json[] = []
  const send: Send = async (request) => {
    bodies.push((await request.json()) as Json)
    const next = calls[bodies.length - 1]
    const output = [
      (typeof next === 'function' ? next() : next) ?? {
        type: 'message',
        id: `msg_${++ids}`,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Done.', annotations: [] }],
      },
    ].flat()
    const response = {
      id: `gen-${bodies.length}`,
      status: 'completed',
      output,
      usage: { input_tokens: 1, output_tokens: 1, cost: 0 },
    }
    return new Response(
      `data: ${JSON.stringify({ type: 'response.completed', response })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    )
  }
  const session = open ?? (await openSession({ home: stHome, cwd: project }))
  if (open) await session.beginTurn('Change a() to return value + 1.')
  const containment = await openContainment({ cwd: project, home: stHome, sessionDir: session.dir })
  try {
    const result = await runTurn({
      prompt: 'Change a() to return value + 1.',
      model: 'test-model',
      send,
      session,
      home: stHome,
      cwd: project,
      signal: new AbortController().signal,
      asker: Array.isArray(allowed) ? headlessAsker(new Set(allowed)) : allowed,
      containment,
    })
    expect(result).toMatchObject({ status: 'done', reason: 'reply' })
  } finally {
    await containment.close()
  }
  const outputs = ((bodies.at(-1)?.input ?? []) as Json[])
    .filter((item) => item.type === 'function_call_output')
    .map((item) => JSON.parse(String(item.output)) as unknown)
  /** The copies the session kept (what a rewind restores from): each one's bytes. */
  const files = join(session.dir, 'files')
  const copies = readdirSync(files)
    .filter((name) => /^\d+$/.test(name))
    .map((name) => readFileSync(join(files, name), 'utf8'))
  const events = readFileSync(join(session.dir, 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Json)
  return {
    outputs,
    events,
    tools: JSON.stringify(bodies[0]?.tools),
    copies,
    sandboxed: 'platform' in containment.sandbox,
  }
}

// A folder of its own: root holds the home folder, where the sandbox never runs.
mkdirSync(join(root, 'probe'))
const probe = await openContainment({
  cwd: join(root, 'probe'),
  home: stHome,
  sessionDir: join(stHome, 'sessions', 'probe'),
})
const available = 'platform' in probe.sandbox
await probe.close()

describe.skipIf(!available && !required)(
  'a turn in a project with the person’s uncommitted work',
  () => {
    it('a command cannot restore the file from HEAD; the model is told, and edit changes it over the person’s work', async () => {
      const project = projectAt('one')
      const file = join(project, 'src', 'a.py')
      const { outputs, tools, copies, sandboxed } = await turn(project, [
        call('bash', { command: 'git show HEAD:src/a.py > src/a.py' }),
        call('read', { path: 'src/a.py' }),
        call('edit', {
          path: 'src/a.py',
          old_string: 'return value\n',
          new_string: 'return value + 1\n',
        }),
        // The edit lay over the person's work: the file is still theirs.
        call('bash', { command: "printf 'def a(value):\\n    return 0\\n' > src/a.py" }),
        // Headless, nobody can say yes.
        call('bash', { command: 'true > src/a.py', person_files: ['src/a.py'] }),
      ])
      expect(sandboxed).toBe(true)
      expect(tools).toContain("Files that hold the person's uncommitted work are read-only")
      expect(tools).toContain('person_files')
      expect(outputs[0]).toMatch(/^exit code: 1\n/)
      expect(outputs[0]).toContain(
        "[These files hold the person's uncommitted work and sandboxed commands cannot change, move or delete them: src/a.py. Change one with edit, or run the command again with person_files naming the ones it must change, and the person is asked.]",
      )
      expect(outputs[3]).toContain(WRITE_REFUSED)
      expect(outputs[4]).toEqual({
        error:
          'The person did not allow this command to change those files. Leave them as they are, change one with edit, or ask the person.',
      })
      expect(readFileSync(file, 'utf8')).toBe(`def a(value):\n    return value + 1\n${MINE}`)
      // The session's copy from before the agent's edit holds the person's bytes.
      expect(copies).toEqual([COMMITTED + MINE])
    })

    it('with --allow person_files the named file is changed in the sandbox, and a copy of it is kept first', async () => {
      const project = projectAt('two')
      const { outputs, copies, events } = await turn(
        project,
        [
          call('bash', {
            command: 'git show HEAD:src/a.py > src/a.py',
            person_files: ['src/a.py'],
          }),
        ],
        ['person_files'],
      )
      // The session's events say so too, not only the model's result.
      expect(events.filter((e) => e.type === 'person_files')).toEqual([
        {
          type: 'person_files',
          how: 'sandbox',
          job: 1,
          files: [{ path: 'src/a.py', gone: 45, removed: false }],
          at: expect.any(Number),
        },
      ])
      expect(outputs[0]).toMatch(/^exit code: 0\n/)
      expect(outputs[0]).toContain(
        "[src/a.py: 45 of the person's lines are gone; a copy was kept first]",
      )
      expect(readFileSync(join(project, 'src', 'a.py'), 'utf8')).toBe(COMMITTED)
      expect(copies).toEqual([COMMITTED + MINE])
    })

    it("the person's lines added after the agent's edit come back when /rewind undoes the person_files command that took them", async () => {
      const project = projectAt('three')
      const file = join(project, 'src', 'a.py')
      // The agent's turn 1 starts from the committed file.
      writeFileSync(file, COMMITTED)
      const session = await openSession({ home: stHome, cwd: project })
      await turn(
        project,
        [
          call('edit', {
            path: 'src/a.py',
            old_string: 'return value\n',
            new_string: 'return value + 1\n',
          }),
        ],
        [],
        session,
      )
      const edited = 'def a(value):\n    return value + 1\n'
      expect(readFileSync(file, 'utf8')).toBe(edited)
      // Between the turns the person adds their lines.
      writeFileSync(file, edited + MINE)
      const { outputs } = await turn(
        project,
        [
          call('bash', {
            command: 'git show HEAD:src/a.py > src/a.py',
            person_files: ['src/a.py'],
          }),
        ],
        ['person_files'],
        session,
      )
      // The agent's own edited line is uncommitted too, so git counts it among the 46.
      expect(outputs.at(-1)).toContain("46 of the person's lines are gone")
      expect(readFileSync(file, 'utf8')).toBe(COMMITTED)
      const undone = await session.rewind(2)
      expect(undone.changed).toEqual([])
      expect(undone.restored).toEqual(['src/a.py'])
      expect(readFileSync(file, 'utf8')).toBe(edited + MINE)
      await session.close()
    })

    it("the person's lines added during the turn, after the agent's edit, come back when /rewind undoes the person_files command that took them", async () => {
      const project = projectAt('four')
      const file = join(project, 'src', 'a.py')
      writeFileSync(file, COMMITTED)
      const edited = 'def a(value):\n    return value + 1\n'
      const session = await openSession({ home: stHome, cwd: project })
      await turn(
        project,
        [
          call('edit', {
            path: 'src/a.py',
            old_string: 'return value\n',
            new_string: 'return value + 1\n',
          }),
          () => {
            // While the turn goes on, the person adds their lines to the file the agent edited.
            writeFileSync(file, edited + MINE)
            return call('bash', {
              command: 'git show HEAD:src/a.py > src/a.py',
              person_files: ['src/a.py'],
            })
          },
        ],
        ['person_files'],
        session,
      )
      expect(readFileSync(file, 'utf8')).toBe(COMMITTED)
      const undone = await session.rewind(1)
      // Put back as the person left it: before the turn it held none of their lines.
      expect(undone).toMatchObject({ restored: ['src/a.py'], yours: ['src/a.py'], changed: [] })
      expect(readFileSync(file, 'utf8')).toBe(edited + MINE)
      await session.close()
    })

    it("the person's edit made while another command's card waits, after the agent's edit in the same step, comes back when /rewind undoes the person_files command that took it", async () => {
      const project = projectAt('six')
      const file = join(project, 'src', 'a.py')
      writeFileSync(file, COMMITTED)
      writeFileSync(join(project, 'src', 'b.py'), MINE)
      const edited = 'def a(value):\n    return value + 1\n'
      const session = await openSession({ home: stHome, cwd: project })
      let cards = 0
      const asker: Asker = {
        async ask(request) {
          // While the first card waits, the person adds their lines to the file the agent just edited.
          if (++cards === 1) writeFileSync(file, edited + MINE)
          return request.kind === 'person_files' ? 'once' : 'no'
        },
      }
      await turn(
        project,
        [
          [
            call('edit', {
              path: 'src/a.py',
              old_string: 'return value\n',
              new_string: 'return value + 1\n',
            }),
            call('bash', { command: 'true > src/b.py', person_files: ['src/b.py'] }),
            call('bash', {
              command: 'git show HEAD:src/a.py > src/a.py',
              person_files: ['src/a.py'],
            }),
          ],
        ],
        asker,
        session,
      )
      expect(cards).toBe(2)
      expect(readFileSync(file, 'utf8')).toBe(COMMITTED)
      const undone = await session.rewind(1)
      expect(undone).toMatchObject({ restored: ['src/a.py', 'src/b.py'], changed: [] })
      expect(readFileSync(file, 'utf8')).toBe(edited + MINE)
      await session.close()
    })

    it("the guard's record of the agent's writes and the rewind ledger are separate files; a rewind changes only its own", async () => {
      const project = projectAt('five')
      const file = join(project, 'src', 'a.py')
      writeFileSync(file, COMMITTED)
      const session = await openSession({ home: stHome, cwd: project })
      await turn(
        project,
        [
          call('edit', {
            path: 'src/a.py',
            old_string: 'return value\n',
            new_string: 'return value + 1\n',
          }),
        ],
        [],
        session,
      )
      const guardRecord = join(session.dir, 'shell', 'wrote.jsonl')
      const ledger = join(session.dir, 'files', 'written.jsonl')
      const rows = (path: string) =>
        readFileSync(path, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Json)
      const guardRows = rows(guardRecord)
      expect(guardRows).toEqual([
        { path: file, from: expect.any(String), hash: expect.any(String) },
      ])
      expect(rows(ledger)).toEqual([expect.objectContaining({ turn: 1, path: file })])
      await session.rewind(1)
      expect(readFileSync(file, 'utf8')).toBe(COMMITTED)
      expect(rows(ledger)).toEqual([])
      expect(rows(guardRecord)).toEqual(guardRows)
      await session.close()
    })
  },
)

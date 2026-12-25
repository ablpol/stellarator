import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { openContainment } from '../../src/safety/containment.js'
import type { OpenCheck } from '../../src/section/checks.js'
import { type Lap, sectorsOf } from '../../src/section/laps.js'
import { openWorktrees } from '../../src/section/worktrees.js'
import { openSession, projectDir } from '../../src/session/session.js'
import { NO_CHECKS, named, type SectionState, tooSmall } from '../../src/tui/section.js'
import type { State, Store } from '../../src/tui/store.js'
import {
  decide,
  type KeyContext,
  type KeyPress,
  type SectionKeys,
} from '../../src/tui/view/keys.js'
import { sectionDrawing, sectionScreen, sectionSize } from '../../src/tui/view/SectionView.js'
import { lineWidth } from '../../src/tui/view/Spans.js'
import { sectionLines } from '../../src/tui/view/section.js'
import {
  call,
  gate,
  home,
  type Json,
  makeStore,
  reply,
  run,
  scripted,
  waitFor,
  withTempFolders,
  work,
} from './helpers.js'

withTempFolders()

/** Whether bubblewrap runs here: with none, no line of a race is held, and none asks. */
const bwrap = await (async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stellarator-probe-'))
  const probe = await openContainment({ cwd: dir, home: dir, sessionDir: dir })
  await probe.close()
  rmSync(dir, { recursive: true, force: true })
  return 'platform' in probe.sandbox
})()

const put = (path: string, text: string) => {
  mkdirSync(dirname(join(work, path)), { recursive: true })
  writeFileSync(join(work, path), text)
}
const read = (path: string) => readFileSync(join(work, path), 'utf8')
/** A project whose one check holds open every file under src that does not say 1. */
function project(
  files: Record<string, string> = { 'src/a.txt': '0', 'src/b.txt': '0', 'lib/c.txt': '1' },
) {
  put('package.json', JSON.stringify({ scripts: { test: 'node --test' } }))
  put(
    'check.test.js',
    `const { test } = require('node:test'); const fs = require('node:fs'); const assert = require('node:assert')
for (const dir of ['src', 'lib']) for (const f of fs.readdirSync(dir)) test(dir + '/' + f, () => assert.equal(fs.readFileSync(dir + '/' + f, 'utf8'), '1'))\n`,
  )
  for (const [path, text] of Object.entries(files)) put(path, text)
}
const edit = (path: string, from: string, to: string): Json =>
  call('edit', { path, old_string: from, new_string: to })
const check = () => call('bash', { command: 'npm test' })
const notices = (s: State) => s.items.flatMap((i) => (i.kind === 'notice' ? [i.text] : []))
const measured = async (store: Store) => {
  store.section({ type: 'toggle' })
  await waitFor(store, (s) => s.section?.rest && !s.busy)
}
const names = (open: OpenCheck[] | undefined) => (open ?? []).map((c) => c.name).sort()

describe('the Section', { timeout: 30_000 }, () => {
  test('is offered only where checks are found', async () => {
    const { store } = await makeStore(scripted([]).send)
    expect(store.get().checks).toEqual([])
    store.section({ type: 'toggle' })
    expect(store.get().section).toBeNull()
    expect(notices(store.get())).toEqual([NO_CHECKS])
  })

  test('stopped, the first checks say so, and run again as the Section is opened again', async () => {
    project()
    put(
      'check.test.js',
      `const fs = require('node:fs')
if (!fs.existsSync('go')) setInterval(() => {}, 1000)
else require('node:test').test('goes', () => {})\n`,
    )
    const { store } = await makeStore(scripted([]).send)
    store.section({ type: 'toggle' })
    await waitFor(store, (s) => s.section?.checking)
    // Opened again while they run, they are not run twice.
    store.section({ type: 'toggle' })
    store.section({ type: 'toggle' })
    store.interrupt()
    await waitFor(store, (s) => !s.busy)
    expect(store.get().section?.rest).toBeNull()
    expect(notices(store.get())).toEqual([])
    put('go', '')
    store.section({ type: 'toggle' })
    store.section({ type: 'toggle' })
    await waitFor(store, (s) => s.section?.rest && !s.busy)
    expect(store.get().section?.open).toEqual([])
  })

  test('measures what is open before anything is said, then counts a lap an edit and a check', async () => {
    project()
    const { store, session } = await makeStore(
      scripted([[edit('src/a.txt', '0', '1')], [check()], [reply('One is right.')]]).send,
    )
    await measured(store)
    expect(names(store.get().section?.rest?.open)).toEqual(['src/a.txt', 'src/b.txt'])
    await run(store, 'make them 1')
    const s = store.get().section as SectionState
    expect(s.laps).toHaveLength(1)
    expect(s.laps[0]).toMatchObject({
      n: 1,
      was: 2,
      files: [{ path: 'src/a.txt', added: 1, removed: 1 }],
    })
    expect(names(s.open)).toEqual(['src/b.txt'])
    // One turn of the person's, whatever the laps marked.
    expect(store.get().turns.map((t) => t.prompt)).toEqual(['make them 1'])
    expect((await session.turns()).map((t) => t.prompt)).toEqual(['make them 1'])
  })

  test('a turn that ends with files changed and no check run is measured by the checks themselves', async () => {
    project()
    const { store } = await makeStore(
      scripted([[edit('src/a.txt', '0', '1'), edit('src/b.txt', '0', '1')], [reply('Both.')]]).send,
    )
    await measured(store)
    await run(store, 'make them 1')
    expect(store.get().section?.laps).toHaveLength(1)
    expect(store.get().section?.open).toEqual([])
  })

  test('enter at rest asks for every open check, or for the sector aimed at', async () => {
    project()
    const { send, bodies } = scripted([[reply('ok')], [reply('ok')]])
    const { store } = await makeStore(send)
    await measured(store)
    store.section({ type: 'closeAll' })
    await waitFor(store, (s) => s.turns.length === 1 && !s.busy)
    const asked = JSON.stringify(bodies[0]?.input)
    expect(asked).toContain('src/a.txt')
    expect(asked).toContain('src/b.txt')
    store.section({ type: 'aim' })
    const aim = store.get().section?.aim
    expect(aim).not.toBeNull()
    // Only what holds a check open is aimed at: both fail in the test file at the top.
    expect(store.get().section?.sectors[aim as number]?.name).toBe('config')
  })

  test('r goes back to a lap: the files as it left them, the laps after it gone, /rewind undoes it', async () => {
    project()
    const { store } = await makeStore(
      scripted([
        [edit('src/a.txt', '0', '1')],
        [check()],
        [edit('src/b.txt', '0', '1')],
        [check()],
        [reply('Done.')],
      ]).send,
    )
    await measured(store)
    await run(store, 'make them 1')
    expect(store.get().status.files).toBe(2)
    store.section({ type: 'walk', by: -1 })
    store.section({ type: 'walk', by: -1 })
    expect(store.get().section?.at).toBe(1)
    store.section({ type: 'rewind' })
    await waitFor(store, (s) => s.section?.laps.length === 1)
    await waitFor(store, (s) => s.status.files === 1)
    expect([read('src/a.txt'), read('src/b.txt')]).toEqual(['1', '0'])
    expect(notices(store.get()).at(-1)).toMatch(/^Rewound to lap 1\./)
    expect(names(store.get().section?.open)).toEqual(['src/b.txt'])
    // A place is not a turn: the turn it lies in is still there, with what is left of it.
    expect(store.get().turns).toHaveLength(1)
  })

  test('the laps are there again when the session is', async () => {
    project()
    const first = await makeStore(
      scripted([[edit('src/a.txt', '0', '1')], [check()], [reply('One.')]]).send,
    )
    await measured(first.store)
    await run(first.store, 'make them 1')
    await first.store.quit(true)
    const session = await openSession({ home, cwd: work, resume: 'last' })
    const { store } = await makeStore(scripted([]).send, { session })
    store.section({ type: 'toggle' })
    await waitFor(store, (s) => s.section?.laps.length === 1)
    expect(names(store.get().section?.open)).toEqual(['src/b.txt'])
  })

  /** A run that changes the same file until it is held. */
  const round = (n: number) =>
    Array.from({ length: n }, (_, i) => [
      [edit('src/a.txt', String(i ? i + 1 : 0), String(i + 2))],
      [check()],
    ]).flat()

  test('a run that only goes round holds itself and asks; x undoes it and asks the person one question', async () => {
    project()
    const { send, bodies } = scripted([...round(8), [reply('never')]])
    const { store } = await makeStore(send)
    await measured(store)
    store.submit('make them 1')
    const card = await waitFor(store, (s) => s.card)
    expect(card).toMatchObject({ kind: 'confirm', choices: ['x', 'k', 'm', 'l'] })
    const held = store.get().section as SectionState
    expect(held.island).not.toBeNull()
    const asked = bodies.length
    // Yes and no are not its keys, so nothing is answered by mistake.
    expect(store.answer('once')).toBe(false)
    expect(store.choose('z')).toBe(false)
    expect(store.choose('x')).toBe(true)
    await waitFor(store, (s) => !s.busy && s.section?.laps.length === 0)
    expect(read('src/a.txt')).toBe('0')
    expect(bodies.length).toBe(asked)
    await waitFor(store, (s) => /src\/a\.txt was changed \d+ times/.test(notices(s).at(-1) ?? ''))
  })

  test('esc on that card stops the run though a message already waits', async () => {
    project()
    const { store } = await makeStore(scripted([...round(12), [reply('never')]]).send)
    await measured(store)
    store.submit('make them 1')
    await waitFor(store, (s) => s.card)
    // From another device, as the card stands open: a steer, first in the queue.
    store.submitRemote('phone', 'use tabs')
    expect(store.get().queue[0]?.steer).toBe(true)
    store.answer('no')
    await waitFor(store, (s) => !s.busy)
    expect(notices(store.get()).join('\n')).toContain('use tabs')
  })

  test('l lets it go round two laps more; esc stops it with its work kept', async () => {
    project()
    const { store } = await makeStore(scripted([...round(12), [reply('never')]]).send)
    await measured(store)
    store.submit('make them 1')
    await waitFor(store, (s) => s.card)
    const at = store.get().section?.laps.length as number
    store.choose('l')
    await waitFor(store, (s) => s.card && s.section?.laps.length === at + 2)
    store.interrupt()
    await waitFor(store, (s) => !s.busy)
    expect(store.get().card).toBeNull()
    expect(store.get().section?.laps).toHaveLength(at + 2)
    expect(read('src/a.txt')).not.toBe('0')
  })

  test('k sends the run elsewhere with what was tried', async () => {
    project({ 'src/a.txt': '0', 'lib/c.txt': '0' })
    const { send, bodies } = scripted([...round(8)])
    const { store } = await makeStore(send)
    await measured(store)
    store.submit('make them 1')
    await waitFor(store, (s) => s.card)
    store.choose('k')
    await waitFor(store, (s) => !s.card && !s.section?.island)
    const n = bodies.length
    await waitFor(store, () => bodies.length > n || !store.get().busy)
    expect(JSON.stringify(bodies.at(-1)?.input)).toContain('lib')
    store.interrupt()
    await waitFor(store, (s) => !s.busy)
  })
})

describe('/race', { timeout: 120_000 }, () => {
  /**
   * A race runs a dozen git and npm processes one after the other: with 28 busy processes on 4 cores its end came
   * after 8.5 and 9.3 s, in the same order as ever, so the usual 8 s are too few.
   */
  const settled: typeof waitFor = (store, check) => waitFor(store, check, 50_000)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      encoding: 'utf8',
    })
  const repo = () => {
    project()
    git('init', '-q', '-b', 'main')
    git('add', '.')
    git('commit', '-q', '-m', 'x')
    put('mine.txt', 'not committed\n')
  }
  const worktrees = () => git('worktree', 'list').trim().split('\n').length
  const beside = () =>
    readdirSync(dirname(work)).filter((n) => n.startsWith(`${work.split('/').at(-1)}.race`))

  /** Two models: the first makes both right, the second only one. */
  async function raced() {
    repo()
    const one = scripted([
      [edit('src/a.txt', '0', '1'), edit('src/b.txt', '0', '1')],
      [check()],
      [reply('Both are right.')],
    ])
    const two = scripted([
      [edit('src/a.txt', '0', '1')],
      [check()],
      [reply('That is all.')],
      [reply('It is.')],
    ])
    const { store, session } = await makeStore(scripted([]).send, {
      sendFor: (model: string) => (model.includes('opus') ? two.send : one.send),
    })
    await measured(store)
    store.submit('/race 2 make them 1')
    for (const pick of [/haiku-5-5$/, /opus/]) {
      const row = await settled(store, (s) => s.picker?.rows.find((r) => pick.test(r.id)))
      store.pick(row.id)
      await settled(
        store,
        (s) => !s.picker?.rows.some((r) => r.id === row.id) || s.picker.title.includes('line 2'),
      )
    }
    await settled(store, (s) => s.race?.lines.every((l) => l.is !== 'running') && s.race)
    return { store, session, one, two }
  }

  test('each line works in a worktree of its own; keep brings one in, asks before it drops the other, /rewind undoes', async () => {
    const { store } = await raced()
    const lines = store.get().race?.lines ?? []
    expect(lines.map((l) => l.is)).toEqual(['on axis', 'done'])
    expect(lines.map((l) => l.open.length)).toEqual([0, 1])
    // Nothing of the race is here yet, and what is not committed was never touched.
    expect([read('src/a.txt'), read('mine.txt')]).toEqual(['0', 'not committed\n'])
    expect(worktrees()).toBe(3)
    store.section({ type: 'diff' })
    await settled(store, (s) => s.race?.diff)
    expect(store.get().race?.diff?.lines.join('\n')).toContain('src/b.txt')
    store.section({ type: 'back' })
    store.section({ type: 'keep' })
    const card = await settled(store, (s) => s.card)
    expect(card.details?.join(' ')).toMatch(/1 file changed.*cannot be undone/s)
    expect(worktrees()).toBe(2)
    store.answer('once')
    await settled(store, (s) => !s.race && !s.busy && s.section?.laps.length)
    expect(store.get().section?.laps[0]).toMatchObject({ was: 2, open: [], turn: 1 })
    expect([read('src/a.txt'), read('src/b.txt'), read('mine.txt')]).toEqual([
      '1',
      '1',
      'not committed\n',
    ])
    expect(worktrees()).toBe(1)
    expect(beside()).toEqual([])
    // What both spent counts here, beside the turns.
    expect(store.get().status.costUsd).toBeGreaterThan(0.005)
    expect(store.get().status.files).toBe(2)
    await settled(store, (s) => s.section?.open.length === 0)
    store.submit('/rewind')
    await settled(store, (s) => s.picker?.rows.some((r) => r.id === '1'))
    store.pick('1')
    await settled(store, (s) => s.turns.length === 0)
    expect([read('src/a.txt'), read('src/b.txt')]).toEqual(['0', '0'])
    // The race's work was no message of the person's: none is given back.
    expect(store.get().draft).toBeFalsy()
    // What stands open is said of the files as they are again.
    expect(store.get().section?.open).toHaveLength(2)
  })

  test('what is kept is counted as git brings it in, work no lap had counted yet too', async () => {
    const { store } = await raced()
    writeFileSync(join(store.get().race?.lines[0]?.dir as string, 'src/late.txt'), 'late\n')
    store.section({ type: 'keep' })
    await settled(store, (s) => s.card)
    store.answer('once')
    await settled(store, (s) => !s.race && !s.busy && s.section?.laps.length)
    expect(read('src/late.txt')).toBe('late\n')
    expect(store.get().section?.laps[0]?.files).toContainEqual({
      path: 'src/late.txt',
      added: 1,
      removed: 0,
    })
    expect(store.get().status.files).toBe(3)
    // Its own steps: two edits and a check.
    expect(store.get().turns[0]?.done).toMatchObject({ steps: 3, added: 3, removed: 2 })
  })

  test('a worktree that cannot be deleted is named, and the work kept is still kept', async () => {
    const { store } = await raced()
    const dir = store.get().race?.lines[0]?.dir as string
    git('worktree', 'lock', dir)
    store.section({ type: 'keep' })
    await settled(store, (s) => s.card)
    store.answer('once')
    await settled(store, (s) => !s.race && !s.busy && s.section?.laps.length)
    expect(read('src/b.txt')).toBe('1')
    expect(notices(store.get()).join('\n')).toContain(`Could not delete ${dir}.`)
    git('worktree', 'unlock', dir)
    git('worktree', 'remove', '--force', dir)
  })

  test('a second race is not begun while the first one makes its worktrees', async () => {
    repo()
    const { store } = await makeStore(scripted([]).send)
    await measured(store)
    await begin(store)
    store.submit('/race 2 y')
    await settled(store, (s) => notices(s).includes('A race is about to begin.'))
    await settled(store, (s) => s.race)
    await store.quit()
    for (const dir of beside()) git('worktree', 'remove', '--force', join(dirname(work), dir))
    expect(worktrees()).toBe(1)
  })

  /** Begins `/race 2`; the two models it runs. */
  const begin = async (store: Store) => {
    const models: string[] = []
    store.submit('/race 2 x')
    for (const n of [1, 2]) {
      const list = await settled(store, (s) => s.picker?.title.includes(`line ${n} `) && s.picker)
      const id = list.rows[n]?.id as string
      models.push(id)
      store.pick(id)
    }
    return models
  }
  const dropped = async (store: Store) => {
    await store.quit()
    for (const dir of beside()) git('worktree', 'remove', '--force', join(dirname(work), dir))
  }

  /** A race whose first line asks to write a file outside the sandbox, then takes what is said to it. */
  const asking = async (mode: 'ask' | 'auto') => {
    repo()
    const ran = join(mkdtempSync('/var/tmp/stellarator-outside-'), 'ran.txt')
    const out = call('bash', { command: `echo a >> ${ran}`, outside_sandbox: true })
    const told = gate()
    const one = scripted([
      [out],
      { output: [call('bash', { command: 'true' })], hold: told.promise },
      [out],
      [reply('Done.')],
    ])
    const main = scripted([])
    let first = ''
    const { store } = await makeStore(main.send, {
      mode,
      contain: (sessionDir, cwd = work) => openContainment({ cwd, home, sessionDir }),
      sendFor: (model: string) => {
        return model === first ? one.send : scripted([[reply('Done.')]]).send
      },
    })
    await waitFor(store, (s) => s.header.sandbox === 'on')
    await measured(store)
    first = (await begin(store))[0] as string
    return { store, one, main, told, ran }
  }
  test.skipIf(!bwrap)(
    "a no with words on a line's card is said to that line, and to no one else",
    async () => {
      const { store, one, main, told, ran } = await asking('ask')
      await settled(store, (s) => s.card)
      // The other line is the one chosen: the words still go to the one that asked.
      store.section({ type: 'pick', n: 2 })
      store.answer('no', 'use the api instead')
      expect(store.get().queue).toEqual([])
      told.open()
      await settled(store, (s) => s.card)
      store.answer('no')
      await settled(store, (s) => s.race?.lines.every((l) => l.is !== 'running'))
      expect(JSON.stringify(one.bodies[2])).toContain('use the api instead')
      expect([existsSync(ran), main.bodies]).toEqual([false, []])
      await dropped(store)
    },
  )

  test.skipIf(!bwrap)(
    '/allow in a race tells the line that was refused, which then may',
    async () => {
      const { store, one, main, told, ran } = await asking('auto')
      await settled(store, (s) => s.items.some((i) => i.kind === 'auto' && !i.ok))
      store.section({ type: 'pick', n: 2 })
      store.command('/allow')
      await settled(store, (s) => s.card)
      store.answer('once')
      await settled(store, (s) => notices(s).some((n) => n.startsWith('Told ●')))
      told.open()
      await settled(store, (s) => s.race?.lines.every((l) => l.is !== 'running'))
      expect(JSON.stringify(one.bodies[2])).toContain('I allow this, this one time')
      expect(readFileSync(ran, 'utf8')).toBe('a\n')
      expect(main.bodies).toEqual([])
      // Nothing of a race that is over can be allowed any more.
      store.command('/allow')
      await settled(store, (s) => notices(s).at(-1)?.startsWith('Auto has refused nothing'))
      await dropped(store)
    },
  )

  test('what is typed while the worktrees are made begins no turn: it is back in the input', async () => {
    repo()
    const main = scripted([])
    const { store } = await makeStore(main.send, { sendFor: () => scripted([]).send })
    await measured(store)
    await begin(store)
    await settled(store, (s) => s.busy)
    store.submit('and the docs')
    await settled(store, (s) => s.race && !s.busy)
    expect(main.bodies).toEqual([])
    expect(store.get().draft).toBe('and the docs')
    await dropped(store)
  })

  test('declined, the other worktrees stay with their work', async () => {
    const { store } = await raced()
    store.section({ type: 'keep' })
    await settled(store, (s) => s.card)
    store.answer('no')
    await settled(store, (s) => !s.race && !s.busy)
    expect(beside()).toHaveLength(1)
    expect(readFileSync(join(dirname(work), beside()[0] as string, 'src/a.txt'), 'utf8')).toBe('1')
    git('worktree', 'remove', '--force', join(dirname(work), beside()[0] as string))
  })

  test('leaving with a race open keeps the worktrees that hold work, and says where', async () => {
    const { store } = await raced()
    await store.quit()
    expect(store.farewell().join('\n')).toMatch(/The race left 2 worktrees with changes/)
    expect(beside()).toHaveLength(2)
    // Nobody was asked, so the next start asks.
    const later = await makeStore(scripted([]).send)
    void later.store.askLeft()
    await settled(later.store, (s) => s.picker?.kind === 'left')
    later.store.pick(null)
    for (const dir of beside()) git('worktree', 'remove', '--force', join(dirname(work), dir))
    expect(existsSync(join(work, '.git'))).toBe(true)
  })

  /** Two worktrees as a killed program leaves them, one with work in it. */
  const killed = async () => {
    repo()
    const shellDir = join(projectDir(home, work), 'killed', 'shell')
    mkdirSync(shellDir, { recursive: true })
    const trees = await openWorktrees({ cwd: work, home, shellDir, count: 2 })
    const [one, two] = trees.map((t) => t.dir) as [string, string]
    writeFileSync(join(one, 'src/a.txt'), '1')
    return { one, two }
  }
  const next = async (o = {}) => {
    const { store } = await makeStore(scripted([]).send, o)
    const asked = store.askLeft()
    return { store, asked }
  }

  test('what a killed race left is named at the next start, and goes only after a yes', async () => {
    const { one, two } = await killed()
    const first = await next()
    const picker = await settled(first.store, (s) => s.picker)
    expect(picker.title).toBe('A race here left 2 worktrees. Remove them?')
    expect(picker.body).toEqual([`${one}   1 file changed`, `${two}   0 files changed`])
    // What enter takes first keeps them; esc answers nothing.
    expect(picker.rows.map((r) => r.id)).toEqual(['keep', 'remove'])
    first.store.pick(null)
    await first.asked
    expect(beside()).toHaveLength(2)
    const second = await next()
    await settled(second.store, (s) => s.picker)
    // Words typed as the list opened can choose Remove: what cannot be undone asks on a card first.
    second.store.pick('remove')
    const card = await settled(second.store, (s) => s.card)
    expect(card.details).toEqual([...(picker.body ?? []), 'That cannot be undone.'])
    second.store.answer('no')
    await second.asked
    expect(beside()).toHaveLength(2)
    const again = await next()
    await settled(again.store, (s) => s.picker)
    again.store.pick('remove')
    await settled(again.store, (s) => s.card)
    again.store.answer('once')
    await again.asked
    expect(notices(again.store.get()).at(-1)).toBe(`Removed ${one}, ${two}.`)
    expect(beside()).toEqual([])
    expect(worktrees()).toBe(1)
    const third = await next()
    await third.asked
    expect(third.store.get().picker).toBeNull()
  })

  test('kept, they are not asked about again; one with a branch of its own is not offered', async () => {
    const { one, two } = await killed()
    git('-C', two, 'checkout', '-q', '-b', 'mine')
    const first = await next()
    const picker = await settled(first.store, (s) => s.picker)
    expect(picker.title).toBe('A race here left 1 worktree. Remove it?')
    first.store.pick('keep')
    await first.asked
    expect(notices(first.store.get()).at(-1)).toContain(`Kept ${one}.`)
    const second = await next()
    await second.asked
    expect(second.store.get().picker).toBeNull()
    expect(beside()).toHaveLength(2)
    for (const dir of [one, two]) git('worktree', 'remove', '--force', dir)
  })

  test('with work begun already they are only named, and piped input is never asked', async () => {
    const { one, two } = await killed()
    const { send } = scripted([{ output: [reply('done')], hold: new Promise(() => {}) }])
    const { store } = await makeStore(send)
    store.submit('go')
    await waitFor(store, (s) => s.busy)
    await store.askLeft()
    expect(store.get().picker).toBeNull()
    expect(notices(store.get()).at(-1)).toContain(`A race here left 2 worktrees:\n${one}`)
    store.interrupt()
    const piped = await next({ piped: true })
    await piped.asked
    expect(piped.store.get().picker).toBeNull()
    for (const dir of [one, two]) git('worktree', 'remove', '--force', dir)
  })

  test('does not start on a spent budget, in plan mode, or with a number it cannot run', async () => {
    repo()
    const { store } = await makeStore(scripted([]).send, { budgetUsd: 0.000001 })
    await measured(store)
    store.submit('/race 7 x')
    await settled(store, (s) => notices(s).some((n) => n.startsWith('/race takes 2 or 3')))
    store.submit('/plan')
    await settled(store, (s) => s.status.plan)
    store.submit('/race 2 x')
    await settled(store, (s) => notices(s).some((n) => n.startsWith('Plan mode writes nothing')))
    expect(store.get().race).toBeNull()
    expect(worktrees()).toBe(1)
  })
})

// ---- what is drawn ----

const open = (n: number): OpenCheck[] =>
  Array.from({ length: n }, (_, i) => ({
    check: i % 3 ? 'node --test' : 'tsc',
    name: `rounds the total of case ${i} up to the cent`,
    file: `src/${['tax', 'cart', 'checkout'][i % 3]}/m${i}.js`,
    line: i + 1,
    message: `expected ${i}, got ${i + 1}`,
  }))
const lapOf = (n: number, was: number, left: number, dir: string): Lap => ({
  n,
  at: n * 60_000,
  end: n * 60_000 + 30_000,
  files: [{ path: `src/${dir}/m${n}.js`, added: 9, removed: 4 }],
  was,
  open: open(left),
  usd: 0.004,
  tokensIn: 4100,
  tokensOut: 900,
  steps: [
    {
      name: 'edit',
      summary: `src/${dir}/m${n}.js`,
      ms: 4,
      ok: true,
      result: '+9 −4',
      diff: {
        startLine: 3,
        lines: [
          { kind: 'del', text: 'a' },
          { kind: 'add', text: '全角'.repeat(60) },
        ],
      },
    },
    {
      name: 'bash',
      summary: 'npm test',
      ms: 6000,
      ok: false,
      result: 'exit 1',
      output: 'x\n'.repeat(9),
    },
  ],
  said: 'Tax was applied before the discount. Swapped the order; three tax tests pass.',
  point: n,
  turn: 1,
})
const files = ['tax', 'cart', 'checkout', 'api'].flatMap((d) =>
  Array.from({ length: 9 }, (_, i) => `src/${d}/m${i}.js`),
)
const laps = [lapOf(1, 23, 18, 'tax'), lapOf(2, 18, 12, 'cart'), lapOf(3, 12, 5, 'checkout')]

function stateOf(section: Partial<SectionState> = {}, patch: Partial<State> = {}): State {
  return {
    items: [],
    header: {
      version: '0.1.0',
      cwd: '/home/dev/code/shop',
      shell: '/tmp/shell',
      home: '/home/dev',
      sandbox: 'on',
      model: 'anthropic/claude-haiku-5-5',
      demo: false,
      session: 's',
    },
    busy: false,
    streaming: '',
    running: null,
    waiting: null,
    thinking: null,
    queue: [],
    card: null,
    cardSeq: 0,
    picker: null,
    status: {
      model: 'anthropic/claude-haiku-5-5',
      contextPct: 21,
      costUsd: 0.047,
      budgetUsd: null,
      balance: null,
      mode: 'ask',
      full: false,
      turnFull: null,
    },
    turns: [],
    gates: [],
    planAt: null,
    exited: false,
    race: null,
    checks: [
      { kind: 'test', name: 'node --test', command: 'npm test' },
      { kind: 'typecheck', name: 'tsc', command: 'npm run typecheck' },
    ],
    section: {
      shown: true,
      sectors: sectorsOf(files),
      at: null,
      unfolded: false,
      scroll: 0,
      aim: null,
      island: null,
      rest: { open: open(23), ms: 5200 },
      open: open(23),
      laps: [],
      now: null,
      checking: null,
      ...section,
    },
    ...patch,
  } as unknown as State
}
function frame(
  state: State,
  cols: number,
  rows: number,
  how = false,
  typed = '',
  branch = 'fix/totals',
): string[] {
  const input = { lines: [[{ text: typed }]], row: 0, col: 0 }
  const { draw } = sectionSize({ state, cols, rows, input, note: null })
  const { lines, row, col } = sectionScreen({
    state,
    cols,
    rows,
    branch,
    input,
    empty: !typed,
    note: null,
    listed: [],
    how,
    said: null,
    held: 41_000,
    now: 5 * 60_000,
    drawing: draw && sectionDrawing(state, draw),
  })
  expect(lines).toHaveLength(rows)
  for (const line of lines) expect(lineWidth(line)).toBeLessThanOrEqual(cols)
  expect(row).toBeLessThan(rows)
  expect(col).toBeLessThan(cols)
  return lines.map((line) => line.map((s) => s.text).join(''))
}

const going = {
  laps,
  open: open(5),
  now: {
    n: 4,
    at: 1,
    files: [{ path: 'src/api/m1.js', added: 1, removed: 0 }],
    step: 'edit src/api/m1.js',
  },
}
const island = { laps: laps.slice(1), period: 2 }
const card = {
  id: 'n',
  kind: 'network_host',
  title: 'Let a command of this session reach api.example.com:443',
  command: 'npm run sync',
  target: 'api.example.com:443',
  options: ['once', 'always', 'no'],
  sources: ['README.md'],
} as unknown as State['card']
const race = {
  startedAt: 0,
  task: 'x',
  rest: { open: open(23), ms: 1 },
  picked: 1,
  at: null,
  diff: null,
  waits: null,
  lines: [1, 2, 3].map((n) => ({
    n,
    mark: ['●', '○', '◇'][n - 1],
    model: ['anthropic/claude-haiku-5-5', 'anthropic/claude-haiku-4-5', 'anthropic/claude-opus-5'][
      n - 1
    ],
    dir: `/home/dev/code/shop.race-${n}`,
    is: ['on axis', 'running', 'island'][n - 1],
    island: n === 3 ? island : null,
    usd: 0.01 * n,
    rest: { open: open(23), ms: 1 },
    open: open(n === 1 ? 0 : 5),
    laps: n === 1 ? [...laps, lapOf(4, 5, 0, 'api')] : laps,
    now: n === 2 ? going.now : null,
    checking: null,
    ...(n !== 2 && { end: 90_000 }),
  })),
} as unknown as State['race']

const SCREENS: Record<string, [Partial<SectionState>, Partial<State>, string[]]> = {
  'at rest': [
    {},
    {},
    [
      'at rest',
      '23 checks open before you say anything',
      'SECTOR',
      'axis · 0 open',
      'enter close all 23',
    ],
  ],
  'at work before the first lap': [
    {},
    { busy: true, running: { name: 'bash', summary: 'ls src' } as State['running'] },
    ['reading', '23 checks open before the first lap', 'NOW', 'run ls src', 'esc stop'],
  ],
  closing: [
    going,
    { busy: true },
    [
      'closing',
      '18 of 23 checks closed in 3 laps',
      'STILL OPEN  5',
      'NOW',
      'lap 4 at src/api',
      'esc stop',
    ],
  ],
  'a lap chosen': [
    { ...going, at: 2 },
    { busy: true },
    ['LAP 2', 'of 4', '18 → 12 open', 'enter unfold lap 2', 'r rewind to here'],
  ],
  'a lap unfolded': [
    { laps, open: open(5), at: 2, unfolded: true },
    {},
    ['lap 2', 'receipt', '18 → 12 open', 'esc fold back'],
  ],
  island: [
    { laps, open: open(5), island },
    {
      busy: true,
      card: {
        id: 'i',
        kind: 'confirm',
        title: 'It goes round',
        options: ['once', 'no'],
        details: ['x', 'y', 'z'],
        sources: [],
        choices: ['x', 'k', 'm', 'l'],
      } as unknown as State['card'],
    },
    [
      'island · period 2',
      'ROUND AND ROUND',
      'cut the island',
      'undo each other',
      '■ island · held at lap 3',
    ],
  ],
  'port shut': [
    { laps, open: open(5) },
    { busy: true, card },
    [
      'PORT SHUT',
      'nothing sent · 0:41',
      'open once',
      'keep shut',
      'PORTS IN THIS WALL',
      'open  package registries',
      '■ port shut · api.example.com',
    ],
  ],
  race: [
    {},
    { race },
    ['RACE', 'on axis', 'haiku-5.5', 'WHAT THE RACE COST', '3 worktrees · ../shop.race-1 -2 -3'],
  ],
}

describe('the drawing', () => {
  for (const [name, [section, patch, words]] of Object.entries(SCREENS))
    test(`${name}: fills the window to its edges at every size, and says what it is`, () => {
      for (const [cols, rows] of [
        [100, 30],
        [119, 31],
        [132, 36],
        [140, 40],
        [220, 60],
      ] as const) {
        const text = frame(stateOf(section, patch), cols, rows).join('\n')
        if (rows >= 36) for (const word of words) expect(text).toContain(word)
      }
    })

  test('a port asked for by a running command names the command', () => {
    const running = { callId: 'c', name: 'bash', summary: 'curl -sS api.example.com', startedAt: 0 }
    const knock = { ...card, command: undefined } as State['card']
    const text = frame(stateOf({ laps }, { busy: true, card: knock, running }), 132, 36).join('\n')
    expect(text).toContain('$ curl -sS api.example.com')
  })

  test('the keys said are those that act: with words written, enter alone', () => {
    const keys = (patch: Partial<State>, typed = '') =>
      frame(stateOf({}, patch), 132, 36, false, typed).slice(-3).join('\n')
    expect(keys({ race })).toContain('d diff')
    expect(keys({ race }, 'hold on')).toMatch(/enter tells ●/)
    expect(keys({ race }, 'hold on')).not.toContain('d diff')
    expect(keys({})).toContain('/race 3')
    expect(keys({}, 'make it so')).toMatch(/enter sends it/)
    // In the smallest window the way back to the line view is still said.
    expect(frame(stateOf(), 100, 30).slice(-3).join('\n')).toContain('ctrl+s line view')
    // Plan mode writes nothing: no race is offered.
    expect(keys({ status: { ...stateOf().status, plan: true } })).not.toContain('/race 3')
  })

  test('how to read it is the same picture with the panel in its place', () => {
    expect(frame(stateOf(going, { busy: true }), 132, 36, true).join('\n')).toContain(
      'HOW TO READ IT',
    )
    // In the smallest window every shape is still read to its end.
    const least = frame(stateOf(going, { busy: true }), 100, 30, true).join('\n')
    for (const word of ['round and round; it holds', 'at the wall', 'outside; it waits'])
      expect(least).toContain(word)
  })

  test('the wall is the one that stands: down or absent, it is never called up', () => {
    const header = stateOf().header
    for (const patch of [
      { header: { ...header, sandbox: 'off' } },
      { header: { ...header, sandbox: 'unavailable' } },
      { header: { ...header, sandbox: 'starting' } },
      { status: { ...stateOf().status, full: true } },
    ] as Partial<State>[]) {
      const text = frame(stateOf(going, patch), 132, 36).join('\n')
      expect(text).not.toContain('wall up')
      expect(text).toMatch(/no wall|wall down|sandbox starting/i)
    }
    expect(frame(stateOf(going), 132, 36).join('\n')).toContain('wall up')
  })

  test("a branch's name cannot say it is pushed", () => {
    const rows = frame(stateOf({}), 140, 40, false, '', 'main\u00a0·\u00a0pushed')
    expect(rows.find((row) => row.includes('stellarator'))).toContain('main_·_pushed')
  })

  test('a cost no one reported is not shown as zero', () => {
    const unpriced = laps.map((l) => ({ ...l, usd: null }))
    const text = frame(
      stateOf(
        { laps: unpriced, open: open(5), at: 2 },
        { status: { ...stateOf().status, costUsd: null } },
      ),
      132,
      36,
    ).join('\n')
    expect(text).not.toMatch(/\$0\.000/)
  })

  test('nothing but a name is laid over a mark', () => {
    const lines = sectionLines(
      {
        rings: [0.9],
        now: 0.5,
        marks: [
          { rho: 0.5, deg: 40, text: '●', label: '1' },
          { rho: 0.5, deg: 41, text: '●', label: '2' },
        ],
        islands: [],
        reaches: [],
        ports: [],
        ticks: [],
        rim: [],
        wall: 'up',
      },
      84,
      30,
    )
    const text = lines.map((l) => l.map((s) => s.text).join('')).join('\n')
    expect(text.match(/●/g)?.length).toBeGreaterThanOrEqual(1)
    expect(text).toContain('1')
  })

  test('under 100 × 30 one line says what it needs', () => {
    expect(tooSmall(100, 30)).toBeNull()
    expect(tooSmall(99, 30)).toBe('The Section needs a window of 100 × 30; this one is 99 × 30.')
    expect(tooSmall(100, 29)).not.toBeNull()
  })

  test("a patch names each file once and loses no line of it, a removed SQL comment's too", () => {
    expect(
      named([
        'diff --git a/x.sql b/x.sql',
        'index 1..2 100644',
        '--- a/x.sql',
        '+++ b/x.sql',
        '@@ -1 +1 @@',
        '--- was a comment',
        '+++ is one',
      ]),
    ).toEqual(['diff --git a/x.sql b/x.sql', '@@ -1 +1 @@', '--- was a comment', '+++ is one'])
  })
})

// ---- its keys ----

describe('its keys', () => {
  const S: SectionKeys = {
    laps: true,
    chosen: false,
    unfolded: false,
    sectors: true,
    aimed: false,
    open: true,
    race: null,
  }
  const ctx = (over: Partial<KeyContext> = {}): KeyContext => ({
    text: '',
    first: true,
    last: true,
    backslash: false,
    busy: false,
    queued: false,
    queuedAny: false,
    card: null,
    cardSince: 0,
    note: null,
    open: null,
    now: 10_000,
    lastEscape: 0,
    lastCtrlC: 0,
    lastInterrupt: 0,
    asking: false,
    ...over,
  })
  const act = (
    input: string,
    key: KeyPress,
    s: Partial<SectionKeys> = {},
    over: Partial<KeyContext> = {},
  ) => {
    const a = decide(input, key, ctx({ section: { ...S, ...s }, ...over }))
    return a.type === 'section' ? a.action.type : a.type
  }
  test('ctrl+s opens and shuts it from anywhere but a list', () => {
    const toggle = { type: 'section', action: { type: 'toggle' } }
    expect(decide('s', { ctrl: true }, ctx())).toEqual(toggle)
    expect(decide('s', { ctrl: true }, ctx({ text: 'half', busy: true }))).toEqual(toggle)
    expect(decide('s', { ctrl: true }, ctx({ card: ['once', 'no'] }))).toEqual(toggle)
    expect(decide('s', { ctrl: true }, ctx({ open: 'picker' })).type).toBe('none')
  })
  test.each([
    ['', { leftArrow: true }, {}, {}, 'walk'],
    ['', { tab: true }, {}, {}, 'aim'],
    ['', { return: true }, {}, {}, 'closeAll'],
    ['', { return: true }, { chosen: true }, {}, 'unfold'],
    ['', { return: true }, { aimed: true }, { busy: true }, 'closeAll'],
    ['', { return: true }, {}, { busy: true, queued: true }, 'steer'],
    ['', { escape: true }, { chosen: true }, { busy: true }, 'back'],
    ['', { escape: true }, {}, { busy: true }, 'interrupt'],
    ['', { downArrow: true }, { chosen: true, unfolded: true }, {}, 'scroll'],
    ['r', {}, { chosen: true }, {}, 'rewind'],
    ['c', {}, { chosen: true }, {}, 'copy'],
    ['o', {}, { chosen: true }, {}, 'openFile'],
    // With no lap chosen, or with words in the input, a letter is a letter.
    ['r', {}, {}, {}, 'edit'],
    ['r', {}, { chosen: true }, { text: 'he' }, 'edit'],
    ['', { return: true }, {}, { text: 'hi' }, 'submit'],
    ['', { return: true }, {}, { busy: true }, 'none'],
  ] as [string, KeyPress, Partial<SectionKeys>, Partial<KeyContext>, string][])(
    '%j %j in %j %j: %s',
    (input, key, s, over, is) => {
      expect(act(input, key, s, over)).toBe(is)
    },
  )
  test('a race has its own', () => {
    const race = { race: { diff: false, lines: 2 } }
    expect(act('', { return: true }, race)).toBe('keep')
    expect(act('d', {}, race)).toBe('diff')
    expect(act('w', {}, race)).toBe('wait')
    expect(act('2', {}, race)).toBe('pick')
    expect(act('3', {}, race)).toBe('edit')
    expect(act('', { escape: true }, race)).toBe('stopRace')
    expect(act('', { escape: true }, { race: { diff: true, lines: 2 } })).toBe('back')
    expect(act('', { return: true }, { race: { diff: true, lines: 2 } })).toBe('back')
  })
  test("an island's card takes its own letters and no yes; e changes a command on a port's", () => {
    const held = {
      card: ['once', 'no'] as const,
      confirm: true,
      choices: ['x', 'k', 'm', 'l'],
    } as unknown as Partial<KeyContext>
    expect(decide('x', {}, ctx({ ...held, section: S }))).toEqual({ type: 'choose', key: 'x' })
    expect(act('y', {}, {}, held)).toBe('none')
    expect(act('', { tab: true }, {}, held)).toBe('note')
    expect(act('', { leftArrow: true }, {}, held)).toBe('walk')
    const port = { card: ['once', 'always', 'no'], command: true } as unknown as Partial<KeyContext>
    expect(act('e', {}, {}, port)).toBe('rewrite')
    expect(decide('e', {}, ctx(port)).type).not.toBe('rewrite')
    expect(act('n', {}, {}, port)).toBe('answer')
  })
})

vi.setConfig({ testTimeout: 30_000 })

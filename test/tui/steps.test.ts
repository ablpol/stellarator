import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Containment } from '../../src/safety/containment.js'
import { readCrossings } from '../../src/session/crossings.js'
import type { State } from '../../src/tui/store.js'
import {
  call,
  home,
  makeStore,
  reply,
  run,
  scripted,
  waitFor,
  withTempFolders,
  work,
} from './helpers.js'

// What a turn's steps and its receipt say, told by what really happened on the disk.

withTempFolders()

/** A picture of one pixel. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const steps = (s: State) => s.items.flatMap((i) => (i.kind === 'step' ? [i.step] : []))
const receipts = (s: State) => s.items.flatMap((i) => (i.kind === 'receipt' ? [i.line] : []))

/** A folder outside the project and the added ones, removed with the test. */
async function outsideFolder(o: { after: (() => Promise<void>)[] }) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-outside-')))
  o.after.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** A sandbox that is never asked for a turn: Full access goes past it. */
const wall = (o: { folders?: string[]; wide?: 'home' } = {}): Containment =>
  ({
    sandbox: { platform: 'bwrap' },
    folder: o.wide ? { wide: o.wide } : {},
    folders: () => o.folders ?? [],
    remembered: () => ({ hosts: [], commands: [], writes: [], reads: [], folders: [] }),
    turn: () => {
      throw new Error('Full access takes no turn of the sandbox')
    },
    close: async () => {},
  }) as unknown as Containment

test('in Full access a file tool that leaves the project says so, its links resolved', async () => {
  const after: (() => Promise<void>)[] = []
  try {
    const out = await outsideFolder({ after })
    const added = await outsideFolder({ after })
    await writeFile(join(out, 'credentials'), 'one\ntwo\n')
    await writeFile(join(added, 'shared.txt'), 'shared\n')
    await writeFile(join(work, 'in.txt'), 'in\n')
    // Two links in the project: one leads out of it, one stays in.
    await symlink(join(out, 'credentials'), join(work, 'innocent.txt'))
    await symlink(join(work, 'in.txt'), join(work, 'same.txt'))
    await symlink(out, join(work, 'linked'))
    const { send } = scripted([
      [
        call('read', { path: join(out, 'credentials') }),
        call('read', { path: 'innocent.txt' }),
        // A file made through a linked folder lands outside.
        call('write', { path: 'linked/new.txt', content: 'x\n' }),
        // It missed, but showed the file's lines.
        call('edit', { path: join(out, 'credentials'), old_string: 'zzz', new_string: 'y' }),
        call('read', { path: 'in.txt' }),
        call('read', { path: 'same.txt' }),
        call('read', { path: join(added, 'shared.txt') }),
        call('read', { path: join(out, 'not-there') }),
        // Refused, so nothing of it was shown.
        call('read', { path: out }),
        call('write', { path: 'made.txt', content: 'x\n' }),
      ],
      [reply('done')],
    ])
    const { store } = await makeStore(send, {
      mode: 'full',
      contain: async () => wall({ folders: [added] }),
    })
    await waitFor(store, (s) => s.status.full && s.header.sandbox === 'on')
    await run(store, 'look')
    expect(steps(store.get()).map((s) => s.crossings?.map((c) => c.to) ?? [])).toEqual([
      ['outside the project'],
      ['outside the project'],
      ['outside the project'],
      ['outside the project'],
      [],
      [],
      [],
      [],
      [],
      [],
    ])
    expect(receipts(store.get()).at(-1)).toContain(' · 4 crossings')
    await waitFor(store, () => readCrossings(home, work).length === 4)
    expect(readCrossings(home, work)[0]).toMatchObject({ kind: 'file', open: true })
  } finally {
    for (const done of after) await done()
  }
})

test('in Full access nothing in a wide start folder is inside, only what was added', async () => {
  await mkdir(join(work, 'added'))
  await writeFile(join(work, 'added', 'a.txt'), 'a\n')
  await writeFile(join(work, 'b.txt'), 'b\n')
  const { send } = scripted([
    [call('read', { path: 'added/a.txt' }), call('read', { path: 'b.txt' })],
    [reply('done')],
  ])
  const { store } = await makeStore(send, {
    mode: 'full',
    contain: async () => wall({ folders: [join(work, 'added')], wide: 'home' }),
  })
  await waitFor(store, (s) => s.status.full && s.header.sandbox === 'on')
  await run(store, 'look')
  expect(steps(store.get()).map((s) => s.crossings?.length ?? 0)).toEqual([0, 1])
})

test('a read says how many lines it showed: not of a picture, an empty file or a miss', async () => {
  await writeFile(
    join(work, 'long.txt'),
    Array.from({ length: 14 }, (_, i) => `7\t${i}`).join('\n'),
  )
  await writeFile(join(work, 'one.txt'), 'a\rb\u2028c\n')
  await writeFile(join(work, 'empty.txt'), '')
  await writeFile(join(work, 'dot.png'), PNG)
  const { send } = scripted([
    [
      call('read', { path: 'long.txt' }),
      call('read', { path: 'long.txt', offset: 3, limit: 5 }),
      call('read', { path: 'one.txt' }),
      call('read', { path: 'empty.txt' }),
      call('read', { path: 'dot.png' }),
      call('read', { path: 'gone.txt' }),
    ],
    [reply('done')],
  ])
  const { store } = await makeStore(send)
  await run(store, 'look')
  expect(steps(store.get()).map((s) => [s.ok, s.result])).toEqual([
    [true, '14 lines'],
    [true, '5 lines'],
    [true, '1 line'],
    [true, ''],
    [true, ''],
    [false, ''],
  ])
})

test('a turn that fails, or whose key is refused midway, ends with the whole receipt, on an own key too', async () => {
  for (const status of [400, 401]) {
    const { send: first } = scripted([
      [
        call('write', { path: `made-${status}.txt`, content: 'one\ntwo\n' }),
        call('bash', { command: 'true' }),
      ],
    ])
    let n = 0
    const { store } = await makeStore(
      async (request) =>
        n++ === 0
          ? first(request)
          : new Response(JSON.stringify({ error: { message: 'No.' } }), { status }),
      { mode: 'full', contain: async () => wall() },
    )
    await waitFor(store, (s) => s.status.full && s.header.sandbox === 'on')
    await run(store, 'go')
    expect(store.get().items.at(-2)).toMatchObject({ kind: 'notice', tone: 'needsYou' })
    expect(receipts(store.get())).toEqual([
      expect.stringMatching(/^haiku-5\.5 · 1 step · .* · \d+ s · 1 file \+2 −0 · 1 crossing$/),
    ])
  }
  // Nothing was counted before it failed: no receipt is made up.
  const { store } = await makeStore(async () => new Response('{}', { status: 400 }))
  await run(store, 'go')
  expect(receipts(store.get())).toEqual([])
})

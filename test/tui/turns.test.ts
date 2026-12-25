import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { openSession } from '../../src/session/session.js'
import { filesOf, saveTurn, type TurnDone, turnRecords } from '../../src/tui/turns.js'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stellarator-turns-'))
})
afterEach(() => rm(root, { recursive: true, force: true }))

const done = (over: Partial<TurnDone> = {}): TurnDone => ({
  steps: 2,
  added: 3,
  removed: 1,
  files: ['src/a.js'],
  usd: 0.004,
  crossings: [{ to: 'registry.npmjs.org', kind: 'host', open: true, how: 'standing' }],
  ...over,
})

test('each turn is what it was asked and how it ended; a turn without its end says only the first', async () => {
  const session = await openSession({ home: join(root, 'home'), cwd: root })
  await session.beginTurn('fix the test')
  await saveTurn(session, 1, done())
  await session.beginTurn('and plan the next')
  await saveTurn(session, 2, done({ files: ['src/a.js', 'src/b.js'], plan: true, usd: null }))
  await session.beginTurn('cut off')
  const turns = await turnRecords(session)
  expect(turns.map((t) => [t.n, t.prompt])).toEqual([
    [1, 'fix the test'],
    [2, 'and plan the next'],
    [3, 'cut off'],
  ])
  expect(turns[0]?.done).toEqual(done())
  expect(turns[1]?.done).toMatchObject({ plan: true, usd: null })
  expect(turns[2]?.done).toBeUndefined()
  expect(filesOf(turns)).toEqual(['src/a.js', 'src/b.js'])
  await session.close()
})

test('after a rewind the number is used again: the old turn’s end is not the new one’s', async () => {
  const session = await openSession({ home: join(root, 'home'), cwd: root })
  await session.beginTurn('first try')
  await saveTurn(session, 1, done({ added: 99 }))
  await session.rewind(1)
  expect(await turnRecords(session)).toEqual([])
  // A clock that does not move between the two would hide it.
  await new Promise((resolve) => setTimeout(resolve, 5))
  await session.beginTurn('second try')
  expect((await turnRecords(session)).map((t) => [t.prompt, t.done])).toEqual([
    ['second try', undefined],
  ])
  await saveTurn(session, 1, done({ added: 5 }))
  expect((await turnRecords(session))[0]?.done?.added).toBe(5)
  await session.close()
})

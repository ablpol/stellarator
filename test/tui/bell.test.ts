import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { AskRequest } from '../../src/safety/ask.js'
import { BELL_AFTER_MS, bell, bellAfter, rings, titleOf } from '../../src/tui/index.js'

const card = { id: 'c', title: 't', options: ['once', 'no'] } as unknown as AskRequest
const idle = { busy: false, card: null }

test('the bell rings for a new card and for a turn that ran 20 s or more, nothing else', () => {
  expect(BELL_AFTER_MS).toBe(20_000)
  expect(rings({ busy: true, card: null }, { busy: true, card }, 0, 1)).toBe(true)
  // The same card again (any other change while it shows) is no new card.
  expect(rings({ busy: true, card }, { busy: true, card }, 0, 1)).toBe(false)
  // A second card after the first is answered is new.
  expect(rings({ busy: true, card }, { busy: true, card: { ...card } }, 0, 1)).toBe(true)
  expect(rings({ busy: true, card }, { busy: true, card: null }, 0, 1)).toBe(false)
  expect(rings({ busy: true, card: null }, idle, 1000, 21_000)).toBe(true)
  expect(rings({ busy: true, card: null }, idle, 1000, 20_999)).toBe(false)
  expect(rings(idle, idle, 0, 60_000)).toBe(false)
  expect(rings(idle, { busy: true, card: null }, 0, 60_000)).toBe(false)
  // The threshold can be given (the end-to-end test uses a short one).
  expect(rings({ busy: true, card: null }, idle, 0, 50, 50)).toBe(true)
})

test('a turn that waited on a card counts its time from the answer, and one stopped with esc is quiet', () => {
  const b = bell()
  const busy = { busy: true, card: null }
  expect(b.change(idle, busy, 0)).toBe(false)
  expect(b.change(busy, { busy: true, card }, 1000)).toBe(true)
  // The person answers 60 s later; the turn ends 5 s after that: they were just here.
  expect(b.change({ busy: true, card }, busy, 61_000)).toBe(false)
  expect(b.change(busy, idle, 66_000)).toBe(false)
  // A turn that ran on 20 s after the answer rings.
  b.change(idle, busy, 100_000)
  b.change(busy, { busy: true, card }, 101_000)
  b.change({ busy: true, card }, busy, 102_000)
  expect(b.change(busy, idle, 122_000)).toBe(true)
  // Stopped by the person after a long run: no bell. The next turn rings again.
  b.change(idle, busy, 200_000)
  b.stopped()
  expect(b.change(busy, idle, 300_000)).toBe(false)
  b.change(idle, busy, 400_000)
  expect(b.change(busy, idle, 430_000)).toBe(true)
})

test('the threshold from the environment is used only when it is a positive finite number', () => {
  expect(bellAfter('50')).toBe(50)
  for (const bad of [undefined, '', '0', '-5', 'abc', 'Infinity', 'NaN'])
    expect(bellAfter(bad)).toBe(BELL_AFTER_MS)
})

test('the window title is the folder, with what steers a terminal left out of its name, and says a card waits', () => {
  expect(titleOf(join(homedir(), 'code', 'shop'), false)).toBe('stellarator — ~/code/shop')
  expect(titleOf('/srv/a', true)).toBe('needs you · stellarator — /srv/a')
  // The end of a title (BEL, ESC \\, its C1 twin), a new line, and a mark that turns the text round.
  const evil = '/srv/x\x07\x1b\\\x1b]52;c;aGk=\x07y\x9c\n\u202ez\x7f'
  expect(titleOf(evil, false)).toBe('stellarator — /srv/x\\]52;c;aGk=yz')
})

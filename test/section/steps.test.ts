import { expect, it } from 'vitest'
import type { ToolEvent } from '../../src/run.js'
import { changeOf } from '../../src/section/steps.js'

it('an edit of every match counts each one, though its diff shows one', () => {
  const edit = (args: object, output = '') =>
    changeOf(
      { phase: 'end', name: 'edit', ok: true, args, output } as Extract<
        ToolEvent,
        { phase: 'end' }
      >,
      null,
    )
  const words = { path: 'a.txt', old_string: 'one', new_string: 'two' }
  expect(edit(words)).toMatchObject({ added: 1, removed: 1 })
  expect(edit({ ...words, replace_all: true }, '{"removed":3}')).toMatchObject({
    added: 3,
    removed: 3,
  })
})

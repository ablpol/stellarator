import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { editDraft, editorOf, sweepDrafts } from '../../src/tui/external.js'

// The editor is a shell script: it records what it was given, the modes of the folder and the
// file, then changes the file (or not), as a person's editor would.

let dir: string
let temp: string
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-external-')))
  temp = await realpath(await mkdtemp(join(tmpdir(), 'stellarator-external-tmp-')))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
  await rm(temp, { recursive: true, force: true })
})

async function editor(body: string): Promise<string> {
  const path = join(dir, 'editor.sh')
  await writeFile(
    path,
    `#!/bin/sh\ncp "$1" "${dir}/seen"\nls -ld "$(dirname "$1")" "$1" > "${dir}/modes"\n${body}\n`,
    { mode: 0o755 },
  )
  return path
}

const env = (editor: string, more: Record<string, string> = {}) => ({
  PATH: process.env.PATH,
  EDITOR: editor,
  ...more,
})

test('the editor gets the draft in a private file, and what it saved comes back', async () => {
  const script = await editor(`printf '\\nadded line\\n' >> "$1"`)
  const got = editDraft('first line', env(script), temp)
  expect(got).toEqual({ text: 'first line\nadded line' })
  expect(await readFile(join(dir, 'seen'), 'utf8')).toBe('first line')
  const [folder, file] = (await readFile(join(dir, 'modes'), 'utf8')).split('\n')
  // In the stellarator home's tmp folder, not the shared one, and private at every level.
  expect(folder).toMatch(new RegExp(`^drwx------ .* ${join(temp, 'tmp', 'draft-')}`))
  expect(file).toMatch(/^-rw-------/)
  expect((await stat(join(temp, 'tmp'))).mode & 0o777).toBe(0o700)
  // The folder is gone, and with it anything the editor left there (a swap file).
  expect(await readdir(join(temp, 'tmp'))).toEqual([])
})

test('a file left as it was, or an editor that fails, gives the draft back unchanged', async () => {
  expect(editDraft('keep me', env(await editor('true')), temp)).toEqual({ text: 'keep me' })
  // An editor adds a final line break: that alone is no change.
  expect(editDraft('keep me', env(await editor(`printf '\\n' >> "$1"`)), temp)).toEqual({
    text: 'keep me',
  })
  const failed = editDraft('keep me', env(await editor('exit 3')), temp)
  expect(failed).toEqual({ error: expect.stringContaining('exit 3') })
  const missing = editDraft('keep me', env(join(dir, 'no-such-editor')), temp)
  expect(missing).toEqual({ error: expect.stringContaining('exit 127') })
  expect(await readdir(join(temp, 'tmp'))).toEqual([])
})

test('$VISUAL, then $EDITOR, then vi; a key in the environment does not reach the editor', async () => {
  expect(editorOf({ VISUAL: 'code --wait', EDITOR: 'nano' })).toBe('code --wait')
  expect(editorOf({ VISUAL: ' ', EDITOR: 'nano' })).toBe('nano')
  expect(editorOf({})).toBe('vi')
  const script = await editor(`env > "${dir}/env"`)
  editDraft('x', env(script, { ANTHROPIC_API_KEY: 'sk-ant-secret-value-123' }), temp)
  expect(await readFile(join(dir, 'env'), 'utf8')).not.toContain('sk-ant-secret')
})

test('in the Ink view a SIGINT neither quits nor interrupts; in plain mode it does', async () => {
  // ctrl+c in an editor that reads no keys (code --wait) reaches the whole process group, the
  // interface included; the Ink view takes ctrl+c as a key, so the signal there is dropped.
  const { onSigint } = await import('../../src/tui/index.js')
  const store = (busy: boolean) => ({
    get: () => ({ busy }),
    interrupt: vi.fn(),
    quit: vi.fn(async () => {}),
  })
  const ink = store(false)
  onSigint(false, ink)()
  const inkBusy = store(true)
  onSigint(false, inkBusy)()
  expect(ink.quit).not.toHaveBeenCalled()
  expect(inkBusy.interrupt).not.toHaveBeenCalled()
  const idle = store(false)
  onSigint(true, idle)()
  expect(idle.quit).toHaveBeenCalledOnce()
  const busy = store(true)
  onSigint(true, busy)()
  expect(busy.interrupt).toHaveBeenCalledOnce()
})

test('a draft folder a crash left behind is removed after a day; a newer one, or anything else, stays', async () => {
  const tmp = join(temp, 'tmp')
  for (const name of ['draft-old', 'draft-new', 'other']) {
    await mkdir(join(tmp, name), { recursive: true })
    await writeFile(join(tmp, name, 'draft.md'), 'x')
  }
  const now = Date.now()
  const old = new Date(now - 25 * 60 * 60 * 1000)
  await utimes(join(tmp, 'draft-old'), old, old)
  await utimes(join(tmp, 'other'), old, old)
  sweepDrafts(temp, now)
  expect((await readdir(tmp)).sort()).toEqual(['draft-new', 'other'])
  // No tmp folder yet is nothing to do.
  expect(() => sweepDrafts(join(temp, 'none'), now)).not.toThrow()
})

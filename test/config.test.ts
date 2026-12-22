import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readConfig, SETUP, writeConfig } from '../src/config.js'

let home: string
let file: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stellarator-config-'))
  file = join(home, 'config.json')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const write = (value: unknown) => writeFileSync(file, JSON.stringify(value))
const raw = () => JSON.parse(readFileSync(file, 'utf8'))

it('keeps keys it does not know', async () => {
  write({ mode: 'auto', fallback: { after: 'ask' }, theme: 'day' })
  await writeConfig(home, { model: 'anthropic/claude-haiku-5-5' })
  expect(raw()).toEqual({
    mode: 'auto',
    fallback: { after: 'ask' },
    theme: 'day',
    model: 'anthropic/claude-haiku-5-5',
  })
})

it('merges routes by id and by field', async () => {
  write({ routes: { a: { model: 'm1', baseUrl: 'https://h.example' } } })
  await writeConfig(home, { routes: { b: { model: 'm2' } } })
  expect(raw().routes).toEqual({
    a: { model: 'm1', baseUrl: 'https://h.example' },
    b: { model: 'm2' },
  })
  await writeConfig(home, { routes: { a: { model: 'm3' } } })
  expect(raw().routes.a).toEqual({ model: 'm3', baseUrl: 'https://h.example' })
})

it('removes a key, a route and a field set to undefined', async () => {
  write({
    model: 'x/y',
    theme: 'day',
    routes: { a: { model: 'm', baseUrl: 'u' }, b: { model: 'n' } },
  })
  await writeConfig(home, { model: undefined })
  expect(raw().model).toBeUndefined()
  expect(raw().theme).toBe('day')
  await writeConfig(home, { routes: { b: undefined } })
  expect(raw().routes).toEqual({ a: { model: 'm', baseUrl: 'u' } })
  await writeConfig(home, { routes: { a: { baseUrl: undefined } } })
  expect(raw().routes).toEqual({ a: { model: 'm' } })
})

it('keeps a route whose fields are all removed, as {}', async () => {
  await writeConfig(home, { routes: { a: { baseUrl: 'https://h.example' } } })
  await writeConfig(home, { routes: { a: { baseUrl: undefined } } })
  expect(raw().routes).toEqual({ a: {} })
  expect(readConfig(home).routes).toEqual({ a: {} })
})

it('never writes over a file that does not parse', async () => {
  writeFileSync(file, '{ broken')
  await expect(writeConfig(home, { setup: SETUP })).rejects.toThrow(
    /could not be read, so nothing is saved/,
  )
  expect(readFileSync(file, 'utf8')).toBe('{ broken')
})

it.each(['[]', 'null', '7'])('never writes over %s', async (text) => {
  writeFileSync(file, text)
  await expect(writeConfig(home, { setup: SETUP })).rejects.toThrow(
    /could not be read, so nothing is saved/,
  )
  expect(readFileSync(file, 'utf8')).toBe(text)
})

it('reads a damaged file and wrong types as nothing', () => {
  expect(readConfig(home)).toEqual({})
  writeFileSync(file, '{ broken')
  expect(readConfig(home)).toEqual({})
  write({ setup: 'yes', model: 7, theme: 'pink', reducedMotion: 'no', routes: [1], other: 1 })
  expect(readConfig(home)).toEqual({})
  write({
    routes: { a: { model: 7, baseUrl: 'https://h.example' }, b: 3 },
    theme: 'night',
    other: 1,
  })
  expect(readConfig(home)).toEqual({
    theme: 'night',
    routes: { a: { baseUrl: 'https://h.example' } },
  })
})

it('reads a higher setup number', () => {
  write({ setup: 9 })
  expect(readConfig(home).setup).toBe(9)
})

it('writes 0600 in a 0700 folder and leaves no temporary file', async () => {
  const fresh = join(home, 'nested')
  await writeConfig(fresh, { theme: 'day' })
  expect(statSync(fresh).mode & 0o777).toBe(0o700)
  expect(statSync(join(fresh, 'config.json')).mode & 0o777).toBe(0o600)
  expect(readdirSync(fresh)).toEqual(['config.json'])
})

it('a temporary file left by another process is not reused or removed', async () => {
  const stray = join(home, `config.json.${process.pid + 1}.abcd.tmp`)
  writeFileSync(stray, 'left')
  await writeConfig(home, { theme: 'day' })
  expect(readFileSync(stray, 'utf8')).toBe('left')
  expect(raw()).toEqual({ theme: 'day' })
})

it('readConfig leaves out a saved address a key may not be sent to', () => {
  write({
    routes: {
      'openai-chat': { model: 'm', baseUrl: 'http://10.0.0.5/v1' },
      openai: { baseUrl: 'https://h.example/v1' },
      local: { baseUrl: 'http://localhost:11434/v1' },
    },
  })
  expect(readConfig(home).routes).toEqual({
    'openai-chat': { model: 'm' },
    openai: { baseUrl: 'https://h.example/v1' },
    local: { baseUrl: 'http://localhost:11434/v1' },
  })
})

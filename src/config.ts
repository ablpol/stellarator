import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { addressProblem } from './providers/routes.js'
import { writeAtomic } from './session/session.js'

/** The setup this version of Stellarator knows; a higher number in the file came from a newer one. */
export const SETUP = 1

/** What `config.json` in Stellarator's folder sets. */
export interface Config {
  theme?: 'night' | 'day' | 'auto'
  reducedMotion?: boolean
  setup?: number
  /** The mode a session starts in; Full access is never kept. */
  mode?: 'ask' | 'auto'
  /** `<route>/<model>`. */
  model?: string
  routes?: Record<string, { model?: string; baseUrl?: string }>
}

/** A change to lay over the file: `undefined` removes a key, a route, or one field of a route. */
export type ConfigPatch = { [K in Exclude<keyof Config, 'routes'>]?: Config[K] | undefined } & {
  routes?: Record<string, { model?: string | undefined; baseUrl?: string | undefined } | undefined>
}

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The file's text as an object, `{}` when it is not there; throws when it is there and is not an object. */
function load(file: string): Json {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`${file} could not be read, so nothing is saved: ${(error as Error).message}`)
  }
  try {
    const value: unknown = JSON.parse(text)
    if (isObject(value)) return value
    throw new Error('it is not a JSON object')
  } catch (error) {
    throw new Error(`${file} could not be read, so nothing is saved: ${(error as Error).message}`)
  }
}

/** The settings in `home`'s config.json. A missing or damaged file is `{}`; a key of the wrong type is left out. */
export function readConfig(home: string): Config {
  let file: Json
  try {
    file = load(join(home, 'config.json'))
  } catch {
    return {}
  }
  const config: Config = {}
  if (file.theme === 'night' || file.theme === 'day' || file.theme === 'auto')
    config.theme = file.theme
  if (typeof file.reducedMotion === 'boolean') config.reducedMotion = file.reducedMotion
  if (typeof file.setup === 'number') config.setup = file.setup
  if (file.mode === 'ask' || file.mode === 'auto') config.mode = file.mode
  if (typeof file.model === 'string') config.model = file.model
  if (isObject(file.routes)) {
    config.routes = {}
    for (const [id, route] of Object.entries(file.routes)) {
      if (!isObject(route)) continue
      config.routes[id] = {
        ...(typeof route.model === 'string' && { model: route.model }),
        ...(typeof route.baseUrl === 'string' &&
          addressProblem(route.baseUrl) === null && { baseUrl: route.baseUrl }),
      }
    }
  }
  return config
}

/** The address saved for Another address: the one its stored key is filed under and sent to. */
export const savedAddress = (config: Config): string | undefined =>
  config.routes?.['openai-chat']?.baseUrl

/**
 * Lays `patch` over config.json key by key (`routes` id by id, field by field) and keeps every key it
 * does not know. A file that is there and is not a JSON object is never written over.
 */
// shortcut: no lock file; two processes writing at once can lose one of the two changes.
export async function writeConfig(home: string, patch: ConfigPatch): Promise<void> {
  const file = join(home, 'config.json')
  const config = load(file)
  const { routes, ...keys } = patch
  for (const [key, value] of Object.entries(keys)) {
    if (value === undefined) delete config[key]
    else config[key] = value
  }
  if (routes) {
    const stored = isObject(config.routes) ? config.routes : {}
    for (const [id, fields] of Object.entries(routes)) {
      if (fields === undefined) {
        delete stored[id]
        continue
      }
      const route = isObject(stored[id]) ? stored[id] : {}
      for (const [field, value] of Object.entries(fields)) {
        if (value === undefined) delete route[field]
        else route[field] = value
      }
      stored[id] = route
    }
    config.routes = stored
  }
  await mkdir(home, { recursive: true, mode: 0o700 })
  await writeAtomic(file, `${JSON.stringify(config, null, 2)}\n`)
}

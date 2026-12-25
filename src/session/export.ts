import { readdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { secretValues } from '../safety/redact.js'
import { redact } from './redact.js'
import { projectDir, readJsonl, type Turn } from './session.js'

/** A picture inline as a data URL, its base64 captured. */
const PICTURE = /data:image\/[A-Za-z0-9.+-]{1,40};base64,([A-Za-z0-9+/]*={0,2})/g

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'

/** The folder of session `id`: in `cwd`'s project, else in any project under `home`. */
async function find(home: string, cwd: string, id: string): Promise<string> {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`"${id}" is not a session id`)
  const projects = join(home, 'sessions')
  let others: string[] = []
  try {
    others = (await readdir(projects)).map((name) => join(projects, name))
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  for (const project of [projectDir(home, cwd), ...others]) {
    try {
      await readdir(join(project, id))
      return join(project, id)
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }
  throw new Error(`No session ${id} in ${projects}`)
}

/**
 * Writes session `id`'s trajectory, `{format, id, model, turns, messages, events}`, to `out` or
 * `./stellarator-<id>.json` (resolved against `cwd`), 0600 and never over an existing file, and
 * returns its path. Every string goes through `redact`, the values of ANTHROPIC_API_KEY and
 * OPENAI_API_KEY are masked, a pasted picture becomes `[image, N bytes]` and the home folder's path
 * becomes `~`, so the file can be shared. It reads only: it takes no lock, and a session in use
 * can be exported.
 */
export async function exportSession(o: {
  home: string
  cwd: string
  id: string
  out?: string
  /** Secrets that are not in the environment (the Polytrope device token), redacted as the keys are. */
  secrets?: readonly string[]
}): Promise<string> {
  const dir = await find(o.home, o.cwd, o.id)
  const read = async <T>(name: string) => (await readJsonl<T>(join(dir, name))).rows
  const json = async (name: string): Promise<Record<string, unknown> | null> => {
    const file = join(dir, name)
    try {
      return JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      if (isMissing(error)) return null
      throw new Error(`Could not read ${file}: ${(error as Error).message}`, { cause: error })
    }
  }
  const meta = await json('meta.json')
  const state = await json('state.json')
  const home = homedir()
  const mine =
    home.length > 1
      ? new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![^/\\s"'])`, 'g')
      : null
  // The provider keys in use, whatever their shape (a local gateway's key has none redact knows), and every
  // variable whose name or value says it holds a secret, as the interface masks them. A short provider key is
  // a stand-in such as `ollama`, and masking it would garble ordinary words. Longest first, so a key that
  // holds another is masked whole.
  const keys = [
    ...[process.env.ANTHROPIC_API_KEY, process.env.OPENAI_API_KEY].filter(
      (key): key is string => key !== undefined && key.length >= 16,
    ),
    ...secretValues(process.env),
    ...(o.secrets ?? []),
  ].sort((a, b) => b.length - a.length)
  const scrub = (value: unknown): unknown => {
    if (typeof value === 'string') {
      // Redaction cannot see into a picture and could cut one, so a picture is only described.
      let text = value.replace(PICTURE, (_all, data: string) => {
        const bytes = Math.floor((data.length * 3) / 4) - (data.match(/=+$/)?.[0].length ?? 0)
        return `[image, ${bytes} bytes]`
      })
      for (const key of keys) text = text.split(key).join('[redacted]')
      text = redact(text)
      return mine ? text.replace(mine, '~') : text
    }
    if (Array.isArray(value)) return value.map(scrub)
    if (value && typeof value === 'object') {
      // A key can hold a path or a secret as well as a value can.
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), scrub(v)]))
    }
    return value
  }
  const trajectory = scrub({
    format: 'stellarator-trajectory-1',
    id: o.id,
    model: meta?.model ?? null,
    turns: (await read<Turn>('turns.jsonl')).filter((t) => t.lap === undefined),
    messages: state?.messages ?? [],
    events: await read<unknown>('events.jsonl'),
  })
  const path = resolve(o.cwd, o.out ?? `stellarator-${o.id}.json`)
  try {
    await writeFile(path, `${JSON.stringify(trajectory, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`${path} already exists; it was not overwritten.`)
    }
    throw error
  }
  return path
}

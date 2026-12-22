// The sessions on this machine's disk, for the service to list and replay: read only, no lock taken, and
// only of folders the person approved. Nothing here writes.

import { readdirSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Item } from '../machines/index.js'
import { secretValues } from '../safety/redact.js'
import { redact } from '../session/redact.js'
import { listSessions, lockHolder, projectDir, readMeta, readSaved } from '../session/session.js'
import { firstLine } from '../tools/shell.js'
import { replayOf } from '../tui/store.js'
import { approvedBy } from './config.js'
import { maskAll, wireItem } from './remote-view.js'

/** The most sessions listed, and so the most saved states read. */
export const SESSIONS_MAX = 50
const TITLE_MAX = 120
/** Shorter keys are stand-ins (`ollama`): masking them would garble ordinary words. */
const KEY_MIN = 16

export interface DiskSession {
  id: string
  cwd: string
  title: string
  at: number
  state: 'stopped' | 'done'
  held: boolean
}

/** The session's name, else its first line; TITLE_MAX characters at most. */
export function titleOf(row: { name?: string; firstLine: string }): string {
  return firstLine(row.name || row.firstLine, TITLE_MAX)
}

/** Masks the provider keys now in the environment, then every key shape `exportSession` redacts. */
function masker(): (text: string) => string {
  const keys = [
    ...[process.env.ANTHROPIC_API_KEY, process.env.OPENAI_API_KEY].filter(
      (key): key is string => key !== undefined && key.length >= KEY_MIN,
    ),
    ...secretValues(process.env),
  ].sort((a, b) => b.length - a.length)
  return (text) => {
    let out = text
    for (const key of keys) out = out.split(key).join('[redacted]')
    return redact(out)
  }
}

/** The folder a project's sessions belong to, from the first of its sessions with a readable meta.json. */
async function folderOf(project: string): Promise<string | undefined> {
  let ids: string[]
  try {
    ids = readdirSync(project, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return undefined
  }
  for (const id of ids) {
    const cwd = (await readMeta(join(project, id)).catch(() => null))?.cwd
    if (typeof cwd === 'string') return cwd
  }
  return undefined
}

const isDir = (path: string) => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export async function diskSessions(o: { home: string; folders: string[] }): Promise<DiskSession[]> {
  const root = join(o.home, 'sessions')
  let projects: string[] = []
  try {
    projects = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(root, e.name))
  } catch {
    return []
  }
  const rows: { id: string; cwd: string; at: number; title: string; turns: number }[] = []
  for (const project of projects) {
    const cwd = await folderOf(project)
    // A meta that names a folder whose sessions live elsewhere is not trusted to say so.
    if (!cwd || projectDir(o.home, cwd) !== project) continue
    if (!approvedBy(cwd, o.folders) || !isDir(cwd)) continue
    for (const s of await listSessions({ home: o.home, cwd })) {
      if (s.local) continue
      rows.push({ id: s.id, cwd, at: s.at, title: titleOf(s), turns: s.turns })
    }
  }
  rows.sort((a, b) => b.at - a.at || (b.id > a.id ? 1 : -1))
  const mask = masker()
  return Promise.all(
    rows.slice(0, SESSIONS_MAX).map(async (r) => {
      const saved = await readSaved(join(projectDir(o.home, r.cwd), r.id)).catch(() => null)
      const held = (await lockHolder({ home: o.home, cwd: r.cwd, id: r.id })) !== null
      const stopped = r.turns > 0 && saved !== null && saved.status !== 'complete'
      return {
        id: r.id,
        cwd: r.cwd,
        title: mask(r.title),
        at: r.at,
        state: stopped ? ('stopped' as const) : ('done' as const),
        held,
      }
    }),
  )
}

/** What resuming the session would show, as the protocol has it, masked; undefined when it has no saved state or is --local. */
export async function savedItems(o: {
  home: string
  cwd: string
  id: string
}): Promise<{ process: string; items: Item[] } | undefined> {
  if (!/^[A-Za-z0-9_-]+$/.test(o.id)) return undefined
  const dir = join(projectDir(o.home, o.cwd), o.id)
  if ((await readMeta(dir).catch(() => null))?.local) return undefined
  const saved = await readSaved(dir)
  if (!saved) return undefined
  const at = Math.round((await stat(join(dir, 'state.json'))).mtimeMs)
  const mask = masker()
  const items = replayOf(saved)
    .items.map(wireItem)
    .filter((item): item is Item => item !== undefined)
  return { process: `saved-${at}`, items: maskAll(items, mask) }
}

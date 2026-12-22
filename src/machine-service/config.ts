import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { realOr, wideOf } from '../safety/sandbox.js'
import { driveCase, wslDrives } from '../safety/wsl.js'
import { writeAtomic } from '../session/session.js'
import { selfFiles } from './self.js'

/** What the machine keeps in `<home>/machine/config.json`: the folders whose sessions a phone may reach. */
export interface MachineConfig {
  folders: string[]
}

/** Makes `<home>/machine` (0700, in a 0700 home), as `authFolder` does, and answers it. */
export function machineDir(home: string): string {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  chmodSync(home, 0o700)
  const dir = join(home, 'machine')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  return dir
}

const file = (home: string) => join(home, 'machine', 'config.json')

const under = (path: string, dir: string) =>
  path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`)

/** No file: no folder. A file that is there and does not parse is an error naming it, never an empty list. */
export function readConfig(home: string): MachineConfig {
  const path = file(home)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { folders: [] }
    throw new Error(`${path} could not be read: ${(error as Error).message}`)
  }
  let folders: unknown
  try {
    folders = (JSON.parse(text) as { folders?: unknown } | null)?.folders
  } catch {
    throw new Error(`${path} is not valid JSON, so no folder list is read`)
  }
  if (!Array.isArray(folders) || folders.some((f) => typeof f !== 'string')) {
    throw new Error(`${path} does not hold a list of folders, so none is read`)
  }
  return { folders: folders as string[] }
}

async function save(home: string, config: MachineConfig): Promise<void> {
  machineDir(home)
  await writeAtomic(file(home), `${JSON.stringify(config, null, 2)}\n`)
}

/** Whether `folder` holds a file Stellarator runs from, or lies inside its package folder. */
export function holdsSelf(folder: string, files: string[] = selfFiles()): boolean {
  return files.some((f) => under(f, folder) || under(folder, f))
}

/** A path's real path, on a Windows drive as the drive spells it. */
const realOf = (path: string) => driveCase(realOr(resolve(path)), wslDrives())

/** Approves `path` by its real path. `wide`: the sandbox keeps commands there read-only (the command asks once more). */
export async function addFolder(
  home: string,
  path: string,
): Promise<{ folder: string; wide: boolean }> {
  const folder = realOf(path)
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`${path} is not a folder`)
  if (under(folder, realOr(resolve(home))))
    throw new Error("A folder inside Stellarator's own folder cannot be approved.")
  if (holdsSelf(folder)) {
    throw new Error(
      'Stellarator itself is in this folder, so a session there could change the program that serves it.',
    )
  }
  const config = readConfig(home)
  if (!config.folders.includes(folder)) await save(home, { folders: [...config.folders, folder] })
  return { folder, wide: wideOf(folder, homedir(), home) !== undefined }
}

/** Takes away the folder stored as `path` or as the real path of it; false when it was not approved. */
export async function removeFolder(home: string, path: string): Promise<boolean> {
  const config = readConfig(home)
  const typed = [path, realOf(path)]
  const folders = config.folders.filter((f) => !typed.includes(f))
  if (folders.length === config.folders.length) return false
  await save(home, { folders })
  return true
}

/** The approved folder that equals `cwd` (its real path) or is above it, the deepest when several. */
export function approvedBy(cwd: string, folders: string[]): string | undefined {
  const at = realOf(cwd)
  return folders.filter((f) => under(at, f)).sort((a, b) => b.length - a.length)[0]
}

/**
 * Where a session may start: approved folders that are still folders, still at their stored real path
 * (a link put in one's place approves nothing), and do not hold the program. A wide folder is one.
 */
export function liveFolders(config: MachineConfig): { path: string; name: string }[] {
  return config.folders
    .filter((f) => {
      try {
        return statSync(f).isDirectory() && realpathSync(f) === f && !holdsSelf(f)
      } catch {
        return false
      }
    })
    .map((path) => ({ path, name: basename(path) }))
}

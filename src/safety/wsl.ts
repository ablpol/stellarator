import { type Dirent, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * WSL: Linux in a Windows machine, whose drives (`/mnt/c` and the like) hold each Windows profile's keys. The
 * sandbox hides every drive from commands whole (a drive ignores letter case, so a place hidden at one spelling is
 * reached at another; the drive's mount point is the one path no other spelling reaches), and `hiddenNames` lists
 * each profile's credential places for the `read` tool. Unproven on WSL: built and tested on Linux.
 */

/** A Windows profile's credential places, relative to it (`<drive>/Users/<name>`), besides the Linux list. */
export const HIDDEN_WINDOWS: readonly string[] = [
  'AppData/Roaming/Microsoft/Credentials',
  'AppData/Local/Microsoft/Credentials',
  'AppData/Roaming/Microsoft/Protect',
  'AppData/Roaming/GitHub CLI',
  'AppData/Roaming/gcloud',
  'AppData/Local/Google',
  'AppData/Local/Chromium',
  'AppData/Local/Microsoft/Edge',
  'AppData/Local/BraveSoftware',
  'AppData/Local/Vivaldi',
  'AppData/Roaming/Mozilla',
  'AppData/Roaming/Opera Software',
  '_netrc',
]

/** Whether this Linux runs in WSL: its kernel says Microsoft, or WSL set its variable. */
export function isWsl(procVersion: string, env: Record<string, string | undefined>): boolean {
  return /microsoft/i.test(procVersion) || !!env.WSL_DISTRO_NAME
}

/** A mountinfo field: spaces, tabs, newlines and backslashes come as octal escapes. */
export const unescapeMount = (field: string) =>
  field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  )

/**
 * The mount point of every Windows drive in `/proc/self/mountinfo`'s text, each once, in its order: a `drvfs`
 * mount, or a `9p` one whose source is `drvfs` or whose options name `aname=drvfs` (WSL 2). Not WSL's own `9p`
 * mounts (its drivers' folder).
 */
export function windowsDrives(mountinfo: string): string[] {
  const out = new Set<string>()
  for (const line of mountinfo.split('\n')) {
    const at = line.indexOf(' - ')
    if (at < 0) continue
    const point = line.slice(0, at).split(' ')[4]
    const [type, source, options = ''] = line.slice(at + 3).split(' ')
    const drive =
      type === 'drvfs' ||
      (type === '9p' && (source === 'drvfs' || /(^|[;,])aname=drvfs([;,]|$)/.test(options)))
    if (drive && point) out.add(unescapeMount(point))
  }
  return [...out]
}

let drives: string[] | undefined

/** The Windows drives of this machine: none off WSL, or where the kernel's files cannot be read. Read once. */
export function wslDrives(): string[] {
  if (drives) return drives
  drives = []
  if (process.platform !== 'linux') return drives
  try {
    if (isWsl(readFileSync('/proc/version', 'utf8'), process.env))
      drives = windowsDrives(readFileSync('/proc/self/mountinfo', 'utf8'))
  } catch {
    // Unreadable: no drive.
  }
  return drives
}

/**
 * `path` (absolute) with each name below a Windows drive's mount point spelled as the folder above it lists it: a
 * drive ignores letter case, so `/mnt/c/users/me` is the folder `/mnt/c/Users/me`, and a check or bind that compares
 * paths takes the drive's own spelling. An exact name wins over one that differs in case. From the first name a
 * folder does not list, or a folder that cannot be read, the rest is kept as given. Off every drive (`drives` is
 * `wslDrives()`, none off WSL): `path`.
 */
export function driveCase(
  path: string,
  drives: readonly string[],
  names: (dir: string) => string[] = (dir) => readdirSync(dir),
): string {
  const drive = drives.find((d) => path === d || path.startsWith(`${d}/`))
  if (drive === undefined) return path
  const rest = path.slice(drive.length).split('/').filter(Boolean)
  let out = drive
  for (const [i, name] of rest.entries()) {
    let listed: string[]
    try {
      listed = names(out)
    } catch {
      return join(out, ...rest.slice(i))
    }
    const lower = name.toLowerCase()
    const found = listed.includes(name) ? name : listed.find((n) => n.toLowerCase() === lower)
    if (found === undefined) return join(out, ...rest.slice(i))
    out = join(out, found)
  }
  return out
}

/** Every Windows profile on `drives`: each folder in `<drive>/Users`. A drive whose `Users` cannot be read has none. */
export function windowsProfiles(drives: readonly string[]): string[] {
  const out: string[] = []
  for (const drive of drives) {
    let users: Dirent[]
    try {
      users = readdirSync(join(drive, 'Users'), { withFileTypes: true })
    } catch {
      continue // No profiles there.
    }
    for (const user of users) if (user.isDirectory()) out.push(join(drive, 'Users', user.name))
  }
  return out
}

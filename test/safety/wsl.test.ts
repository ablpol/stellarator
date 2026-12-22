import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { driveCase, isWsl, windowsDrives, wslDrives } from '../../src/safety/wsl.js'

const onWsl =
  process.platform === 'linux' && isWsl(readFileSync('/proc/version', 'utf8'), process.env)

describe('WSL', () => {
  it('tells WSL by its kernel or its variable', () => {
    expect(isWsl('Linux version 5.15.167.4-microsoft-standard-WSL2 (root@host) #1 SMP', {})).toBe(
      true,
    )
    expect(isWsl('Linux version 4.4.0-19041-Microsoft (Microsoft@Microsoft.com)', {})).toBe(true)
    expect(isWsl('Linux version 6.8.0-49-generic (buildd@lcy02-amd64-103)', {})).toBe(false)
    expect(isWsl('Linux version 6.8.0-49-generic', { WSL_DISTRO_NAME: 'Ubuntu' })).toBe(true)
    expect(isWsl('Linux version 6.8.0-49-generic', { WSL_DISTRO_NAME: '' })).toBe(false)
  })

  it('finds every Windows drive in the mount table and nothing else', () => {
    const table = [
      '52 31 0:45 / /mnt/c rw,noatime - 9p C:\\134 rw,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/',
      '60 31 0:50 / /mnt/d rw - drvfs D:\\134 rw',
      '61 31 0:51 / /windir/e rw - 9p drvfs rw,aname=drvfs;path=E:\\',
      '62 31 0:52 / /mnt/my\\040drive rw - 9p F:\\134 rw,aname=drvfs;path=F:\\',
      '63 31 0:45 / /mnt/wsl/c rw - 9p C:\\134 rw,aname=drvfs;path=C:\\',
      '40 31 0:40 / /mnt/wsl rw - tmpfs none rw',
      '41 31 0:41 / /usr/lib/wsl/drivers ro - 9p drivers ro,dirsync,aname=drivers;fmask=222',
      '42 31 8:1 / / rw - ext4 /dev/sdc rw',
    ].join('\n')
    expect(windowsDrives(table)).toEqual([
      '/mnt/c',
      '/mnt/d',
      '/windir/e',
      '/mnt/my drive',
      '/mnt/wsl/c',
    ])
    expect(windowsDrives('')).toEqual([])
  })

  it("spells a path on a Windows drive as the drive does, by the folders' own names", () => {
    const tree: Record<string, string[]> = {
      '/mnt/c': ['Users', 'Windows'],
      '/mnt/c/Users': ['me', 'Public'],
      '/mnt/c/Users/me': ['AppData', '.ssh', 'Code', 'code'],
      '/mnt/c/Users/me/AppData': ['Local'],
    }
    const read: string[] = []
    const names = (dir: string) => {
      read.push(dir)
      const listed = tree[dir]
      if (!listed) throw new Error('ENOENT')
      return listed
    }
    const drives = ['/mnt/wsl/c', '/mnt/c']
    expect(driveCase('/mnt/c/users/ME/appdata/LOCAL', drives, names)).toBe(
      '/mnt/c/Users/me/AppData/Local',
    )
    expect(driveCase('/mnt/c/USERS/me/.SSH', drives, names)).toBe('/mnt/c/Users/me/.ssh')
    // A name spelled as one entry of two that differ only in case is that one.
    expect(driveCase('/mnt/c/Users/me/code', drives, names)).toBe('/mnt/c/Users/me/code')
    expect(driveCase('/mnt/c/Users/me/CODE', drives, names)).toBe('/mnt/c/Users/me/Code')
    // What a folder does not list, or a folder that cannot be read, keeps the rest as given.
    expect(driveCase('/mnt/c/users/me/New/Sub', drives, names)).toBe('/mnt/c/Users/me/New/Sub')
    expect(driveCase('/mnt/c/users/me/AppData/local/x/Y', drives, names)).toBe(
      '/mnt/c/Users/me/AppData/Local/x/Y',
    )
    expect(driveCase('/mnt/c', drives, names)).toBe('/mnt/c')
    expect(driveCase('/mnt/c/', drives, names)).toBe('/mnt/c')
    // Off a drive, and with no drive (off WSL), nothing is read.
    read.length = 0
    expect(driveCase('/mnt/cd/Users', drives, names)).toBe('/mnt/cd/Users')
    expect(driveCase('/home/me/Code', drives, names)).toBe('/home/me/Code')
    expect(driveCase('/mnt/c/users', [], names)).toBe('/mnt/c/users')
    expect(read).toEqual([])
  })

  it.skipIf(onWsl)('finds no drive off WSL', () => {
    // Off WSL (every machine these tests have run on) nothing is hidden for Windows and no argument is added.
    expect(wslDrives()).toEqual([])
  })
})

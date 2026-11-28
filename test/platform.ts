import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'

/** What a write the sandbox refuses says: bubblewrap's read-only mount on Linux, Seatbelt's refusal on macOS. */
export const WRITE_REFUSED =
  process.platform === 'darwin' ? 'Operation not permitted' : 'Read-only file system'

/**
 * The command line of every process on this machine, its arguments joined by spaces: from /proc on Linux, from
 * `ps` where there is none (macOS).
 */
export function commandLines(): string[] {
  if (process.platform !== 'linux') {
    return execFileSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8' }).split('\n')
  }
  return readdirSync('/proc').flatMap((n) => {
    if (!/^\d+$/.test(n)) return []
    try {
      return [readFileSync(`/proc/${n}/cmdline`, 'utf8').replace(/\0$/, '').replaceAll('\0', ' ')]
    } catch {
      return [] // It ended while the list was read.
    }
  })
}

/** Processes on this machine whose command line is exactly `argv`. */
export const running = (...argv: string[]) =>
  commandLines().filter((line) => line === argv.join(' '))

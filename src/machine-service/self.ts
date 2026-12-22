import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { realOr } from '../safety/sandbox.js'

/** How to run this program again: the compiled binary's own path, or the runtime and the script from source. */
export function selfCommand(): string[] {
  const script = process.argv[1]
  if (script && !script.startsWith('/$bunfs') && !script.includes('~BUN') && existsSync(script)) {
    return [process.execPath, resolve(script)]
  }
  return [process.execPath]
}

/** The nearest folder at or above `file` that holds a package.json, if any. */
function packageFolder(file: string): string | undefined {
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  return undefined
}

/**
 * The real paths that make up this program: itself; when it is a script, the runtime, the script and its
 * package folder; and the installer's link `~/.local/bin/stellarator` with what it points to, when there.
 */
export function selfFiles(o: { self?: string[]; userHome?: string } = {}): string[] {
  const [program, script] = o.self ?? selfCommand()
  const files = new Set<string>()
  if (program) files.add(realOr(resolve(program)))
  if (script) {
    const path = realOr(resolve(script))
    files.add(path)
    const pkg = packageFolder(path)
    if (pkg) files.add(pkg)
  }
  const link = join(o.userHome ?? homedir(), '.local', 'bin', 'stellarator')
  if (existsSync(link)) {
    files.add(join(realOr(resolve(dirname(link))), basename(link)))
    files.add(realOr(resolve(link)))
  }
  return [...files]
}

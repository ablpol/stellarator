import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic } from './session.js'

/** The outside sources (URLs, files) this session read, kept in `<sessionDir>/sources.json`. */
export async function openSources(
  sessionDir: string,
): Promise<{ readonly list: readonly string[]; add(source: string): Promise<void> }> {
  const file = join(sessionDir, 'sources.json')
  const list: string[] = []
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(parsed) || !parsed.every((s) => typeof s === 'string')) {
      throw new Error('not a list of strings')
    }
    list.push(...parsed)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`Could not read ${file}: ${(error as Error).message}`, { cause: error })
    }
  }
  return {
    list,
    async add(source) {
      if (list.includes(source)) return
      await writeAtomic(file, JSON.stringify([...list, source]))
      list.push(source)
    },
  }
}

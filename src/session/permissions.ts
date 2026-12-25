import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { chmod, mkdir, open, rm, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { writeAtomic } from './session.js'

export interface Remembered {
  hosts: readonly string[]
  commands: readonly string[]
  writes: readonly string[]
  reads: readonly string[]
  /** Folders added to this project's reach, as absolute paths. */
  folders: readonly string[]
}

/**
 * The git repository Stellarator trusts in a project: the real path of its `.git` (a folder or a gitfile) and that
 * entry's identity, so one deleted and made again in its place is not it. Kept per project, where commands cannot
 * write, so no session trusts a .git a sandboxed command made.
 */
export interface RepoTrust {
  path: string
  dev: number
  ino: number
  /** The entry's birth time in ms, 0 where the filesystem does not keep one. */
  birth: number
  /** For a `.git` that is a file (a pointer to the git dir): the sha256 of its content. */
  hash?: string
  /**
   * For a `.git` that is a link: the path the link lies at. `path` and the identity are then those of the entry
   * it led to, which is what is trusted and what git is given: a command can replace the link, not that entry.
   */
  at?: string
}

export interface Permissions {
  readonly remembered: Readonly<Remembered>
  /** The repo trusted here: undefined before the first look in the project, null when there was none. */
  readonly repo: RepoTrust | null | undefined
  /** Whether the person trusts this folder: undefined before they answered, false when the file is unreadable. */
  readonly trusted: boolean | undefined
  /** Records the answer, keeping everything else in the file. Rejects, saying why, when the file is unreadable. */
  setTrusted(value: boolean): Promise<void>
  /** Records the model new sessions here start with (`storedModel`), or with undefined forgets it. As `setTrusted`. */
  setModel(model: string | undefined): Promise<void>
  /**
   * Records the repo trusted here. With `first`, only when nothing is recorded yet (the first look), and the
   * record as it stands is returned: two sessions looking at once agree on one.
   */
  setRepo(repo: RepoTrust | null, o?: { first?: boolean }): Promise<RepoTrust | null>
  add(kind: keyof Remembered, value: string): Promise<void>
  /** Forgets one answer, so its request asks again; one not remembered changes nothing. */
  remove(kind: keyof Remembered, value: string): Promise<void>
}

const fileSchema = z.object({
  project: z.string(),
  hosts: z.array(z.string()),
  commands: z.array(z.string()),
  writes: z.array(z.string()),
  reads: z.array(z.string()),
  // Any array: one bad entry must not make the file unreadable; the reader keeps the absolute paths.
  folders: z.array(z.unknown()).optional(),
  trusted: z.boolean().optional(),
  // As `folders`: one of another type is no model, and no reason to refuse the file.
  model: z.string().optional().catch(undefined),
  repo: z
    .object({
      path: z.string(),
      dev: z.number(),
      ino: z.number(),
      birth: z.number(),
      hash: z.string().optional(),
      at: z.string().optional(),
    })
    .nullable()
    .optional(),
})

const EMPTY: Remembered = { hosts: [], commands: [], writes: [], reads: [], folders: [] }

const absolutes = (list: readonly unknown[] | undefined): string[] =>
  (list ?? []).filter((v): v is string => typeof v === 'string' && isAbsolute(v))

/** A project's file as it is now, read without opening it for writing; null when missing or unreadable. */
const stored = (home: string, project: string): z.infer<typeof fileSchema> | null => {
  try {
    return fileSchema.parse(JSON.parse(readFileSync(fileOf(home, project), 'utf8')))
  } catch {
    return null
  }
}

/** The folders added in a project, read without opening the file for writing; none for a missing or unreadable file. */
export const storedFolders = (home: string, project: string): string[] =>
  absolutes(stored(home, project)?.folders)

/** The project's recorded trust, read without opening the file for writing; undefined when none can be read. */
export const storedTrusted = (home: string, project: string): boolean | undefined =>
  stored(home, project)?.trusted

/** The model new sessions in the project start with, ahead of config.json's; undefined when none is set. */
export const storedModel = (home: string, project: string): string | undefined =>
  stored(home, project)?.model

const fileOf = (home: string, project: string): string =>
  join(
    home,
    'permissions',
    `${createHash('sha256').update(project).digest('hex').slice(0, 16)}.json`,
  )

/** A change takes milliseconds: a lock this old was left by a process that died holding it. */
const LOCK_STALE_MS = 10_000

/**
 * What the person answered "always" to in this project, in `<home>/permissions/<hash of project>.json`. The file
 * is the truth: other sessions and processes of the project change it, so it is read again whenever it changed
 * (a stat per look), and each change writes the file as it is just then plus or minus that one answer. A
 * forgotten answer is not brought back by another holder's memory.
 */
export async function openPermissions(home: string, project: string): Promise<Permissions> {
  const dir = join(home, 'permissions')
  const file = fileOf(home, project)
  let remembered: Remembered = EMPTY
  let repo: RepoTrust | null | undefined
  let trusted: boolean | undefined
  let model: string | undefined
  // Which file `remembered` was read from: a rename (every write) gives a new inode and times.
  let seen = ''
  const fail = (error: unknown): never => {
    throw new Error(`Could not read ${file} (fix or delete it): ${(error as Error).message}`, {
      cause: error,
    })
  }
  // Reads the file again when it is not the one last read; none (yet, or deleted) is nothing remembered.
  const load = (): void => {
    let key = 'none'
    try {
      const found = statSync(file, { bigint: true })
      key = `${found.ino}:${found.mtimeNs}:${found.ctimeNs}:${found.size}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') fail(error)
    }
    if (key === seen) return
    let next: Remembered = EMPTY
    let nextRepo: RepoTrust | null | undefined
    let nextTrusted: boolean | undefined
    let nextModel: string | undefined
    if (key !== 'none') {
      try {
        const saved = fileSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
        next = {
          hosts: saved.hosts,
          commands: saved.commands,
          writes: saved.writes,
          reads: saved.reads,
          folders: absolutes(saved.folders),
        }
        nextRepo = saved.repo
        nextTrusted = saved.trusted
        nextModel = saved.model
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') fail(error)
      }
    }
    remembered = next
    repo = nextRepo
    trusted = nextTrusted
    model = nextModel
    seen = key
  }
  const save = async (): Promise<void> => {
    try {
      await writeAtomic(
        file,
        JSON.stringify(
          {
            project,
            ...remembered,
            ...(repo !== undefined && { repo }),
            ...(trusted !== undefined && { trusted }),
            ...(model !== undefined && { model }),
          },
          null,
          2,
        ),
      )
    } finally {
      // Read again next time: what was written, or, when writing failed, what the file still says.
      seen = ''
    }
  }
  /**
   * Runs one change with `<file>.lock` held, so two processes each re-read and write the file in turn and
   * neither loses the other's answer. A lock older than LOCK_STALE_MS was left by a process that died holding it.
   */
  const locked = async (change: () => Promise<void>): Promise<void> => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
    const lock = `${file}.lock`
    for (;;) {
      try {
        await (await open(lock, 'wx', 0o600)).close()
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const held = await stat(lock).catch(() => null)
      if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) await rm(lock, { force: true })
      else await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 10))
    }
    try {
      // Read under the lock: the file as the last holder left it.
      seen = ''
      load()
      await change()
    } finally {
      await rm(lock, { force: true })
    }
  }
  load()
  return {
    get remembered() {
      // An unreadable file remembers nothing, so every request asks; add and remove say why.
      try {
        load()
      } catch {
        return EMPTY
      }
      return remembered
    },
    get trusted() {
      // An unreadable file trusts nothing; setTrusted says why.
      try {
        load()
      } catch {
        return false
      }
      return trusted
    },
    async setTrusted(value) {
      await locked(async () => {
        trusted = value
        await save()
      })
    },
    async setModel(value) {
      await locked(async () => {
        model = value
        await save()
      })
    },
    get repo() {
      // An unreadable file trusts no repo; setRepo says why.
      try {
        load()
      } catch {
        return null
      }
      return repo
    },
    async setRepo(value, o) {
      let kept: RepoTrust | null = value
      await locked(async () => {
        if (o?.first && repo !== undefined) {
          kept = repo
          return
        }
        repo = value
        await save()
      })
      return kept
    },
    add(kind, value) {
      return locked(async () => {
        if (remembered[kind].includes(value)) return
        remembered = { ...remembered, [kind]: [...remembered[kind], value] }
        await save()
      })
    },
    async remove(kind, value) {
      // Not remembered now: nothing to forget, and no folder or lock is made for it.
      load()
      if (!remembered[kind].includes(value)) return
      await locked(async () => {
        if (!remembered[kind].includes(value)) return
        remembered = { ...remembered, [kind]: remembered[kind].filter((v) => v !== value) }
        await save()
      })
    },
  }
}

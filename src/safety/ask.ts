import { inert } from '../tui/text.js'
import { tilde as tildeOf } from './sandbox.js'

/** One thing a command needs that the sandbox refuses. */
export interface AskRequest {
  /** Stable within a session; the same need asked twice has the same id. */
  id: string
  kind:
    | 'write_outside'
    | 'network_host'
    | 'unsandboxed'
    | 'read_secret'
    | 'mcp_server'
    | 'person_files'
    | 'git_repo'
  /** One sentence in plain words: what is being asked. */
  title: string
  /** The rule that held it, as `network: this host is not in this project's list`: ctrl+o on the card says it first. */
  rule?: string
  /** The exact command, with control characters, non-ASCII and long runs of spaces escaped for display. */
  command?: string
  /** The path or host the need is about. */
  target?: string
  /**
   * On a `read_secret`: a secret file inside the project ('folder'), one outside it ('outside'), or a file with
   * other names (hard links) that may be where credentials are kept ('linked').
   */
  secret?: 'folder' | 'outside' | 'linked'
  /** On a `read_secret` of a folder's file: its path within that folder, escaped, as a line names it. */
  inFolder?: string
  /**
   * On an `unsandboxed`: a permission the person gave "always" covers this command, or would with plain words
   * after its prefix, and why it does not apply now.
   */
  lapsed?: string
  /** On an `unsandboxed` command that names Stellarator: answered at this terminal only, never from another device. */
  atMachine?: true
  /**
   * On a `write_outside` or an outside `read_secret`: the folder `/add-dir` would take to make this path inside,
   * escaped; absent when none can be added.
   */
  addDir?: string
  /**
   * What the answer depends on besides the title (the prefix "always" remembers, each file a command may change),
   * one line each: a card shows them on rows of their own, never cut into the title.
   */
  details?: readonly string[]
  /** Outside content this session has read (web pages, MCP results, files from outside the project); empty when none. */
  sources: readonly string[]
  /** The answers offered. 'always' is absent where the design forbids remembering. */
  options: readonly ('once' | 'always' | 'no')[]
  /** The race's line that asks, by its number: what is said on the card is for it, not for the agent here. */
  line?: number
  /** Given to Auto only, for a yes the person gives after its refusal (`/allow`); never drawn, never sent. */
  later?: Later
}

/** What a yes given after a refusal needs, read again at each call. */
export interface Later {
  /** `AskRequest.sources` as they are now. */
  sources(): readonly string[]
  /**
   * What the answer depends on, as it stands now: what the card shows, the outside content read, and the files
   * behind the request. A yes counts only while it is the same.
   */
  now(): string
  /** Keeps an "always", as one answered on a card is kept; absent where the answer itself has to reach the guard. */
  always?(): Promise<void>
}

export type AskAnswer = 'once' | 'always' | 'no'

export interface Asker {
  /** Resolves with the person's answer; rejects with the signal's reason when the run is aborted. */
  ask(request: AskRequest, signal: AbortSignal): Promise<AskAnswer>
  /**
   * For a request this asker just answered "no" in the person's place: what the model is told instead of "The
   * person did not allow ...", given once. Undefined for a no that was the person's (or a flag's).
   */
  refusal?(id: string): { message: string; hint: string } | undefined
  /** Auto answers in the person's place now: a crossing it let through is not told as theirs. */
  readonly auto?: boolean
  /** The yes this asker just gave to a request in Auto was the person's own, given after a refusal; read once. */
  permitted?(id: string): boolean
  /** Told of a refusal no asker is asked about (a key store, a `.git` folder, Stellarator's own), so it can be shown. */
  refused?(what: 'read' | 'write', path: string, why: string): void
}

/** Headless: every request is answered 'no' unless a flag allowed its kind. Piece 2 provides it. */
export function headlessAsker(allowed: ReadonlySet<AskRequest['kind']>): Asker {
  return {
    async ask(request, signal) {
      signal.throwIfAborted()
      return allowed.has(request.kind) && request.options.includes('once') ? 'once' : 'no'
    },
  }
}

/** One line of what Auto did in the person's place: allowed (`ok`) or refused, and, for a refusal, what to do. */
export interface AutoEntry {
  ok: boolean
  title: string
  lines: string[]
}

/** An Auto entry as text, as `-p` prints it on stderr and plain mode in its transcript: the title marked `auto`. */
export function autoText(entry: AutoEntry): string {
  return [
    `${entry.ok ? '✓ auto' : '▲ auto refused'} · ${inert(entry.title)}`,
    ...entry.lines.map((line) => `  ${inert(line)}`),
  ].join('\n')
}

/**
 * Auto: nothing asks. It answers "once" where that only widens what the sandbox already holds (a public site, a
 * `.env` of the folder, files with uncommitted work, whose copies are kept) and "no" to everything else, and shows
 * each answer. A kind in `allowed` (`--allow`) is answered as `headlessAsker` answers it, with no line. For a
 * `script` (`-p`) a refusal's lines name no key and no command of the interface.
 */
export function autoAsker(o: {
  allowed?: ReadonlySet<AskRequest['kind']>
  home: string
  script?: boolean
  /** Plain mode, which has no keys: a refusal names the command alone. */
  plain?: boolean
  /** `refused`: the request a refusal answered, where a card could have allowed it. */
  show(entry: AutoEntry, refused?: AskRequest): void
}): Asker {
  const flags = o.allowed && headlessAsker(o.allowed)
  const tilde = (path: string) => tildeOf(path, o.home)
  /** The last line of a refusal: what the person can do instead, the interface's ways left out for a script. */
  const todo = (yourself?: string, script?: string): string[] => {
    if (o.script) return script === undefined ? [] : [script]
    return [
      [o.plain ? '/allow to allow it' : '/allow or ctrl+t to allow it', yourself]
        .filter(Boolean)
        .join(' · or '),
    ]
  }
  const sites = new Set<string>()
  const refusals = new Map<string, { message: string; hint: string }>()

  const allowed = (request: AskRequest): string | undefined => {
    const n = request.details?.length ?? 0
    if (request.kind === 'network_host' && request.options.includes('once')) {
      return `reach ${request.target ?? ''}`
    }
    if (request.kind === 'read_secret' && request.secret === 'folder') {
      return `read ${request.inFolder ?? tilde(request.target ?? '')}`
    }
    if (request.kind === 'person_files') {
      return `a command may change ${n} ${n === 1 ? 'file that holds' : 'files that hold'} your uncommitted work (copies kept; /rewind puts them back)`
    }
    return undefined
  }

  /** The refusal's title, its lines and the hint the model is given. */
  const refused = (request: AskRequest): { title: string; lines: string[]; hint: string } => {
    const target = tilde(request.target ?? '')
    const can = o.script
      ? 'in Ask the person is asked'
      : 'the person can allow it, and tells you then'
    const ask = `Work without it; ${can}.`
    switch (request.kind) {
      case 'network_host':
        return {
          title: `reach ${request.target ?? ''}`,
          lines: ['It is an address on this machine or its network.', ...todo()],
          hint: ask,
        }
      case 'read_secret':
        return {
          title: `read ${target}`,
          lines: [
            request.secret === 'linked'
              ? 'It has other names that may be where keys and passwords are kept.'
              : 'It may hold secrets, and is outside this folder and the folders you added.',
            ...todo(),
          ],
          hint: ask,
        }
      case 'unsandboxed': {
        const prefix = request.lapsed?.match(
          /^a permission you gave covers "(.+)" followed by plain words only$/,
        )?.[1]
        return {
          title: request.command ?? request.title,
          lines: [
            request.lapsed
              ? `A permission you gave does not apply now: ${request.lapsed}.`
              : 'It would run outside the sandbox, and nothing you allowed always covers it.',
            ...todo('run a command yourself with !'),
          ],
          hint: prefix
            ? `A permission you gave covers \`${prefix}\` followed by plain words only: try it without options.`
            : `Do the work inside the sandbox; ${can}, or runs a command themselves.`,
        }
      }
      case 'write_outside':
        return {
          title: `write ${target}`,
          lines: [
            'It is outside this folder and the folders you added.',
            ...(request.addDir === undefined
              ? todo()
              : todo(
                  `add its folder: /add-dir ${tilde(request.addDir)}`,
                  `add its folder: --add-dir ${tilde(request.addDir)}`,
                )),
          ],
          hint:
            request.addDir === undefined
              ? `Write inside this folder or the folders added; ${can}.`
              : `Write inside this folder or the folders added, or ask the person to add ${tilde(request.addDir)} with ${o.script ? '--add-dir' : '/add-dir'}.`,
        }
      case 'git_repo':
        return {
          title: `trust the git repository at ${target}`,
          lines: ['It was not here when Stellarator first looked.', ...todo()],
          hint: `git does not run on it; ${can}.`,
        }
      default:
        return { title: request.title, lines: todo(), hint: ask }
    }
  }

  return {
    auto: true,
    async ask(request, signal) {
      signal.throwIfAborted()
      refusals.delete(request.id)
      if (flags && o.allowed?.has(request.kind)) return flags.ask(request, signal)
      const title = allowed(request)
      if (title !== undefined && request.options.includes('once')) {
        // A site is shown once for the life of the asker, however often it is reached.
        if (request.kind !== 'network_host' || !sites.has(title))
          o.show({ ok: true, title, lines: [] })
        if (request.kind === 'network_host') sites.add(title)
        return 'once'
      }
      const entry = refused(request)
      refusals.set(request.id, {
        message: entry.lines[0] ?? 'Auto does not allow it.',
        hint: entry.hint,
      })
      o.show({ ok: false, title: entry.title, lines: entry.lines }, request)
      return 'no'
    },
    // Read once: a later no for the same request (an abort, another asker) is never given these words.
    refusal(id) {
      const words = refusals.get(id)
      refusals.delete(id)
      return words
    },
    refused(what, path, why) {
      o.show({
        ok: false,
        title: `${what} ${tilde(path)}`,
        lines: [
          what === 'read'
            ? 'Keys and passwords are kept there. No mode but Full access reads it.'
            : `It is ${why}. No mode but Full access changes it.`,
        ],
      })
    },
  }
}

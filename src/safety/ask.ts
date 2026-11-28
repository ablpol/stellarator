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
  /** The exact command, with control characters, non-ASCII and long runs of spaces escaped for display. */
  command?: string
  /** The path or host the need is about. */
  target?: string
  /**
   * What the answer depends on besides the title (the prefix "always" remembers, each file a command may change),
   * one line each: a card shows them on rows of their own, never cut into the title.
   */
  details?: readonly string[]
  /** Outside content this session has read (web pages, MCP results, files from outside the project); empty when none. */
  sources: readonly string[]
  /** The answers offered. 'always' is absent where the design forbids remembering. */
  options: readonly ('once' | 'always' | 'no')[]
}

export type AskAnswer = 'once' | 'always' | 'no'

export interface Asker {
  /** Resolves with the person's answer; rejects with the signal's reason when the run is aborted. */
  ask(request: AskRequest, signal: AbortSignal): Promise<AskAnswer>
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

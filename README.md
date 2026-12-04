# Stellarator

[![Test](https://github.com/ablpol/stellarator/actions/workflows/test.yml/badge.svg)](https://github.com/ablpol/stellarator/actions/workflows/test.yml)

An open-source coding agent for your terminal, from [Polytrope](https://polytrope.ai). It reads
your project, runs commands, edits files and answers. Every command it runs is held by an
operating-system sandbox, and it asks before it steps outside.

## What it does

- **Sandboxed by default.** Commands run under bubblewrap on Linux and Seatbelt on macOS. They can
  write only in your project and the temporary folders, and reach only package registries and the
  hosts you allowed. Anything else shows a card: `y` once, `a` always for this project, `n` no.
- **Your uncommitted work is read-only to commands.** In a git project a command cannot change or
  delete a file that holds work you have not committed; the agent edits it with its own tool, or
  asks you.
- **Plan mode is enforced, not advised.** With `/plan` the project is mounted read-only, so the
  agent can investigate and propose but cannot change a file.
- **Rewind, with an undo.** `esc esc` takes the conversation and the files back to an earlier turn.
  `/diff` shows what the session changed, without git.
- **Any model.** Anthropic, any OpenAI-compatible endpoint, or a Polytrope account.
- **Scriptable.** `stellarator -p "<prompt>"` runs one turn with a budget, a time limit and JSON
  output, for scripts and CI.

## Install

```sh
curl -fsSL https://polytrope.ai/install.sh | bash
```

or `npm install -g stellarator`. Both install the latest
[release](https://github.com/ablpol/stellarator/releases), for Linux (x64, arm64; glibc and musl)
and macOS (x64, arm64). Until the first release is published, build it from source:

```sh
git clone https://github.com/ablpol/stellarator && cd stellarator
bun install --frozen-lockfile
bun run build
node dist/cli.js --version
```

That needs [Bun](https://bun.sh) 1.4 and Node 24. On Linux the sandbox needs bubblewrap
(`sudo apt-get install bubblewrap`); `stellarator doctor` says what is missing and how to fix it.

## Use

```sh
stellarator login                  # sign in to Polytrope; or bring a key: export ANTHROPIC_API_KEY=...

cd your-project
stellarator                        # the interface; a first start with neither opens the sign-in
stellarator -p "why does the login test fail?" --budget 0.50
stellarator --demo                 # the interface on a scripted model: no key, nothing leaves the machine
stellarator doctor                 # checks the sandbox, the key and the terminal
```

In the interface, `/help` lists every command and `?` on an empty input lists every key.
`stellarator --help` lists the options.

### Models

| `--model` | Key | Notes |
| --- | --- | --- |
| `anthropic/<model>` | `ANTHROPIC_API_KEY` | The default with the key set: `anthropic/claude-haiku-5-5`. |
| `openai-chat/<model>` | `OPENAI_API_KEY` | Any OpenAI-compatible `/chat/completions` endpoint: pass `--base-url`. At OpenRouter's address `--effort` and `--budget` hold too, and the prompt is cached. |
| `polytrope/<model id>` | `stellarator login` | Runs on your Polytrope balance; `stellarator models` lists them. The default signed in with no `ANTHROPIC_API_KEY`: `polytrope/anthropic/claude-haiku-5.5`. |

Without `--model` the model follows the credential you have: a key wins, then the sign-in. A key is
only ever sent to its own provider's address.

### Project instructions

Stellarator reads `AGENTS.md` (or else `CLAUDE.md`) from each folder between the git root and the
folder you started it in, and your own `~/.stellarator/AGENTS.md`.

## Documentation

- [How the code is laid out](docs/architecture.md): one turn from start to end, and what each file holds.
- [The interface](docs/interface.md): the sandbox cards, plan mode, keys, sessions, rewind, jobs.
- [Polytrope](docs/polytrope.md): signing in, running on your balance, talking to your hosted agents.
- [Security](SECURITY.md): exactly what the sandbox protects and what it does not, and how to
  report a problem.
- [Releasing](release/README.md): how the binaries and npm packages are built and published.

## Status

Version 0.1, before its first release.

- **macOS is new.** The test suite passes on GitHub's Mac runners with the sandbox required, but
  nobody has used it day to day on a Mac yet. A background process that leaves its process group is
  not stopped with its command there ([SECURITY.md](SECURITY.md)). Where the sandbox cannot start,
  every command asks first.
- **No benchmark results yet.** None has been run, so this page claims no ranking.
- Windows is not supported.

## Layout

The short version; [docs/architecture.md](docs/architecture.md) maps every file.

| Path | What |
| --- | --- |
| `src/engine` | The agent loop, the same one that runs Polytrope's hosted agents. |
| `src/providers` | Anthropic, OpenAI-compatible and Polytrope adapters. |
| `src/tools` | The five tools: `bash`, `bash_output`, `read`, `edit`, `write`. |
| `src/safety` | The sandbox, its network proxy, permissions and redaction. |
| `src/session` | A folder per session: conversation, events, file history. |
| `src/tui` | The interface. |
| `release` | The build, the installer and the npm packaging. |

## Contributing

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Please report a
security problem privately, as [SECURITY.md](SECURITY.md) says.

## License

[Apache License 2.0](LICENSE).

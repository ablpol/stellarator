# Stellarator

[![Test](https://github.com/ablpol/stellarator/actions/workflows/test.yml/badge.svg)](https://github.com/ablpol/stellarator/actions/workflows/test.yml)

An open-source coding agent for your terminal, from [Polytrope](https://polytrope.ai). It reads
your project, runs commands, edits files and answers. Every command it runs is held by an
operating-system sandbox. It asks before it steps outside, or, in Auto, works without asking and stays
inside.

## What it does

- **Sandboxed by default.** Commands run under bubblewrap on Linux and Seatbelt on macOS. They can
  write only in your project, the folders you added and the temporary folders. In Ask they reach only
  package registries and the hosts you allowed, and anything else shows a card: `y` once, `a` always
  for this project, `n` no. In Auto nothing asks: any site is reached and the folder's `.env` files are
  read, and what would step outside the sandbox is refused and shown. Full access turns the sandbox off.
- **Your uncommitted work is read-only to commands.** In a git project a command cannot change or
  delete a file that holds work you have not committed; the agent edits it with its own tool, or
  asks you.
- **Plan mode is enforced, not advised.** With `/plan` the project is mounted read-only, so the
  agent can investigate and propose but cannot change a file.
- **Rewind, with an undo.** `esc esc` takes the conversation and the files back to an earlier turn.
  `/diff` shows what the session changed, without git.
- **Any model.** A Polytrope account, or a key for any provider or compatible address.
- **Scriptable.** `stellarator -p "<prompt>"` runs one turn with a budget, a time limit and JSON
  output, for scripts and CI.

## Install

```sh
curl -fsSL https://polytrope.ai/install.sh | bash
```

It installs the latest [release](https://github.com/ablpol/stellarator/releases), for Linux (x64,
arm64; glibc and musl) and macOS (x64, arm64). To build it from source:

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
cd your-project
stellarator                        # the first start asks how to run models, then a model, a theme and a mode
stellarator -p "why does the login test fail?" --budget 0.50
stellarator --demo                 # the interface on a scripted model: no key, nothing leaves the machine
stellarator doctor                 # checks the sandbox, the key and the terminal
stellarator machine setup          # pairs this machine with your devices: reach its sessions from the Polytrope app
stellarator machine status         # whether the service runs and is online, its folders, model access
```

[docs/machines.md](docs/machines.md) says what your other devices can and cannot do.

In the interface, `/help` lists every command and `?` on an empty input lists every key.
`stellarator --help` lists the options.

### Models

| `--model` | Key | Notes |
| --- | --- | --- |
| `anthropic/<model>` | `ANTHROPIC_API_KEY` | The default with the key set: `anthropic/claude-haiku-5-5`. |
| `openai/<model>` | `OPENAI_API_KEY` | OpenAI, at its own address; not while `OPENAI_BASE_URL` names another, whose key it then is. Starts on `gpt-6.2-sol`, OpenAI's own recommendation, not measured here. |
| `openrouter/<model>` | `OPENROUTER_API_KEY` | OpenRouter, at its own address: `--effort` and `--budget` hold, and the prompt is cached. Starts on `anthropic/claude-haiku-5.5`. |
| `gemini/<model>` | `GEMINI_API_KEY` | Google Gemini, through its OpenAI-compatible address. Starts on `gemini-4-hydrogen`, Google's own description, not measured here. |
| `openai-chat/<model>` | `OPENAI_API_KEY` | Any other OpenAI-compatible `/chat/completions` endpoint: pass `--base-url`, or save its address with `stellarator login key openai-chat <address>`. At OpenRouter's address `--effort` and `--budget` hold too, and the prompt is cached. |
| `polytrope/<model id>` | `stellarator login` | Runs on your Polytrope balance; `stellarator models` lists them. The default signed in with no `ANTHROPIC_API_KEY`: `polytrope/anthropic/claude-haiku-5.5`. |

Without `--model` a new session uses the model you picked last; before any pick, it follows the
credential you have. A key is only ever sent to its own provider's address.

A key in the environment is used with no setup. `stellarator login key <provider>` saves one: it
reads the key from stdin, tries it with one request to its provider, and keeps it in the system
keychain (else a file only you can read); [SECURITY.md](SECURITY.md) says what that does and does not
protect. The first start of the interface asks how to run models, then a model, a theme and a mode, and
`/config` changes them later; someone who already used Stellarator sees that welcome once.

### Modes

- **Ask**, the default: what would step outside the sandbox shows a card first.
- **Auto**: nothing asks. Any site is reached and the folder's `.env` files are read; what would step
  outside the sandbox is refused and shown, and `/allow` lets you allow it afterwards. `shift+tab` switches
  between Ask and Auto.
- **Full access**: the sandbox is off, and commands run with your rights. Only by name
  (`/permissions full`, `--mode full`), in a folder you trust (with `-p` or piped input, a folder never answered is treated as trusted for that run); never the default, never remembered.

[SECURITY.md](SECURITY.md#modes) says what each one protects and what it does not.

### Any folder

Stellarator starts in any folder, your home folder too. A folder that is or holds your home folder,
holds a place where keys are kept, or holds more than 200 git repositories is read-only to commands while the sandbox runs;
`/add-dir <folder>` (or `--add-dir`) lets commands and edits work in a folder of your own. The
interface asks once, at the first start in a folder, whether you trust it.

### Project instructions

Stellarator reads `AGENTS.md` (or else `CLAUDE.md`) from each folder between the git root and the
folder you started it in once you trust that folder (with `-p`, unless it was answered "No"), and
always your own `~/.stellarator/AGENTS.md`.

## Documentation

- [How the code is laid out](docs/architecture.md): one turn from start to end, and what each file holds.
- [The interface](docs/interface.md): the sandbox cards, plan mode, keys, sessions, rewind, jobs.
- [Polytrope](docs/polytrope.md): signing in, running on your balance, talking to your hosted agents.
- [Machines](docs/machines.md): reaching your sessions from your other devices, and removing them.
- [Security](SECURITY.md): exactly what the sandbox protects and what it does not, and how to
  report a problem.
- [Releasing](release/README.md): how the binaries and npm packages are built and published.

## Status

Version 0.2.0.

- **macOS is new.** The test suite passes on GitHub's Mac runners with the sandbox required, but
  nobody has used it day to day on a Mac yet. A background process that leaves its process group is
  not stopped with its command there ([SECURITY.md](SECURITY.md)). Where the sandbox cannot start,
  every command asks first.
- **No published benchmark results yet**, so this page claims no ranking.
- Windows is not supported. WSL 2 runs the Linux build, but nobody has run the test suite there yet;
  `stellarator machine` included.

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
| `src/machines` | The sealed protocol between your devices. |
| `src/machine-service` | `stellarator machine` and its service. |
| `release` | The build, the installer and the npm packaging. |

## Contributing

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Please report a
security problem privately, as [SECURITY.md](SECURITY.md) says.

## License

[Apache License 2.0](LICENSE).

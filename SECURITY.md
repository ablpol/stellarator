# Security

What Stellarator protects you from, what it does not, and how to tell us about a problem.

## Contents

- [Reporting a problem](#reporting-a-problem)
- [The short version](#the-short-version)
- [What is protected](#what-is-protected)
  - [The programs Stellarator starts](#the-programs-stellarator-starts)
  - [The git Stellarator runs](#the-git-stellarator-runs)
  - [Writing](#writing)
  - [Reading credentials](#reading-credentials)
  - [The sessions folder](#the-sessions-folder)
  - [Your keys](#your-keys)
  - [Logs on disk](#logs-on-disk)
  - [Sockets and the kernel](#sockets-and-the-kernel)
  - [The network](#the-network)
  - [Stepping outside](#stepping-outside)
  - [Provenance](#provenance)
  - [Your `.env` files](#your-env-files)
  - [Your uncommitted work](#your-uncommitted-work)
  - [Headless runs](#headless-runs)
  - [No silent fallback](#no-silent-fallback)
  - [Plan mode](#plan-mode)
- [What is not protected](#what-is-not-protected)
- [What the tests prove, and where](#what-the-tests-prove-and-where)

## Reporting a problem

Please report a security problem privately, not in a public issue:
[report a vulnerability](https://github.com/ablpol/stellarator/security/advisories/new) (GitHub's private
vulnerability reporting). Say what you ran, on which system, and what happened.

## The short version

Every command the agent runs is held by the operating system, not by a list of bad words: on Linux by
bubblewrap, on macOS by Seatbelt (`sandbox-exec`, *unproven on macOS*). This is on by default. A command may change files only in the
folder you started Stellarator in, its own cache folder and the temporary folders. It cannot read the credential
places listed below: hiding is a list, so a credential kept anywhere else is readable. On Linux it cannot see other
programs, Stellarator included. It reaches the network only through Stellarator's own proxy, which lets it reach
package registries and the hosts you allowed for this project. When a command needs more, you are asked first.

**macOS was first run on 2026-11-28**, by this repository's CI, which now runs the whole suite on a Mac with the
sandbox required (see "What the tests prove, and where"). The marks *(unproven on macOS)* below were written before
that run and have not each been matched to a test since: read a marked claim as unproven until its mark is gone.
No person has used Stellarator day to day on a Mac yet. Where the macOS profile does not compile, the sandbox is
unavailable and every command asks: that much fails closed.

`--no-sandbox` turns all of this off. It is meant for throwaway containers and CI, where the container is the
boundary.

## What is protected

### The programs Stellarator starts

**The programs Stellarator starts.** Every program Stellarator itself runs outside the sandbox comes only from
`/usr/bin`, `/bin`, `/usr/sbin`, `/sbin` and `/usr/local/bin` (macOS: `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`,
`/opt/homebrew/bin`, *unproven on macOS*), never through your `PATH`: `bwrap`, `nsenter`, `setsid`, the `bash` that gathers the
machine's facts for the system prompt and runs a command you let run outside the sandbox or a `!command` you type,
`git` (below), the clipboard tools, the `sh` that starts `$EDITOR`, and on macOS `ioreg` and `ps` *(unproven on macOS)*;
the keychain's `security` *(unproven on macOS)* and `secret-tool` are run by their path in `/usr/bin`. None of them
gets a secret variable (your provider keys) in its environment, and none gets an `LD_PRELOAD` or a load path into
the project (below). Without a system `git`, nothing of yours is held, and each command's result says so.
Where bubblewrap lives elsewhere (NixOS: `/run/current-system/sw/bin`) the sandbox is unavailable and every command
asks. A command you let run outside the sandbox gets no `LD_PRELOAD`, `BASH_ENV` or `ENV`, and its `PATH`, `LD_LIBRARY_PATH`,
`PYTHONPATH`, `NODE_PATH`, `PERL5LIB`, `RUBYLIB` and `GEM_PATH` lose every relative or empty entry and every folder
inside the project, `/tmp` or the temporary folder (where commands may write it), so a program or library a
sandboxed command planted there is never run or loaded in place of your own (`git` in an approved `git push`). A
remembered prefix applies only when its program, as that `PATH` finds it, has a real path outside those folders: a
link in a `PATH` folder into the project (`npm link`, `~/bin/x -> project/x`) makes it ask. What remains: a tool you
keep only in such a folder (a project's `.venv/bin`) is not found by outside commands; a folder inside Stellarator's
cache is not left out; other ways a program loads code from the project are not filtered (`NODE_OPTIONS`,
`RUBYOPT`, `PERL5OPT`, a project's own configuration files, a program outside those folders that runs what the
project tells it to).

A `!command` you type is yours and runs outside the sandbox as you typed it, in plan mode too: with the system's
`bash`, no secret variable, and your `PATH` without relative or empty entries and without folders inside the
project, `/tmp` or the temporary folder. Run a project's tool by its path (`.venv/bin/pytest`) or activate the venv
inside the command. `ctrl+g` looks up `$VISUAL` or `$EDITOR` the same way.

### The git Stellarator runs

**The git Stellarator runs.** The hands-off guard's `git status` (below), the `@` finder, `/diff`, `/rewind` and
`/review` run `git` outside the sandbox. Every such `git` takes no lock, runs no file-watcher (`core.fsmonitor`),
hook or submodule walk, uses no transport at all (so no lazy fetch of a partial clone's missing objects), and no
credential helper, askpass, ssh command, editor or external diff. Every filter and diff driver its config names is
turned off, so a `.gitattributes` a command writes cannot make git run one on any file (your own `git-lfs`
included; with its filter off, an LFS file may read as changed, and is then held). It is told which repository to
read (`--git-dir`, `--work-tree`), so it never looks for another:
- Which repository that is, is decided once per project, at the first look, and kept in Stellarator's
  `permissions` folder (out of commands' reach) by the `.git` entry's real path, device, inode and birth time, and
  for a `.git` file the hash of its content. Where a `.git` lies decides who could have made it, not
  where it leads: a link, or a file that points elsewhere (`gitdir:`), put in a folder is judged like any `.git`
  made in that folder. For a `.git` that is a link, what is trusted, recorded and given to git is the entry the
  link led to when it was trusted, with the folder the link lay in as the work tree. The link itself is not: it
  lies in a folder commands write, and no sandbox can hold a link in place, so a command can move it, replace it
  or keep flipping it. None of that changes which repository is read or takes a file out of the hold; a link you
  point elsewhere yourself is not followed either, until you remove the project's record in `permissions`. A link
  to nothing is no `.git`.
- When the trusted repository is gone or replaced between two commands of a session, the files held at the last
  look stay held, no git runs, each result says so, and a `.git` that is there now is asked about on its card. A
  session started after that has no earlier list to keep.
- A subfolder you start Stellarator in is a project of its own. Its first look does not trust a `.git` that lies
  below a folder Stellarator has already looked at (one above the project, with a record of its own) unless that
  folder trusts the same `.git`: a command of a session there could have made it. It asks like one that appeared
  later, so a repository of yours nested under a folder you ran Stellarator in asks once ("always" records it).
- While the nearest `.git` is not trusted (not answered yet, answered no, or with `-p`), your files are held by the
  repository the nearest folder above trusts, when one does: a `.git` planted in a subfolder of your repository
  takes no file of yours out of the hold. `/review`, `/diff`, `/rewind` and the `@` finder still run no git there.
- A `.git` that appears later, or replaces the recorded one, is not read. In the interface a command that needs
  the guard asks once ("Trust the git repository at ...?": once or always, and in plan mode once or no); an answer
  trusts only the entry the card was about, and one swapped while the card showed is asked about again. With `-p`
  it is never trusted (`--allow` has no such kind).
- It does not ask while a job still runs in any session of the project or of a folder above it, in this
  Stellarator or another: such a job may have started before the `.git` was there, so without the read-only bind
  on it, and could change the repository after you answer. The command's result says so, and the next command
  after those jobs have ended asks. (A job is known by its pid file in its session's folder; on macOS a process
  that leaves its job's process group is not seen: unproven.)
- A `.git` (or its common folder) under `/tmp`, the temporary folder or Stellarator's folder, or inside the project
  anywhere but the project's own `.git`, is never trusted. That holds for the project's own `.git` too when the
  project itself lies under `/tmp`, the temporary folder or Stellarator's folder, which every project's commands
  can write: a project kept there has no git run on it, so nothing of yours is held there. The temporary folder
  counts only where something writes it without asking: not when it is `/`, your home folder or above it, or in a
  dot folder of your home; and when it is the project or above it (`TMPDIR=/scratch/me`, the project in
  `/scratch/me/app`), only on macOS, where another project's sandbox makes it writable *(unproven on macOS)*. On
  Linux no sandbox does, so such a project's `.git` is trusted and its files are held against commands. That is
  all it means: the `write` tool of a session in another project still writes under your temporary folder without
  asking (never in a `.git` folder), so the files of a project you keep there are not out of its reach. If a config file git would read, or a file an `include`
  names (there or not yet, its folder's links followed), lies where commands can write (the project but its own
  `.git`, `/tmp`, the temporary folder, Stellarator's folder), no git runs on that repository, and the reason is
  given. A session folder that is not under Stellarator's `sessions` folder has no record, so no git runs either.
- Where no git runs, the guard holds nothing and says so (each command's result gives the reason, unless the
  folder simply is not in a repository), the `@` finder walks the folder, `/diff` and `/rewind`
  work without git's ignore list, and `/review` refuses with the reason. Every git Stellarator runs outside the
  sandbox is stopped after 5 s (the guard's status and line counts, its read of git's config, the `@` finder,
  `/review`) or 1 s (`/diff`'s and `/rewind`'s ignore list, after the 5 s repository check and config read before it). When the guard's git is stopped, the command runs with
  none of your files held, and says so: on a repository whose `git status` takes longer than 5 s the guard holds
  nothing.
- `/fork` carries the guard's state (the trusted repository, the held files, the agent's writes) into the fork,
  so a fork never trusts a repository the original did not.
- A project that had sessions before this record existed gets it at its next first look, which trusts the `.git`
  there then: one an older session's command planted before the upgrade is trusted that once.

### Writing

**Writing.** On Linux a sandboxed command can write only inside the project folder, `/tmp` and the project's own
cache folder; its `TMPDIR` is `/tmp`, wherever yours points. On macOS it can also write your temporary folder
(`$TMPDIR`), unless that is `/`, your home folder or above it, the project or above it, or a folder inside a dot
folder of your home *(unproven on macOS)*. Stellarator's own folder (`~/.stellarator`, or `STELLARATOR_HOME`), which
holds the permissions you gave, is read-only, and its sessions folder is hidden from commands.

Every `.git` file or folder under the project (the project's own, submodules, linked worktrees, nested
repositories) and every bare repository there is read-only. They are found when each command starts by a walk of
at most 10,000 folders that skips `node_modules`, `target`, `.venv`, `venv`, `__pycache__`, `.tox`, `.next` and
`.gradle`. Each folder from the project down to such a repository is held in place while a command runs, so a
command cannot move it away and put a new repository there. On macOS the project, every folder above it, the
Stellarator folder and its cache, and those folders down to each repository cannot be removed or renamed
*(unproven on macOS; the tests for a folder swap in either direction and for a hard link into `.git` exist and
have not run)*. Not protected: a repository a command creates (it is read-only from the next command on), one past
the walk's limit or in a skipped folder, and hooks or settings kept in the work tree (`core.hooksPath`, such as
husky's `.husky`). A project with more than 200 repositories gets no sandbox: every command asks, and the reason
says so; one that grows past 200 during a session stops its sandboxed commands until it shrinks.

A command can write the file where its last folder is kept, but cannot remove it or replace it with a link (on
Linux it is a bind mount; on macOS only writing its data is allowed, *unproven on macOS*). Stellarator reads that
file without following a link and only when it is a short regular file, so its content never becomes anything
but a folder name.

The `write` and `edit` tools judge the real file, not the name: a link inside the project that points outside it,
a folder swapped for a link while the tool works, or a file with other names (hard links) is treated as outside
the project, and asks. They refuse outright, without asking, to write in Stellarator's own folder (by any name or
mount of it), in any `.git` folder and in the credential places below, even one not made yet: those you change
yourself. `/tmp` and `$TMPDIR` are written without asking unless that folder is `/`, your home folder or above it,
the project or above it, or inside a dot folder of your home; then a write there asks like any outside write. The
copy kept for rewind is read from the same open file the tool checked (opened without following a link, its
identity checked), never by name again; for a file that did not exist, nothing is read.

### Reading credentials

**Reading credentials.** Hiding is a list. These places, under your home folder, are hidden from commands and from
the `read` tool: `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.config/gcloud`, `.config/gh`, `.npmrc`, `.netrc`,
`.pypirc`, `.docker`, `.config/containers`, `.git-credentials`, `.config/git/credentials`, `.password-store`,
`.local/share/keyrings`, `.cargo/credentials(.toml)`, `.gem/credentials`, `.terraform.d/credentials.tfrc.json`,
`.terraformrc`, `.vault-token`, `.config/op`, `.config/rclone`, `.pgpass`, `.my.cnf`, `.m2/settings.xml`,
`.gradle/gradle.properties`, `.yarnrc.yml`, `.claude`, `.codex`, `.gemini`, `.config/github-copilot`,
`.config/glab-cli`, `.config/hub`, `.s3cfg`, `.boto`, `.config/doctl`, `.cache/huggingface/token`,
`.huggingface/token`, `.config/configstore`, `.fly`, `.wrangler`, `.config/.wrangler`, `.vercel`,
`.local/share/com.vercel.cli`, `.config/stripe`, `.config/netlify`, `.netlify`; browser profiles (`.mozilla`,
`.config/google-chrome`, `.config/chromium`, `.config/BraveSoftware`, `.config/microsoft-edge`, `.config/vivaldi`,
`.config/opera`, `snap/firefox/common/.mozilla`, `snap/chromium`, and every Flatpak app's data in `.var/app`); your
shell's start-up files (`.bashrc`, `.bash_profile`, `.bash_login`, `.profile`, `.zshrc`, `.zshenv`, `.zprofile`,
`.zlogin`, `.config/fish`) and histories (`.bash_history`, `.zsh_history`, `.histfile`, `.local/share/fish`,
`.psql_history`, `.mysql_history`, `.python_history`, `.node_repl_history`, `.sqlite_history`,
`.rediscli_history`), because people type and export keys there. The `.config/...` places are also hidden under a
relocated `$XDG_CONFIG_HOME`, and on Linux `$XDG_RUNTIME_DIR/containers` (podman's login) is hidden. In
Stellarator's folder, `run`, `auth`, `sessions` and the old `credentials.json` are hidden. On macOS also
`Library/Keychains`, `Library/Cookies`, `Library/HTTPStorages`, `Library/Safari`,
`Library/Containers/com.apple.Safari`, and under `Library/Application Support`: `Google` (every Chrome channel),
`Chromium`, `Firefox`, `BraveSoftware`, `Microsoft Edge`, `Arc`, `Vivaldi` and `com.operasoftware.Opera`
*(unproven on macOS)*.

How far the hiding reaches:
- Folders are hidden whole. A link inside a hidden folder is hidden at its target too, followed through linked
  folders 3 levels deep and up to 200 targets for each hidden place; a target under `/tmp`, the temporary folder,
  a system folder (`/usr`, `/etc`, `/bin`, `/sbin`, `/lib*`, `/opt`, `/boot`, `/proc`, `/sys`, `/dev`, `/run`,
  `/var` except `/var/home`), the project or above it, or your home folder or above it is not hidden, so a
  credential file there is readable through that path.
- On Linux every hidden place is hidden also wherever another mount of its filesystem shows it (a bind mount,
  ostree's `/sysroot`).
- The `read` tool refuses a credential place by the name you typed, by the real path of every folder on the way
  and of the file itself, and by identity (device and inode), so another mount of it, a link anywhere in the path,
  or another hard-linked name of a file inside a hidden folder is refused too. Hard links are looked for in up to
  50,000 entries of the hidden folders; past that, a file with other names asks first (once or no), and a person's
  "once" holds for that file for the rest of the turn. A hard-linked name of a file inside a browser profile, an app
  sandbox (`.var/app`) or the keyring folder is not recognised, because those folders are not walked; the folders
  themselves stay hidden. A hidden file's other hard-linked names are found only while it exists at the hidden name.
- On macOS the profile and the `read` tool match hidden names in either ASCII letter case, `s` and `k` also as `ſ`
  (U+017F) and `K` (U+212A), and through `/System/Volumes/Data` *(unproven on macOS)*. Other Unicode case or
  normalization variants are not covered.
- A hidden file (not a folder) — `.git-credentials`, `.npmrc`, `.netrc`, `.pypirc`, `.my.cnf`, shell start-up files
  and histories — is hidden by a mount fixed when the command starts. If it is rewritten by rename (git's
  credential store, editors, atomic writers) or created while a sandboxed command still runs, that command can read
  the new file. End background jobs before you run an outside command that signs in or pushes.

Not covered: credentials anywhere else (another tool's store, a project's own `.env` or `.npmrc`, browsers not on
the list such as LibreWolf, Zen, Floorp and Waterfox, WSL's `/mnt/c/Users/*/.ssh`, a home folder reached through a
network filesystem mounted twice under different devices), and the link targets named above.

A project that is your home folder, holds it, or holds a credential place or one of the link targets above (for
example a project started in `~/.config`) cannot be contained, since a place that does not exist yet cannot be
hidden: Stellarator treats the sandbox as unavailable (below).

Your Polytrope sign-in is out of reach too: in `~/.stellarator/auth` (a hidden folder) or the old
`credentials.json` when your system has no keychain; in the macOS Keychain, whose folder is hidden and whose
service the macOS profile never lets a command call *(unproven on macOS)*; in libsecret (GNOME Keyring and the like)
on Linux, which is reached only through the session bus (D-Bus), a Unix socket a command cannot open (see Sockets);
a command is not told the bus's address either. The keychain item holds the device token as it is, then the
device's id and name in base64, so reading the item prints the token, which redaction knows by its value. An item an
earlier version stored is base64 of the whole credential until your next sign-in rewrites it; where the token is
redacted, that form is too. Every token the credential files hold is redacted as well, another server's too (a
sign-in made with `STELLARATOR_POLYTROPE_URL` set); a keychain item of a server other than the current one is not
known to redaction. Every command the agent runs, sandboxed, outside or with `--no-sandbox`, also gets
`STELLARATOR_SESSION=1` (`test/run.test.ts`). The package's own Polytrope commands (`src/polytrope/commands.ts`:
`login`, `logout`, `whoami`, `models`, `agents`, `agent`) and the polytrope model (`src/cli.ts`: `-p --model
polytrope/...` and the interface's) refuse to run when it is set, and the interface then offers no `/login`,
`/logout`, Polytrope models or balance. That is a guard against accidents, not the boundary (the sandbox is): a
command can unset it.

A hosted agent's send or post is approved from the terminal only by a deliberate `y` typed in a terminal at least
400 ms after its card showed; piped input never answers one (the card is printed and waits in Polytrope).

### The sessions folder

**The sessions folder.** It is hidden from commands and from the `read` tool, by name and by identity through any
other mount. The `read` tool opens only this session's own job logs (`<session>/shell/job-N.log`), shows them
redacted like any tool result, and does not count them as outside content. Other sessions, and this session's
saved state, events and rewind copies, are refused. Anything else in `~/.stellarator` stays readable and read-only
(today `AGENTS.md`, the `permissions` folder and the cache folders' parent, whose project folders are each visible
only to their own project's commands). The `read` tool never opens anything under `/proc`.

### Your keys

**Your keys.** A command's environment has no variable that holds a secret by its name (`KEY`, `TOKEN`, `SECRET`,
`PASSW`, `PASSPHRASE`, a name ending `_PASS`, `_PAT` or `_PWD`, `CREDENTIAL`, `COOKIE`, `DSN`, `AUTH` but not
`AUTHOR`, `XAUTHORITY` or `SSH_AUTH_SOCK`) or by its value's shape: a known key shape as redaction knows them
(including npm, GitLab and Hugging Face tokens, Slack and Discord webhook addresses, `Basic` credentials and a
`password=`, `passwd=` or `pwd=` in a query string), or an address with a password in it, such as
`postgres://user:password@host`, `redis://:password@host` or a proxy address with one. Both are lists. git's
`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n` and `GIT_CONFIG_VALUE_n` are kept or dropped together: dropped when any value
has a secret's shape. A value like
that (of 8 characters or more) also never reaches the model: it is replaced wherever a tool result shows it
whole. The filter is by name and
shape; a secret with another name and an ordinary shape is passed on. Commands you let run outside the sandbox get
the same environment, so a proxy address with a password in it is not passed to them either.

On Linux a command runs in its own PID namespace, so it cannot see Stellarator's process or read its environment,
where the provider key is. On macOS a command can list every process on the machine (names, users, ids), but
cannot read another process's arguments or environment: `kern.procargs*` is refused for every process, its own
included, so a tool that reads its own command line that way rather than from `argv` fails *(unproven on macOS)*.

Tool output is scrubbed before it reaches the model or the session's saved state and events: the exact values
above are replaced when printed whole, and with the sandbox on, the shapes of well-known keys (Anthropic, OpenAI,
OpenRouter, Stripe, GitHub, Slack, Google, AWS, JWTs, private key blocks, bearer tokens) are replaced too. A job's
output reaches results only in whole lines: a line that a size cut would split is left out (it is in the log), and
a running job's unfinished line appears once it ends, so a key printed on one line is not split between results. A
key the command itself splits (`cut`, `rev`, `base64`, two writes on separate lines) is not recognised.

### Logs on disk

**Logs on disk.** A job's log is rewritten redacted at the end of the turn it ends in. Two stay raw on disk,
readable only by you and, through the `read` tool, redacted: a log over 64 MB, and the log of a job still running
when its turn ends (so ending in a later turn, or after the session).

### Sockets and the kernel

**Sockets and the kernel.** On Linux a command cannot create a Unix socket that can reach another (`socket(AF_UNIX)`
is refused; `socketpair` only as a connected stream or seqpacket pair), nor use `AF_VSOCK`, `io_uring` or i386
`socketcall`. So the ssh agent, the gpg agent, Docker, D-Bus and every other local socket are out of reach. The
kernel keyrings (`add_key`, `request_key`, `keyctl`) are refused; a command cannot make a user namespace (`clone`
or `unshare` with `CLONE_NEWUSER` is refused, `clone3` answers "not implemented"), so Chromium's own sandbox does not
start inside (Chromium did not run in the sandbox before either: it needs a Unix socket). The filter knows x86-64
(with x32), i386, AArch64 and 32-bit ARM; on any other processor (riscv64, ppc64le, s390x, loongarch) the sandbox is
unavailable and every command asks. A command holds no file descriptor of the sandbox's own namespaces.

On macOS *(unproven on macOS)* the profile refuses Unix sockets; named POSIX shared memory is refused except reading
the notification center's (`apple.shm.notification_center`); named POSIX semaphores are allowed (a command could
disturb another program's lock by its name, not read its data). A command cannot open a terminal device
(`/dev/ttys*`), so it cannot read keystrokes typed in your other terminal windows; it cannot make a
pseudo-terminal either, so `script`, `expect` and `node-pty` do not work in the macOS sandbox. Each command's
profile is written to a private file in Stellarator's run folder, which commands cannot read; files a session that
ended abruptly left there are removed, once over a minute old, when the next session starts.

### The network

**The network.** On Linux the commands of a session share a private loopback with nothing else on it: a server
one command starts is reached by the next, and nothing outside reaches it. Their only way out is Stellarator's
proxy. On macOS a command may connect only to the proxy's port on this machine's loopback; every other host and
port, localhost included, goes through the proxy and its card (commands get no `NO_PROXY` on macOS). A command may
still listen on loopback ports (a dev server) *(unproven on macOS)*.

The proxy needs a per-session token, sends the checked host as the `Host` header, and lets a connection through only
to a package registry (npm, Yarn, PyPI, crates.io, the Go module proxy, RubyGems, Maven Central) on port 443, or to
a host and port you allowed. A new host and port asks you: once (for every command running during that bash call,
including jobs left running from earlier calls in the turn), always for this project, or no. The card says "a
command of this session": the proxy cannot tell which command connected. Once you say no, other new hosts tried
during that call are refused without asking. Plain-HTTP registry access (port 80) asks like any host. Hosts
remembered before ports were recorded no longer apply (you are asked again).

The proxy looks a name up only after it has decided to allow it, with a 5-second limit, and connects to the
address it checked, trying each checked address in order, so DNS cannot change between the check and the connect.
`localhost` and `*.localhost` are the loopback (127.0.0.1, then ::1) and are never looked up. An address on this
machine or its local network — loopback, private, CGNAT, link-local, multicast, this machine's own interface
addresses, the IANA special and documentation ranges, and IPv4 carried inside IPv6 (mapped, SIIT, NAT64, 6to4,
Teredo) — is refused unless you allowed that exact host and port on a card that says it is on this machine or its
local network and names the addresses. Such a card offers only "always" or "no", so `--allow network_host` (which
answers only "once") never allows one. A remembered local host and port applies only while the name resolves to
the addresses it had when you answered. Cloud metadata addresses (169.254.169.254, 169.254.170.2, 169.254.170.23,
fd00:ec2::23, fd00:ec2::254, 168.63.129.16, 100.100.100.200, 192.0.0.192), in any of these forms, are never reached
and never asked about.

Each project's commands have their own cache folder, `<Stellarator's folder>/cache/<hash of the project path>`
(`XDG_CACHE_HOME`, npm, Go, bun's install cache, pnpm's store and, on macOS, clang's module cache), and cannot read
or write another project's *(macOS part unproven on macOS)*.

### Stepping outside

**Stepping outside.** A command runs outside the sandbox only when the agent asks for it and you agree. The card
shows the exact command with control characters, non-ASCII and long runs of spaces escaped, and so are the other
fields the model controls: the folder, the paths in a title and the sources. Every card names what it is about on
a row of its own, in both views: `in <folder>` for a command outside the sandbox, `file <real path>` for a write
outside the project or a secret read, `host`, `repo`. What the answer depends on is never cut without a line
saying so: the card's sentence (how many of your files a command outside gets, that one over 16 MiB gets no copy,
that a host is on this machine) is shown whole unless the screen is too short for it, the prefix "always" would
remember and each file a `person_files` command may change are on rows of their own, and `ctrl+o` with a card
prints the whole card. "Always" remembers a command prefix for this project, in Stellarator's own folder
(never in the project, where a command could change it). It is offered only when the prefix starts with a program named bare (no path, no variable set
before it). A remembered entry that could not have been offered (one put in the file by hand) never applies. The
outside command runs only in the folder at the judged real path: if a link was swapped into that path after the
check, it does not run.

A remembered prefix covers a command only when what follows it is plain words: no options, quotes or shell
syntax. Plain words can still be names a program reads as a host (`evil.example`, `1.2.3.4`) or as a file (a link a
sandboxed command made in the project, which the outside command follows), so network clients are never
remembered. That is a list: `curl`, `wget`, `nc`, `ncat`, `netcat`, `socat`, `ssh`, `scp`, `sftp`, `ssh-keyscan`,
`telnet`, `ftp`, `dig`, `drill`, `kdig`, `nslookup`, `host`, `getent`, `ping`, `traceroute`, `whois`, `http`, `xh`,
`lynx`, `w3m`; a client it misses could be remembered if you agree to "always" for it. When no plain prefix is given, "always" remembers the whole command, which then applies only to that
exact text; what it runs can still depend on the project's files (`$(...)`, globs, redirections). A remembered
prefix never applies:
- in a folder inside a git repository: one with a `.git` here or above, a bare repository here or above (HEAD,
  `objects` and `refs`), or anywhere while `GIT_DIR` is set (the answer is only "once" or "no", because a command
  run outside could run a hook a sandboxed command left behind);
- when the command's folder is outside the project;
- for a command with a word that starts like one that deletes or pays (`rm`, `delet`, `remov`, `uninstall`,
  `prune`, `unpublish`, `flush`, `rb`, `pay`, `charg`, `transfer`, `refund`, `cancel`, `subscri`, ...: `rmi`,
  `charges` and `payouts` match). A list that errs toward asking, and blind to quoting (`r''m`);
- for a shell, interpreter, wrapper or editor on its own, with or without a version on its name (`bash`,
  `python3.12`, `node`, `tsx`, `busybox`, `awk`, `mawk`, `sudo`, `taskset`, `firejail`, `sed`, `gsed`, `vim`,
  `emacs`, `m4`, `dc`, ...). A list: a program it misses could be remembered if you agree to "always" for it;
- when its program, as the outside command's `PATH` finds it, is in or linked into a folder commands can write, or
  is not found;
- while a sandboxed command of this session (this turn's or an earlier one's) is still running, since it could
  change the folder or plant a program or a repository between the check and the run (jobs of another Stellarator
  session on the same project are not counted, and on macOS a process that leaves its job's process group is not
  seen: unproven);
- once the session holds outside content (Provenance);
- while the sandbox cannot run.

### Provenance

**Provenance.** The session records where its context came from. Once the `read` tool has shown a file from
outside the project, or `edit` has (a missed match shows the nearest lines), a remembered "run outside the
sandbox" or "write outside the project" stops applying for the rest of the session: those ask again and name the
sources. This holds with `--no-sandbox` too, so a session resumed with the sandbox knows. Hosts you allowed stay
allowed. This is a fixed rule, not a model's judgement. `AGENTS.md` or `CLAUDE.md` in folders between the git root
and the project (outside the project) are put in the system prompt and trusted like the project's own files; they
are not recorded as sources.

### Your `.env` files

**Your `.env` files.** Commands can read the project's `.env` files (the app under work needs them), but the
`read` and `edit` tools show one to the model only after you agree: `.env`, `.env.*` (not `.example`, `.sample`,
`.template`, `.dist`), `.envrc`, `.dev.vars` and `.dev.vars.*`. A project's `.npmrc` and other tools' files are not on that list. A file you
attach with `@path` in the interface is read by the same `read` tool, through the same guard: a `.env` asks,
a credential place is refused, and a file from outside the project is a source as if the agent had read it.

### Your uncommitted work

**Your uncommitted work.** In a git project, a sandboxed command cannot change, move, delete or replace a file
that holds your uncommitted work: a tracked file you changed, or a file git does not track and does not ignore.
Before each command Stellarator lists those files with `git status` (it takes no lock, writes nothing in your
repository and runs no program a project file names) and binds each one read-only for that command, so the kernel
refuses the write whatever the command is: `git show HEAD:file > file`, `sed -i`, `rm`, `mv`, `cp`, a formatter, a
script, `truncate`, `dd`, a hard link, a rename that swaps two files, an unmount or remount, or a rename of a
folder above the file. A file that was held stays held when a command or an edit makes git stop listing it (a line
added to `.gitignore`, a `git init` in its folder), until you commit it. The command fails with
"Read-only file system" or "Device or resource busy" and its result names the held files. Files that are the
agent's own are not held: a file a finished sandboxed command of this session made, and a file whose bytes the
agent's `edit` or `write` left, starting from the committed bytes, from no file or from a file a command made. The
agent can still change a held file three ways, each of which you can see: with `edit` or `write` (the session
keeps the file as it was before its first change); with `person_files` on a command, which asks you once for that
command, names each file with its count of uncommitted lines, and still runs in the sandbox with every other held
file read-only (never "always"); or outside the sandbox, where the card says how many files hold uncommitted work.
For the last two a copy of each file is taken first, and the result says how many of your lines are gone; what
you save while the card is open is yours too, since the files are listed again once you answer. A sandboxed
command given `person_files` that still runs when its call returns is stopped then, with everything it started
(`&`, `nohup`, and on Linux `setsid -f`), so its write access ends with the call. On macOS a process the command
put in a session of its own (`setsid`) is not stopped: it keeps that access to the files you named until it ends
(a Mac run showed one write the file after the call; see "macOS background processes"). A command outside the sandbox cannot lose its
access that way, and its card says `/rewind` puts the copies back if it ends within its call. `/rewind` of that
turn puts the file back as you left it before the command, even when the agent edited it earlier in the session or
the turn (`test/hands.test.ts`); where something else changed the file after the command, `/rewind` leaves it and
names the copies. `/rewind` and its undo write a held file in place, never by rename, so a sandboxed job still
running, which sees it read-only, cannot write over the bytes they put back. While a job of another session of the
project, or of a folder above it, still runs (one left by `/clear`, a resumed session), they write every file that
is there in place, since that job may hold a file this session's own record does not list; a write in place is not
whole or nothing, and a failed one is named and its copy kept.
33 such commands are tested on Linux with the real sandbox (`test/tools/shell-hands.test.ts`); on macOS the
rules are checked as text only *(unproven on macOS)*.

### Headless runs

**Headless runs.** With `-p`, anything that would ask is refused, and the refusal reaches the model as the tool's
result, unless `--allow` named that kind (`write_outside`, `network_host`, `unsandboxed`, `read_secret`,
`person_files`); even then
only "once" is answered, so a local network address is never allowed headless. A git repository the guard does not
trust is never trusted headless.

### No silent fallback

**No silent fallback.** Where the sandbox cannot run (bubblewrap or `nsenter` missing or outside the system
folders, user namespaces turned off, an unknown processor, an unsupported system, a project that is or holds your
home folder or a credential place, a project with more than 200 git repositories), Stellarator says so when it
starts and asks before every command, one you allowed "always" before too; with `-p` every command is refused
unless `--allow unsandboxed`. `--allow` with `--no-sandbox` is refused, since without the sandbox nothing asks.

### Plan mode

**Plan mode.** In plan mode (`/plan`, and every `/review` turn) a sandboxed command gets the project mounted
read-only: on Linux bubblewrap binds it with `--ro-bind` and binds none of its folders writable again; on macOS
the profile refuses every write under the project *(unproven on macOS)*. The cache, `/tmp` and the one file
each command writes its folder to stay writable. `edit` and `write` are not offered and the guard refuses any
write; a command outside the sandbox is refused without a card, and where the sandbox cannot run, or with
`--no-sandbox`, no command runs. A sandboxed command reaches only hosts already allowed (the package registries
and hosts answered "always" before), since reading docs is planning; a new host is refused without a card, so no
"always" can be given during a plan. Plan mode is kept with the session, so a `-p` run on a session saved in it
runs read-only too. Plan mode stops no job: one an earlier normal turn started keeps the write access it had, and
the project's cache stays writable to every command. A git trust card offers only once or no. One gap is not
fixed yet: `/compact` opens a turn that is not read-only, so while it runs, a job a plan turn left running can
raise a host card that offers "always". `/review` runs git itself, outside the sandbox (above), only on the
trusted repository. What git prints passes the same redaction as a turn's tool output (secret variables' values
and known key shapes; keys in use show as `****`). The diff leaves out the hunks of files the `read` tool would ask
about (`.env` and the rest above), both names of one renamed or copied, and names them in a line that says to read
each with `read`, which asks. It knows such a file by its name only: one renamed with under 50% similarity, deleted
and added under another name, or copied unchanged shows its content under the new name, with only values and
shapes redacted. Plan mode limits the agent, not the person: a `!command` the person types runs outside the sandbox
as the person's own, in plan mode too.

## What is not protected

- **Data sent to a host you allowed, or to a package registry.** The proxy decides by host and port. A command can
  send anything it can read to a host on the list, and publish to a registry with a token it was given.
- **Reading the rest of the disk.** A command can read every file your user can read except the hidden places
  above: your other projects, `/etc`, files in your home folder not on the list.
- **What a command reads or downloads does not count as outside content.** Only files the `read` and `edit` tools
  open outside the project do. A command that prints a web page or a file from elsewhere, or copies it into the
  project first, does not stop remembered permissions. The prefix rules do not bound this: they bound the command's
  text, not what the project's files tell the program to do (next item).
- **What an allowed command runs.** A command you let run outside the sandbox has your full rights: it can read your
  keys and anything else. In a folder that is not a git repository, a prefix you allowed "always" (`make build`,
  `npm test`) runs whatever the project's files tell it to, outside the sandbox, and a sandboxed command or the
  `write` tool can change those files without asking. Injected text can use that at any time, without a card.
- **A project's own secrets are kept out of the model's view by pattern.** Redaction matches known key shapes; it
  is a heuristic. A secret in an unusual shape that a command prints reaches the model.
- **The proxy's token.** It is in every command's environment (the proxy address) and is not redacted, so `env`
  shows it to the model. On Linux it changes nothing: only the session's own commands reach the proxy. On macOS the
  proxy is a loopback port, and the token is what keeps other local programs from using this session's allowlist
  *(unproven on macOS)*.
- **A `.git` folder a command creates**, and the other git places named under Writing. A command in a folder that
  is not yet a repository can create one with hooks; anything run outside the sandbox there afterwards asks "once"
  or "no", so you see it, but it will run the hook if you agree. A remembered prefix never applies while a
  sandboxed command still runs, so none can create a repository between the check and the run; one created by a
  command that has ended is seen by the check.
- **Uncommitted work the hold does not cover.**
  - Files git ignores (a local database, a `.env`), files outside the project, and work inside a submodule or a
    nested repository are not held. A project that is not a git repository has no hold at all, and neither has a
    repository made after the project's first look (until you trust it on its card; a repository a folder above
    trusts holds meanwhile, see "The git Stellarator runs") or one git may not run on
    (see "The git Stellarator runs"): Stellarator will not run git on a repository a command could have configured.
  - At most 500 files are held, changed tracked files first; the result of a failed command says how many are
    not. (Each held file slows a command's start: 100 add about 20 ms, 500 about 0.4 s.) A file whose name is not
    UTF-8 is not held.
  - A file you save while a command runs. Editors that save by writing a new file over the old one (most do)
    replace the held file with one the running command can write until it ends. A file that was not held when the
    command began (a clean file you start editing, or one of the agent's) and that you save before the command ends
    is taken for the command's work, and later commands may change it.
  - A file with a second name (a hard link) can be changed through that name; the result says so once.
  - A file the agent made in an earlier session and never committed looks like yours, and is held.
  - A file over 16 MiB is not copied before an outside command; the card and the result say so, and
    `person_files` refuses such a file. Every other copy is what `/rewind` puts back (above; for a command outside the sandbox, if it ended within its
    call).
  - If `git status` fails, the command runs with nothing held and its result says so.
  - Right after a checkout, listing the files is slow until a git command of yours rewrites the index (117 to
    159 ms per command on a 2,642-file repository, then 9 ms).
- **The temporary folders are shared.** `/tmp` (and on macOS your temporary folder, *unproven on macOS*) is shared by every sandboxed
  command of every session and project: a command can leave files there that another program of yours, or another
  project's build, later reads or runs.
- **Small races.** If a folder in the project is swapped for a link at the wrong moment, `write` can leave an empty
  file or folder outside the project before it refuses. When the run folder's path is too long for a socket, the
  proxy's socket goes in a private folder under `$XDG_RUNTIME_DIR` (0700, yours), which no command can write;
  without one it goes under the temporary folder, where the bridge connects only to the same file it saw at start,
  but a swap between its check and its connect cannot be ruled out.
- **The kernel's own use of your keyring.** A command cannot call the keyring, but credentials the kernel already
  holds for you (an existing CIFS or NFS mount) still work for files the command can reach.
- **Local network cards have no "once".** To reach a dev server on this machine you answer "always" for that host
  and port, or no.
- **macOS loopback ports.** A command may listen on loopback ports, so it can take one before one of your programs
  does and receive what that program sends there (for example a command-line tool's sign-in callback on
  `127.0.0.1:8085`) *(unproven on macOS)*.
- **macOS background processes.** A process that leaves its process group (`setsid`, `nohup` with `setsid`) is not
  ended with its command; it keeps running, still sandboxed, after the command, the session and Stellarator have
  exited (seen on a Mac, 2026-11-28: macOS has no PID namespace, and Stellarator ends a command by its process
  group). On Linux every process a command starts shares its PID namespace, so stopping or
  interrupting the command ends them all (`test/run.test.ts` looks for the interrupted command's own process); a
  background process keeps its job counted as running until it ends: run a server as its own command.
- **macOS hard links.** Whether a command can hard-link a hidden file or a file in `.git` into `/tmp` and read or
  write it there is not known *(unproven on macOS)*.
- **A job after `/fork`.** The parent's jobs keep running in the parent's sandbox and network. The fork is told
  which still run and can stop them (`bash_output`), but cannot reach what they serve.
- **No secret broker yet.** A command cannot use a token it is not allowed to see; work that needs one (`git push`,
  `gh`, a cloud CLI) has to run outside the sandbox, after you agree.

## What the tests prove, and where

The tests run the real sandbox: bubblewrap on Linux, Seatbelt on macOS. They were run on Linux, as root, in a
container; early in the work the sandbox tests also ran once as an unprivileged user. Under `STELLARATOR_REQUIRE_SANDBOX=1` every test
that needs the sandbox fails where it cannot run, and none skips; without it they skip, and only the skip count (and
the reason in a verbose reporter) shows it. A few tests run only as root (another mount of the home folder) or only
with `python3`.

- **This repository's CI** (`.github/workflows/test.yml`) runs the tests on Linux and macOS, with bubblewrap
  installed and `STELLARATOR_REQUIRE_SANDBOX=1`. Its macOS job first ran on 2026-11-28. That run found two faults,
  fixed since (the file tools could open no file, and a command could not ask what its own output file was, so
  `cat` failed and Node aborted), and many tests that assumed Linux, which now say the same thing on both systems.
  A test runs on Linux only where what it checks does not exist on macOS (namespaces, `/proc`, bubblewrap,
  seccomp, one loopback shared between commands, stopping a process that left its process group); each says so
  where it is marked. The macOS profile is also checked as text and by a small evaluator of its rules on Linux.

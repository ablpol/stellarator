# Machines: your sessions on your other devices

This page is about `stellarator machine`. [SECURITY.md](../SECURITY.md#your-other-devices) says what it does and does not protect.

## What it is

Your Stellarator sessions on this machine, read and steered from the Polytrope app and polytrope.ai. Everything between the machine and your device is sealed end to end: Polytrope passes the sealed messages on and keeps none. The machine connects out to Polytrope and opens no port.

You choose which folders are reachable. A session is on your device only if it was started in one of them or below it.

## Turning it on

On a device you already use: Settings › Security › Devices › Set up.

At the machine:

```sh
stellarator machine setup
```

It signs you in when you are not, asks for a folder to work in (leave it empty to add one later), and shows a six-digit code. Type that code on the device, in Settings › Security › Devices. Last, it asks whether the service starts with the machine.

To add another phone or browser, choose Pair this device on it. It shows a code. Type the code on a device that is already paired, or here:

```sh
stellarator machine approve
```

A code is six digits, has three tries and runs out after ten minutes. Three wrong tries end the pairing, and you start again for a new code.

## Commands

```text
setup                  Sign in, approve a folder, pair this machine with your devices, start its service.
start                  Run the service here until it is stopped.
stop                   Stop the running service.
status                 Whether the service runs, its link, model access, folders and unit.
install, uninstall     Start the service with this machine, or no longer.
folders list           The approved folders: their sessions can be reached from your devices.
folders add <path>     Approve a folder.
folders remove <path>  Take a folder's approval away.
approve                Pair a device that waits, with the code it shows.
unpair                 Remove this machine from your devices and wipe its keys.
```

`setup`, `folders add`, `folders remove`, `approve` and `unpair` run only at a terminal you type in. Every `stellarator machine` command refuses when an agent's command runs it, except in Full access, where a command can get around that ([SECURITY.md](../SECURITY.md#modes)).

## What can be reached

A session started in an approved folder, or below one. It is the same session as the one at the terminal: its band says `remote on`, and a message from another device is marked with that device's name.

`stellarator --local` keeps one session off: it is never listed. A `-p` run is never steered; it is listed once it has ended, unless it ran with `--local`.

A folder that holds Stellarator's own program cannot be approved, because a session there could change the program that serves it.

A wide folder (your home folder, one that holds a place where keys are kept, or more than 200 git repositories) is approved only after a question. Every session in it and below it becomes reachable. Commands there can read the folder and write nothing in it.

## From another device

You can:

- read a session and watch it;
- send a message: it steers a running turn, else it starts one. Pictures go as at the terminal;
- answer a card with Allow once or No. Never Always;
- stop the turn, and stop its jobs;
- continue a session that stopped mid-task, only where the sandbox runs;
- start a session in an approved folder, only where the sandbox runs. It is sandboxed, starts in Ask, and is in plan mode when you ask for it. Where the sandbox cannot run, starting or continuing a session from afar is refused: do it at the machine, where every command asks.

A message is text: `/commands`, `@agent` and `@path` reach the model as words, and a line that starts with `!` is refused. A message runs in the mode the session has at the terminal, Ask or Auto, never in Full access: a turn in a Full access session runs in Ask and says so.

A card answered on either side is answered once: the first answer wins. A card that names Stellarator, or whose command is too long to show whole, can only be refused from afar and otherwise waits for the terminal.

A session started from afar in a folder you never trusted runs without that folder's instruction files until you trust the folder at the terminal. Trust is answered only there.

## Never from afar

- approving or removing folders;
- the machine's own `approve` and `unpair`. Still, any paired phone or browser can approve a device that waits to be paired (it types the code the new device shows), and any sign-in to your account in the app or on polytrope.ai can remove your devices, machines included. What a stolen phone can do is in [SECURITY.md](../SECURITY.md#your-other-devices);
- the machine's settings;
- signing the machine in or out;
- a session's mode;
- a folder's trust;
- allowing a command that names Stellarator: only at the machine. From afar it can be refused;
- allowing what Auto refused (`/allow`): its card is shown and answered only at the machine.

## The service

`stellarator machine install` writes a launchd LaunchAgent (macOS) or a systemd user unit (Linux) and says what it wrote and ran. On macOS it runs while you are logged in. On a Linux server with no login session, run `sudo loginctl enable-linger <user>`, as `install` says.

The service has no shell around it, so it reads your login shell's environment once (`PATH`, and a provider key if you export one) and gives it to the sessions it starts. `status` says whether that worked and which model access the service found: the Polytrope sign-in, a provider key, or none. With none, a new session from afar is refused.

A session the service started leaves ten minutes after its turn ended, when no job runs and nothing is queued. Then `stellarator resume` works at the terminal. Before that, resuming says the service holds the session and how to take it.

The log holds events, ids, codes and numbers, never what a session says. `status` says where it is.

## Removing

At the machine, `stellarator machine unpair`: it removes the machine from your devices, takes its unit away and wipes its keys. On a device, Remove in Settings › Security › Devices. When no paired device is left, Start over there, which asks for a code sent to your email.

## Platforms

macOS and Linux. WSL 2 is not supported: nobody has run the test suite there. Under WSL the Windows drives are hidden from commands, except the project and the folders you added on one, each taken at the drive's own spelling whatever case you typed; a drive mounted while a session runs is hidden only from the next session *(unproven on WSL: tested on Linux with a stand-in drive, whose folders mind case)* ([SECURITY.md](../SECURITY.md#reading-credentials)). Native Windows: no.

## Security

[SECURITY.md](../SECURITY.md#your-other-devices): what Polytrope can and cannot do, what a stolen phone can do, what Start over does, and the limits.

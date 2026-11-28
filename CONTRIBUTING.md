# Contributing

Issues and pull requests are welcome.

## Set up

You need [Bun](https://bun.sh) 1.4 and Node 24. On Linux the sandbox tests also need bubblewrap,
and Ubuntu 24.04 or later must let it create user namespaces:

```sh
sudo apt-get install -y bubblewrap
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

Then:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
```

`STELLARATOR_REQUIRE_SANDBOX=1 bun run test` fails a test that would otherwise skip for want of a
sandbox; CI runs it that way, on Linux and macOS. The release tooling has its own tests, listed in
[release/README.md](release/README.md).

To try your change: `bun run build && node dist/cli.js --demo` opens the interface on a scripted
model, with no key.

## Pull requests

- One change per pull request, as small as solves it. No new dependency or option without a need.
- A change in behaviour comes with a test. A bug fix comes with a test that fails without the fix.
- A change to what the sandbox holds or lets through also changes [SECURITY.md](SECURITY.md), which
  says exactly what is protected.

This repository is published from Polytrope's main repository: each update replaces `main` with
one commit. So an accepted pull request is not merged with the button. We apply it there, and it
arrives here with the next update.

## Security

Please do not open a public issue for a security problem. Report it privately, as
[SECURITY.md](SECURITY.md) says.

## License

Contributions are accepted under the [Apache License 2.0](LICENSE), as its section 5 says.

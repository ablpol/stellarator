# Releasing Stellarator

The tooling in this folder builds the six binaries (`build.sh`, `sums.sh`), installs them
(`install.sh`, served at `https://polytrope.ai/install.sh`), assembles the npm packages
(`npm/`), and copies this package to its public repository (`mirror.sh`). The workflows in
`.github/workflows/` run only there.

## Once, before the first release

1. Create the public repository (default `ablpol/stellarator`; another name is one setting per
   surface: `REPO` in `install.sh`, `STELLARATOR_REPO` on the site, the mirror's first argument).
   Leave it empty: the mirror makes the first commit.
2. In its settings, turn on release immutability (Settings, General, Releases), so a published
   release's files and tag can never change.
3. Create an environment named `npm` (Settings, Environments); add yourself as a required reviewer
   if every npm publish should wait for you.
4. Reserve the seven npm names and set up trusted publishing for each: `stellarator`,
   `stellarator-linux-x64`, `stellarator-linux-arm64`, `stellarator-linux-x64-musl`,
   `stellarator-linux-arm64-musl`, `stellarator-darwin-x64`, `stellarator-darwin-arm64`.
   Publish a placeholder version of each once from your machine with your own npm login, then on
   npmjs.com, in each package's settings, add a trusted publisher: GitHub Actions, the
   organization or user and repository from step 1, workflow `release.yml`, environment `npm`.
   Then set each package to require trusted publishing and disallow tokens. The workflow holds no
   npm token.
5. Commit `packages/stellarator/bun.lock`; the mirror refuses without it.

## Each release

1. Set `version` in `packages/stellarator/package.json` (`1.2.3`, or `1.2.3-rc.1` for a
   prerelease) and commit.
2. Check it without pushing: `MIRROR_DRY_RUN=1 bash packages/stellarator/release/mirror.sh ablpol/stellarator <version>`.
3. Publish: `bash packages/stellarator/release/mirror.sh ablpol/stellarator <version>`. It pushes
   one commit "Release v<version>" and the tag `v<version>`; the tag starts `release.yml`, which
   tests, builds, attests, publishes the GitHub release (a prerelease when the version has a `-`)
   and then the npm packages (under the npm tag `next` for a prerelease).
4. Watch the run in the repository's Actions tab, and approve the `npm` environment if you made it
   wait for you.

Where the mirror cannot push `main` or a tag (a session that may only open pull requests): open
the release's commit as a pull request on the public repository and merge it. A push to `main`
whose `package.json` names a version with no tag yet is tagged by `release.yml` itself
(`release/tag.sh`) and released in the same run, so nobody pushes the tag by hand. A push to
`main` whose version is released already starts nothing.

## Promoting a version to stable

1. Write the version to `packages/stellarator/release/channels/stable` and commit.
2. Run `bash packages/stellarator/release/mirror.sh ablpol/stellarator` (no version: it pushes
   `main` only).

## Tests

```
node --test release/npm/*.test.mjs release/test/workflows.test.mjs
bash release/test/build.test.sh
bash release/test/install.test.sh
bash release/test/mirror.test.sh
bash release/test/install-docker.sh   # Debian, Alpine, bash 3.2 and shellcheck, with docker
```

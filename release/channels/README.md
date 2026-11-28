# Channels

`stable` (created at the first promotion) holds one line: the version the stable channel installs,
such as `1.2.3`. The installer reads it from the public repository's `main` at
`https://raw.githubusercontent.com/<owner>/<name>/main/release/channels/stable` when someone runs
`curl -fsSL https://polytrope.ai/install.sh | bash -s stable`. Until the file exists, that command
says there is no stable version yet.

The `latest` channel needs no file here: it is GitHub's latest release, which skips prereleases.

To promote a version, write it here, commit, and mirror (see `release/README.md`). The mirror
refuses a version that has no release yet.

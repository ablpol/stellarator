#!/usr/bin/env node
// The `stellarator` and `stella` commands of the npm package: runs the binary from the platform
// package npm installed beside this one (an optional dependency per platform), with the same
// arguments, and ends the way it ends. STELLARATOR_BINARY names another binary to run.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { constants } from 'node:os'

const INSTALL = 'curl -fsSL https://polytrope.ai/install.sh | bash'

function fail(message) {
  process.stderr.write(`stellarator: ${message}\n`)
  process.exit(1)
}

function binary() {
  if (process.env.STELLARATOR_BINARY) return process.env.STELLARATOR_BINARY
  const musl =
    process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime
  const pkg = `stellarator-${process.platform}-${process.arch}${musl ? '-musl' : ''}`
  try {
    return createRequire(import.meta.url).resolve(`${pkg}/bin/stellarator`)
  } catch {
    return fail(
      `found no binary for this machine: the package ${pkg} is not installed.\n` +
        'npm skips it on a platform Stellarator does not support, and with --omit=optional.\n' +
        `Install it another way:\n  ${INSTALL}`,
    )
  }
}

const path = binary()
// SIGTERM and SIGHUP can be sent to the launcher alone: pass them on. A terminal's ^C and ^\ reach
// the whole foreground group, the binary included: the launcher only stays alive for them.
const forward = (signal) => child.kill(signal)
const ignore = () => {}
const handlers = { SIGTERM: forward, SIGHUP: forward, SIGINT: ignore, SIGQUIT: ignore }
// Before the binary starts, so that a signal sent as soon as it speaks finds them.
for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler)
const child = spawn(path, process.argv.slice(2), { stdio: 'inherit' })

child.on('error', (error) => {
  if (error.code === 'EACCES') fail(`${path} is not executable (chmod +x it, or reinstall).`)
  fail(`could not run ${path}: ${error.message}`)
})
child.on('exit', (code, signal) => {
  for (const [s, handler] of Object.entries(handlers)) process.off(s, handler)
  if (!signal) process.exit(code ?? 1)
  // Die the same way; Node ignores SIGPIPE and takes SIGUSR1/SIGUSR2 for itself, so for those
  // (and if re-raising does not end it) exit as a shell reports a death by signal.
  if (!['SIGPIPE', 'SIGUSR1', 'SIGUSR2'].includes(signal)) process.kill(process.pid, signal)
  process.exit(128 + (constants.signals[signal] ?? 0))
})

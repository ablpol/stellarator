"""Runs a command on a pseudo-terminal of a given size, for the interface's end-to-end tests.

    pty.py <cols> <rows> -- <command...>

The command's output is copied to stdout and stdin to the command, byte for byte. Lines of
"cols rows" on file descriptor 3, when it is open, resize the terminal; other lines are ignored.
When stdout's reader goes away, the command is hung up as a closed window does. Exits with the
command's code (128 plus the signal's number when a signal ended it). Standard library only, so any machine
with Python 3 runs the tests.
"""

import fcntl
import os
import select
import signal
import stat
import struct
import sys
import termios


def write_all(fd, data):
    # A write a signal interrupts can stop part-way; the rest still has to go.
    while data:
        data = data[os.write(fd, data):]


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def main():
    args = sys.argv[1:]
    if len(args) < 4 or args[2] != "--":
        sys.stderr.write("usage: pty.py <cols> <rows> -- <command...>\n")
        return 2
    cols, rows, command = int(args[0]), int(args[1]), args[3:]

    master, slave = os.openpty()
    # The size is set before the command starts, so its first look at the terminal sees it.
    set_size(master, cols, rows)
    pid = os.fork()
    if pid == 0:
        os.close(master)
        os.setsid()
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        for fd in (0, 1, 2):
            os.dup2(slave, fd)
        if slave > 2:
            os.close(slave)
        try:
            os.execvp(command[0], command)
        finally:
            os._exit(127)
    os.close(slave)
    # Asked to stop, it closes the terminal as a window does: the command gets SIGHUP, and this
    # waits for it to finish leaving, so whoever stopped it can then clean up after it.
    def hang_up(*_):
        try:
            os.killpg(pid, signal.SIGHUP)
        except OSError:
            pass

    signal.signal(signal.SIGTERM, hang_up)

    # Only a pipe or a socket on 3 is the resize channel (Node gives a socket): a terminal merely
    # inherited there is not ours to read.
    try:
        mode = os.fstat(3).st_mode
        control = 3 if stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode) else None
    except OSError:
        control = None
    stdin = sys.stdin.fileno()
    sources = [master, stdin] + ([control] if control is not None else [])
    pending = b""
    while True:
        ready, _, _ = select.select(sources, [], [])
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError:
                # EIO: every process holding the terminal has closed it.
                data = b""
            if not data:
                break
            try:
                write_all(1, data)
            except OSError:
                # Whoever read the output is gone (a broken pipe; on macOS, where Node gives a
                # socket, also "Socket is not connected"): the terminal is closed as a window is,
                # and the command, hung up, is still waited for below.
                hang_up()
                os.close(master)
                break
        if stdin in ready:
            data = os.read(stdin, 65536)
            if data:
                write_all(master, data)
            else:
                sources.remove(stdin)
        if control is not None and control in ready:
            data = os.read(control, 4096)
            if not data:
                sources.remove(control)
                continue
            pending += data
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                # A line that is not two sizes a terminal can have says nothing: it is passed over.
                try:
                    c, r = (int(n) for n in line.split())
                    set_size(master, c, r)
                except (ValueError, struct.error):
                    continue
                try:
                    os.killpg(os.getpgid(pid), signal.SIGWINCH)
                except OSError:
                    pass

    _, status = os.waitpid(pid, 0)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return os.WEXITSTATUS(status)


if __name__ == "__main__":
    sys.exit(main())

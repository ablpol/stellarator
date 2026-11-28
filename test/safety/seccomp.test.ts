import { describe, expect, it } from 'vitest'
import { unixSocketFilter } from '../../src/safety/seccomp.js'

/**
 * A classic BPF interpreter for the few instructions the program uses, run on a `struct seccomp_data`: so the
 * program's answer is checked for every architecture, not only the one these tests run on.
 */
function verdict(arch: number, nr: number, args: number[] = []): string {
  const data = Buffer.alloc(64)
  data.writeUInt32LE(nr >>> 0, 0)
  data.writeUInt32LE(arch >>> 0, 4)
  args.forEach((a, i) => {
    data.writeUInt32LE(a >>> 0, 16 + i * 8)
  })
  const program = unixSocketFilter()
  let acc = 0
  for (let pc = 0; pc * 8 < program.length; pc++) {
    const code = program.readUInt16LE(pc * 8)
    const jt = program.readUInt8(pc * 8 + 2)
    const jf = program.readUInt8(pc * 8 + 3)
    const k = program.readUInt32LE(pc * 8 + 4)
    if (code === 0x20) acc = data.readUInt32LE(k)
    else if (code === 0x54) acc = (acc & k) >>> 0
    else if (code === 0x15) pc += acc === k ? jt : jf
    else if (code === 0x45) pc += (acc & k) !== 0 ? jt : jf
    else if (code === 0x06) {
      if (k === 0x7fff0000) return 'allow'
      if (k >>> 16 === 0x0005) return `errno ${k & 0xffff}`
      return `ret ${k.toString(16)}`
    } else throw new Error(`unknown instruction ${code.toString(16)}`)
  }
  throw new Error('the program ran off its end')
}

const AF_UNIX = 1
const AF_INET = 2
const SOCK_STREAM = 1
const SOCK_DGRAM = 2
const SOCK_SEQPACKET = 5
const SOCK_CLOEXEC = 0o2000000
const CLONE_NEWUSER = 0x10000000
const CLONE_THREADS = 0x3d0f00 // what glibc's pthread_create passes
const EPERM = 'errno 1'
const EACCES = 'errno 13'
const ENOSYS = 'errno 38'

const X32 = 0x40000000
const arches = [
  {
    name: 'x86-64',
    arch: 0xc000003e,
    nr: {
      socket: 41,
      socketpair: 53,
      clone: 56,
      unshare: 272,
      add_key: 248,
      request_key: 249,
      keyctl: 250,
    },
  },
  {
    name: 'x32',
    arch: 0xc000003e,
    nr: {
      socket: X32 | 41,
      socketpair: X32 | 53,
      clone: X32 | 56,
      unshare: X32 | 272,
      add_key: X32 | 248,
      request_key: X32 | 249,
      keyctl: X32 | 250,
    },
  },
  {
    name: 'i386',
    arch: 0x40000003,
    nr: {
      socket: 359,
      socketpair: 360,
      clone: 120,
      unshare: 310,
      add_key: 286,
      request_key: 287,
      keyctl: 288,
    },
  },
  {
    name: 'AArch64',
    arch: 0xc00000b7,
    nr: {
      socket: 198,
      socketpair: 199,
      clone: 220,
      unshare: 97,
      add_key: 217,
      request_key: 218,
      keyctl: 219,
    },
  },
  {
    name: 'ARM',
    arch: 0x40000028,
    nr: {
      socket: 281,
      socketpair: 288,
      clone: 120,
      unshare: 337,
      add_key: 309,
      request_key: 310,
      keyctl: 311,
    },
  },
]

describe('the seccomp program', () => {
  for (const a of arches) {
    const x32 = a.name === 'x32' ? X32 : 0
    it(`on ${a.name}: refuses Unix and vsock sockets, allows the rest`, () => {
      expect(verdict(a.arch, a.nr.socket, [AF_UNIX, SOCK_STREAM])).toBe(EACCES)
      expect(verdict(a.arch, a.nr.socket, [40, SOCK_STREAM])).toBe(EACCES)
      expect(verdict(a.arch, a.nr.socket, [AF_INET, SOCK_STREAM])).toBe('allow')
      expect(verdict(a.arch, x32 | 425)).toBe(ENOSYS) // io_uring_setup
    })

    it(`on ${a.name}: a Unix socket pair only connected for good (a datagram one can send to any host socket)`, () => {
      expect(verdict(a.arch, a.nr.socketpair, [AF_UNIX, SOCK_DGRAM])).toBe(EACCES)
      expect(verdict(a.arch, a.nr.socketpair, [AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC])).toBe(EACCES)
      expect(verdict(a.arch, a.nr.socketpair, [AF_UNIX, 3])).toBe(EACCES) // SOCK_RAW is a datagram socket
      // Chromium's crash handler makes a seqpacket pair.
      expect(verdict(a.arch, a.nr.socketpair, [AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC])).toBe(
        'allow',
      )
      expect(verdict(a.arch, a.nr.socketpair, [AF_UNIX, SOCK_STREAM])).toBe('allow')
      expect(verdict(a.arch, a.nr.socketpair, [AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC])).toBe('allow')
    })

    it(`on ${a.name}: refuses the kernel keyrings`, () => {
      for (const nr of [a.nr.add_key, a.nr.request_key, a.nr.keyctl])
        expect(verdict(a.arch, nr)).toBe(EACCES)
    })

    it(`on ${a.name}: refuses a new user namespace, allows threads and processes`, () => {
      expect(verdict(a.arch, a.nr.unshare, [CLONE_NEWUSER])).toBe(EPERM)
      expect(verdict(a.arch, a.nr.clone, [CLONE_NEWUSER | 17])).toBe(EPERM)
      expect(verdict(a.arch, a.nr.clone, [CLONE_THREADS])).toBe('allow')
      expect(verdict(a.arch, a.nr.clone, [17])).toBe('allow') // fork: SIGCHLD
      // clone3 passes its flags in memory the program cannot read: ENOSYS, and libc falls back to clone.
      expect(verdict(a.arch, x32 | 435)).toBe(ENOSYS)
    })
  }

  it('on an architecture it does not know, allows nothing', () => {
    expect(verdict(0xc00000f3, 198, [AF_UNIX])).not.toBe('allow') // riscv64
    expect(verdict(0x80000016, 359, [AF_UNIX])).not.toBe('allow') // s390x
  })
})

/**
 * The seccomp program bwrap installs with `--seccomp`: a classic BPF program that refuses, with EACCES,
 * `socket(AF_UNIX, ...)` (a read-only mount does not stop `connect()` to a Unix socket) and `AF_VSOCK` (a way to
 * the host or a virtual machine's host that no network namespace closes), a Unix socket pair that is not
 * connected for good (a stream or seqpacket pair is; a datagram socket can `sendto()` or `connect()` to any
 * path-named datagram socket on the host), and the kernel keyrings
 * (`add_key`, `request_key`, `keyctl`: they are not namespaced, and the command would hold the harness's session
 * keyring). It refuses a new user namespace (`clone` or `unshare` with CLONE_NEWUSER) with EPERM, so a command
 * cannot reach the kernel code only a namespace's root may call. It refuses `io_uring_setup` (io_uring makes
 * sockets without calling `socket()`) and `clone3` (its flags are in memory the program cannot read; libc then
 * falls back to `clone`) with ENOSYS. Everything else is allowed. It knows x86-64 (x32 included), i386, AArch64
 * and 32-bit ARM, all little-endian; on any other architecture it allows nothing, and the sandbox does not start.
 */

const LD_W_ABS = 0x20 // BPF_LD | BPF_W | BPF_ABS
const AND_K = 0x54 // BPF_ALU | BPF_AND | BPF_K
const JEQ_K = 0x15 // BPF_JMP | BPF_JEQ | BPF_K
const JSET_K = 0x45 // BPF_JMP | BPF_JSET | BPF_K
const RET_K = 0x06 // BPF_RET | BPF_K

const RET_ALLOW = 0x7fff0000
const RET_ERRNO = 0x00050000
const EPERM = 1
const EACCES = 13
const ENOSYS = 38
const AF_UNIX = 1
const AF_VSOCK = 40
const SOCK_STREAM = 1
const SOCK_SEQPACKET = 5
/** The low bits of `socketpair`'s type that name it; the rest are flags (SOCK_CLOEXEC, SOCK_NONBLOCK). */
const SOCK_TYPE_MASK = 0xf
const CLONE_NEWUSER = 0x10000000
const X32 = 0x40000000
const IO_URING_SETUP = 425
const CLONE3 = 435

/** `struct seccomp_data`: the syscall number, the architecture, the low words of the first two arguments. */
const NR = 0
const ARCH = 4
const ARG0 = 16
const ARG1 = 24

/** One instruction; `yes` and `no` name where a conditional jump goes (the next instruction when left out). */
type Op = { code: number; k: number; yes?: string; no?: string; label?: string }

/**
 * Each architecture's numbers: `socket` (its family checked), `socketpair` (its family and type checked),
 * `userns` (clone and unshare: their flags checked) and `refuse` (add_key, request_key, keyctl; on i386 also
 * socketcall, which multiplexes every socket call behind one number).
 */
const ARCHES: {
  arch: number
  x32?: boolean
  socket: number
  socketpair: number
  userns: number[]
  refuse: number[]
}[] = [
  // x86-64 (and x32, the same numbers with the X32 bit)
  {
    arch: 0xc000003e,
    x32: true,
    socket: 41,
    socketpair: 53,
    userns: [56, 272],
    refuse: [248, 249, 250],
  },
  { arch: 0xc00000b7, socket: 198, socketpair: 199, userns: [220, 97], refuse: [217, 218, 219] }, // AArch64
  {
    arch: 0x40000003,
    socket: 359,
    socketpair: 360,
    userns: [120, 310],
    refuse: [102, 286, 287, 288],
  }, // i386
  { arch: 0x40000028, socket: 281, socketpair: 288, userns: [120, 337], refuse: [309, 310, 311] }, // ARM
]

export function unixSocketFilter(): Buffer {
  const ops: Op[] = [{ code: LD_W_ABS, k: ARCH }]
  ARCHES.forEach((a, i) => {
    ops.push({ code: JEQ_K, k: a.arch, yes: `arch${i}` })
  })
  // An architecture it does not know: fail closed.
  ops.push({ code: RET_K, k: RET_ERRNO | ENOSYS })
  ARCHES.forEach((a, i) => {
    ops.push({ code: LD_W_ABS, k: NR, label: `arch${i}` })
    for (const bit of a.x32 ? [0, X32] : [0]) {
      for (const nr of a.refuse) ops.push({ code: JEQ_K, k: bit | nr, yes: 'eacces' })
      ops.push({ code: JEQ_K, k: bit | a.socket, yes: 'family' })
      ops.push({ code: JEQ_K, k: bit | a.socketpair, yes: 'pair' })
      for (const nr of a.userns) ops.push({ code: JEQ_K, k: bit | nr, yes: 'userns' })
      ops.push({ code: JEQ_K, k: bit | IO_URING_SETUP, yes: 'enosys' })
      ops.push({ code: JEQ_K, k: bit | CLONE3, yes: 'enosys' })
    }
    ops.push({ code: RET_K, k: RET_ALLOW })
  })
  ops.push({ code: RET_K, k: RET_ERRNO | ENOSYS, label: 'enosys' })
  ops.push({ code: LD_W_ABS, k: ARG0, label: 'userns' })
  ops.push({ code: JSET_K, k: CLONE_NEWUSER, yes: 'eperm', no: 'allow' })
  ops.push({ code: LD_W_ABS, k: ARG0, label: 'pair' })
  ops.push({ code: JEQ_K, k: AF_UNIX, no: 'allow' })
  ops.push({ code: LD_W_ABS, k: ARG1 })
  ops.push({ code: AND_K, k: SOCK_TYPE_MASK })
  ops.push({ code: JEQ_K, k: SOCK_STREAM, yes: 'allow' })
  ops.push({ code: JEQ_K, k: SOCK_SEQPACKET, yes: 'allow', no: 'eacces' })
  ops.push({ code: LD_W_ABS, k: ARG0, label: 'family' })
  ops.push({ code: JEQ_K, k: AF_UNIX, yes: 'eacces' })
  ops.push({ code: JEQ_K, k: AF_VSOCK, yes: 'eacces', no: 'allow' })
  ops.push({ code: RET_K, k: RET_ERRNO | EPERM, label: 'eperm' })
  ops.push({ code: RET_K, k: RET_ERRNO | EACCES, label: 'eacces' })
  ops.push({ code: RET_K, k: RET_ALLOW, label: 'allow' })

  const at = new Map<string, number>()
  ops.forEach((op, i) => {
    if (op.label) at.set(op.label, i)
  })
  const out = Buffer.alloc(ops.length * 8)
  const jump = (from: number, label?: string) => {
    if (label === undefined) return 0
    const target = at.get(label)
    if (target === undefined) throw new Error(`seccomp: no label ${label}`)
    // A conditional jump goes forward, at most 255 instructions; this program is far shorter.
    const offset = target - from - 1
    if (offset < 0 || offset > 255) throw new Error('seccomp: a jump is out of range')
    return offset
  }
  ops.forEach((op, i) => {
    out.writeUInt16LE(op.code, i * 8)
    out.writeUInt8(jump(i, op.yes), i * 8 + 2)
    out.writeUInt8(jump(i, op.no), i * 8 + 3)
    out.writeUInt32LE(op.k >>> 0, i * 8 + 4)
  })
  return out
}

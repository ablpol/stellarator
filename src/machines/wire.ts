import { z } from 'zod'
import { DEVICE_KINDS, DEVICE_SYSTEMS } from './keys.js'
import { PAIRING_ROUNDS } from './pairing.js'

/** The most a doorbell number says. */
export const MACHINE_COUNT_MAX = 999
/** Live trusted devices a person: a key change proves and letters at most this many. */
export const TRUSTED_DEVICES_MAX = 50

// The bodies of the server's routes a machine calls, declared here a second time: this package
// cannot import the app's shared package. Every check is a length or a pattern, so
// `z.toJSONSchema` can say it. Requests are strict, responses drop what they do not know.

/** Padded base64 of exactly `bytes` bytes. */
const b64 = (bytes: number) => {
  const pad = (3 - (bytes % 3)) % 3
  return z.string().regex(new RegExp(`^[A-Za-z0-9+/]{${4 * Math.ceil(bytes / 3) - pad}}={${pad}}$`))
}
/** Base64 of any length up to `chars` characters. */
const base64 = (chars: number) =>
  z
    .string()
    .max(chars)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
const id = z.uuid()
const name = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc} ](?:[^\p{Cc}]*[^\p{Cc} ])?$/u)
const kind = z.enum(DEVICE_KINDS)
const system = z.enum(DEVICE_SYSTEMS)
const generation = z.number().int().min(0)
const round = z.number().int().min(1).max(PAIRING_ROUNDS)
const key = b64(32)
const mac = b64(64)
const nullable = <T extends z.ZodType>(t: T) => t.nullable()
const countOf = z.number().int().min(0).max(MACHINE_COUNT_MAX)

const trustedDevice = z.object({
  id,
  kind,
  name,
  system,
  publicKey: key,
  proof: key,
  generation: generation.min(1),
  createdAt: z.string(),
  lastSeenAt: nullable(z.string()),
  online: z.boolean(),
  running: z.number().int().min(0),
  waiting: z.number().int().min(0),
})

export const wire = {
  trustedDevice,
  machinesDirectory: z.object({
    generation: generation.min(1),
    changeDue: z.boolean(),
    self: nullable(id),
    devices: z.array(trustedDevice),
  }),
  pairingBegin: z.strictObject({
    id,
    device: z.strictObject({ id, name, system }),
    ya: key,
    claimHash: key,
  }),
  pairing: z.object({
    id,
    state: z.enum(['waiting', 'answered', 'confirmed', 'done', 'failed']),
    round,
    device: z.object({ id, kind, name, system }),
    ya: key,
    approverId: nullable(id),
    yb: nullable(key),
    tb: nullable(mac),
    ta: nullable(mac),
    sealedDevice: nullable(z.string()),
    grant: nullable(z.string()),
    expiresAt: z.string(),
    createdAt: z.string(),
  }),
  pairingShare: z.strictObject({ round: round.min(2), ya: key }),
  pairingAnswer: z.strictObject({ round, yb: key, tb: mac }),
  pairingConfirm: z.strictObject({ ta: mac, sealedDevice: base64(1024) }),
  pairingFinish: z.strictObject({
    publicKey: key,
    proof: key,
    generation,
    grant: base64(40_000),
  }),
  rekey: z.strictObject({
    generation,
    proofs: z.array(z.strictObject({ id, proof: key })).max(TRUSTED_DEVICES_MAX),
    letters: z.array(z.strictObject({ to: id, sealed: base64(256) })).max(TRUSTED_DEVICES_MAX),
  }),
  keyLetter: z.object({
    generation,
    fromId: id,
    fromPublicKey: key,
    sealed: z.string(),
    createdAt: z.string(),
  }),
  linkSend: z.strictObject({ frame: base64(87_384) }),
  linkSent: z.object({ delivered: z.boolean() }),
  doorbell: z.strictObject({ running: countOf, waiting: countOf }),
  claim: z.strictObject({ secret: key }),
}

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Merchant secrets (API secret, webhook secret) are never stored. Each is derived from one master
 * key that lives outside the repository and the database: `HMAC(master, purpose:keyId)`. The
 * database keeps the key id and a short fingerprint, so a database dump reveals no secret and a
 * wrong master key is noticed instead of silently rejecting every request.
 *
 * Request signing needs the secret itself on our side (api-spec §2), which is why this is not a
 * one-way hash of a random key.
 */

export type SecretPurpose = 'api' | 'webhook'

const prefixes: Record<SecretPurpose, string> = { api: 'sk_', webhook: 'whsec_' }

export class SecretsConfigError extends Error {
  override name = 'SecretsConfigError'
}

export type Secrets = {
  derive(purpose: SecretPurpose, keyId: string): string
  fingerprint(secret: string): string
}

export function createSecrets(masterKeyBase64: string): Secrets {
  const master = Buffer.from(masterKeyBase64, 'base64')
  if (master.length !== 32) throw new SecretsConfigError('LOPLY_SECRETS_KEY must be 32 bytes, base64')
  return {
    derive(purpose, keyId) {
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(keyId)) throw new RangeError('bad key id')
      const mac = createHmac('sha256', master).update(`loply:${purpose}:${keyId}`).digest('base64url')
      return prefixes[purpose] + mac
    },
    fingerprint(secret) {
      return createHash('sha256').update(secret).digest('hex').slice(0, 16)
    },
  }
}

/** Public, unguessable identifiers: `pl_…`, `md_…`. 128 random bits, hex. */
export function newId(prefix: string) {
  return `${prefix}_${randomBytes(16).toString('hex')}`
}

/** HMAC-SHA256 hex of `payload`; the scheme of both API requests and webhooks (api-spec §2, webhooks-spec §4). */
export function hmacHex(secret: string, payload: string) {
  return createHmac('sha256', secret).update(payload).digest('hex')
}

/** Constant-time comparison of two hex signatures. */
export function sameHex(a: string, b: string) {
  if (!/^[0-9a-f]+$/.test(a) || a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

const secretsFile = () => join(homedir(), '.loply', 'secrets.env')

/** LOPLY_SECRETS_KEY from the environment, else from ~/.loply/secrets.env. Never printed. */
export function loadSecretsKey(env: Record<string, string | undefined>): string | undefined {
  if (env.LOPLY_SECRETS_KEY) return env.LOPLY_SECRETS_KEY
  const file = secretsFile()
  if (!existsSync(file)) return undefined
  const line = readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith('LOPLY_SECRETS_KEY='))
  return line?.slice('LOPLY_SECRETS_KEY='.length).trim() || undefined
}

/** Creates ~/.loply/secrets.env with a fresh master key once; an existing key is never replaced. */
export function ensureSecretsFile(): 'created' | 'exists' {
  const file = secretsFile()
  if (existsSync(file)) return 'exists'
  writeFileSync(file, `LOPLY_SECRETS_KEY=${randomBytes(32).toString('base64')}\n`, { mode: 0o600, flag: 'wx' })
  chmodSync(file, 0o600)
  return 'created'
}

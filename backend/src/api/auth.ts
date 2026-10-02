import type { MiddlewareHandler } from 'hono'

import type { DbClient } from '../db'
import { ApiError, sendError } from './errors'
import { hmacHex, sameHex, type Secrets } from './secrets'

/**
 * Request authentication, api-spec §2:
 *   X-Merchant-Id, X-Timestamp (unix seconds), X-Signature = hex HMAC-SHA256(api_secret, signed)
 *   signed = timestamp + "." + METHOD + "." + path_with_query + "." + idempotency_key + "." + raw_body
 *
 * Method and path are signed too (a change to the spec draft, 2026-10-02): with the body alone, a
 * captured signature of a body-less GET would also be valid for `DELETE /v1/mandates/{id}`. The
 * Idempotency-Key is signed as well (empty when absent; review of stage 5, #9): otherwise a captured
 * POST /payouts could be replayed within the 5 minutes under a fresh key as a second payout.
 * A request older or newer than 5 minutes is refused, so a captured request cannot be replayed later.
 */

export const maxClockSkewSeconds = 300

export type AuthVariables = { merchantId: string; rawBody: string }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function signedPayload(timestamp: string, method: string, pathWithQuery: string, rawBody: string, idempotencyKey = '') {
  return `${timestamp}.${method.toUpperCase()}.${pathWithQuery}.${idempotencyKey}.${rawBody}`
}

export function merchantAuth(opts: {
  prisma: DbClient
  secrets: Secrets
  now?: () => number
}): MiddlewareHandler<{ Variables: AuthVariables }> {
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000))
  // One answer for every failure: an outsider learns nothing about which merchant ids exist.
  const denied = new ApiError(401, 'invalid_signature', 'Missing or invalid request signature')

  return async (c, next) => {
    const merchantId = c.req.header('x-merchant-id') ?? ''
    const timestamp = c.req.header('x-timestamp') ?? ''
    const signature = (c.req.header('x-signature') ?? '').toLowerCase()
    if (!uuid.test(merchantId) || !/^[0-9]{1,12}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signature)) {
      return sendError(c, denied)
    }
    if (Math.abs(now() - Number(timestamp)) > maxClockSkewSeconds) {
      return sendError(c, new ApiError(401, 'stale_timestamp', 'X-Timestamp is more than 5 minutes off'))
    }
    const rawBody = await c.req.text()
    const url = new URL(c.req.url)
    const payload = signedPayload(timestamp, c.req.method, url.pathname + url.search, rawBody, c.req.header('idempotency-key') ?? '')
    const keys = await opts.prisma.merchantKey.findMany({ where: { merchantId, purpose: 'api', revokedAt: null } })
    const ok = keys.some((k) => {
      const secret = opts.secrets.derive('api', k.id)
      // A key whose fingerprint no longer matches was derived from another master key: never valid.
      return opts.secrets.fingerprint(secret) === k.fingerprint && sameHex(hmacHex(secret, payload), signature)
    })
    if (!ok) return sendError(c, denied)
    c.set('merchantId', merchantId)
    c.set('rawBody', rawBody)
    await next()
  }
}

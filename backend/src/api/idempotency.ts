import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import { isUniqueViolation } from '../ledger/ledger'
import type { ApiEnv } from './routes'
import { ApiError, badRequest } from './errors'

type Tx = Prisma.TransactionClient
export type Result = { status: ContentfulStatusCode; body: unknown }

/**
 * Idempotency-Key for POST (api-spec §1). The change and the stored answer are written in one
 * database transaction: two concurrent requests with the same key both run, one commits, the other
 * hits the primary key, rolls back everything it did and returns the stored answer. Only
 * successful answers are stored; a refused request may be repeated with the same key.
 */
export async function idempotent(c: Context<ApiEnv>, prisma: DbClient, run: (tx: Tx) => Promise<Result>) {
  const key = c.req.header('idempotency-key') ?? ''
  if (key.length === 0) throw badRequest('Idempotency-Key header is required for POST')
  if (key.length > 255 || !/^[\x21-\x7e]+$/.test(key)) throw badRequest('Idempotency-Key must be 1..255 printable ASCII characters')
  const merchantId = c.get('merchantId')
  const url = new URL(c.req.url)
  const requestHash = createHash('sha256').update(`${c.req.method}\n${url.pathname}${url.search}\n${c.get('rawBody')}`).digest('hex')

  const replay = (stored: { requestHash: string; status: number; response: Prisma.JsonValue }) => {
    if (stored.requestHash !== requestHash) {
      throw new ApiError(409, 'idempotency_conflict', 'This Idempotency-Key was used for a different request')
    }
    c.header('Idempotent-Replayed', 'true')
    return c.json(stored.response as object, stored.status as ContentfulStatusCode)
  }

  try {
    const outcome = await prisma.$transaction(
      async (tx) => {
        const stored = await tx.idempotencyRecord.findUnique({ where: { merchantId_key: { merchantId, key } } })
        if (stored) return { stored }
        const result = await run(tx)
        await tx.idempotencyRecord.create({
          data: { merchantId, key, requestHash, status: result.status, response: result.body as Prisma.InputJsonValue },
        })
        return { result }
      },
      { timeout: 30_000, maxWait: 10_000 },
    )
    if ('stored' in outcome) return replay(outcome.stored!)
    return c.json(outcome.result.body as object, outcome.result.status)
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    const stored = await prisma.idempotencyRecord.findUnique({ where: { merchantId_key: { merchantId, key } } })
    // A unique violation elsewhere in `run` (not on our key) is a real conflict, not a replay.
    if (!stored) throw new ApiError(409, 'conflict', 'The request conflicts with an existing object')
    return replay(stored)
  }
}
